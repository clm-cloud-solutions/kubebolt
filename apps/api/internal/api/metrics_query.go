package api

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/config"
	"github.com/kubebolt/kubebolt/apps/api/internal/opsmetrics"
)

// metricsStorageURL is the VictoriaMetrics base URL (config.MetricsStorageURL:
// KUBEBOLT_METRICS_STORAGE_URL, else a VictoriaMetrics on localhost:8428).
func metricsStorageURL() string {
	u, _ := config.MetricsStorageURL()
	return u
}

// The clients the API reads VictoriaMetrics with, one per call site so
// Operations can tell whose queries are slow or failing (opsmetrics).
var (
	metricsHTTPClient  = opsmetrics.VMClient("dashboards", 15*time.Second)
	platformHTTPClient = opsmetrics.VMClient("platform", 15*time.Second)
	kobiMetricsClient  = opsmetrics.VMClient("kobi", 15*time.Second)
	promWriteClient    = opsmetrics.VMClient("remote_write", 15*time.Second)
	// Right-sizing's usage reads run outside any page's request, once an hour
	// at most (rightsizing_usage.go): their own label and a longer timeout.
	rightSizingHTTPClient = opsmetrics.VMClient("rightsizing", rightSizingQueryTimeout)
)

// activeClusterUID returns the kube-system UID of the cluster this
// handler is currently pointed at, or empty when no connector is
// available (startup before first connect, or connection errored,
// or unit tests that construct the handler without a manager).
// scopeQueryByCluster fails closed on empty by injecting a sentinel
// that no real cluster would ever emit, so an unknown UID returns
// zero series rather than leaking data from other clusters that
// happen to share the same VM.
func (h *handlers) activeClusterUID(ctx context.Context) string {
	if h.manager == nil {
		return ""
	}
	// A cluster being prepared: its agents ship metrics under its cluster_id
	// before the cache has synced, so the metrics answer while the views wait.
	// Checked first because Connector would wait for the connect.
	if cid := h.manager.ConnectingClusterIDFor(ctx); cid != "" {
		return cid
	}
	conn := h.manager.Connector(ctx)
	if conn == nil {
		// Metrics-only cluster: no connector, but the agent ships metrics under its
		// cluster_id. Scope VM queries by that UID so the dashboards still resolve.
		return h.manager.MetricsOnlyClusterID(ctx)
	}
	return conn.ClusterUID()
}

// activeTenantID returns the org whose series this request may read, or ""
// when the request is not tenant-scoped. In EE the resolved tenant is a real
// org UUID — the value the ingest path stamps as the tenant_id label — so it
// flows straight into scopeQueryByTenant. In OSS it resolves to the
// DefaultTenantName ("default") sentinel, which is a NAME, not a stamped label
// value; returning "" there skips tenant scoping and leaves stock OSS
// dashboards unchanged (their series carry no tenant_id to filter on).
//
// This name-vs-UUID discriminator (rather than auth.MultiTenantEnabled) is
// deliberate: the edition flag is not flipped at runtime yet, whereas the
// resolved org being a real UUID is exactly the signal that the ingest path
// stamped a matching label.
func (h *handlers) activeTenantID(r *http.Request) string {
	tid := auth.ContextTenantID(r)
	if tid == "" || tid == auth.DefaultTenantName {
		return ""
	}
	return tid
}

// activeTenantIDFor is activeTenantID for callers that hold only a context —
// Kobi's tools and the MCP server run with the request's ctx but no
// *http.Request. Same rule: the org ResolveTenant stamped, with the
// DefaultTenantName sentinel mapped to "" (OSS series carry no tenant_id).
//
// One difference, on purpose: activeTenantID falls back to the JWT claims and
// then to "default" when ResolveTenant did not run, and with only a ctx there
// is nothing to fall back to. An org that is simply absent must not become
// "no tenant filter" in a multi-tenant build — that is every org's series —
// so it scopes to a tenant that cannot exist (the fleet path's
// noTenantSentinel) and returns nothing instead.
func (h *handlers) activeTenantIDFor(ctx context.Context) string {
	tid := auth.TenantIDFromContext(ctx)
	switch {
	case tid == "" && auth.MultiTenantEnabled:
		return noTenantSentinel
	case tid == "" || tid == auth.DefaultTenantName:
		return ""
	}
	return tid
}

// metricsTenantPin is the tenant_id a VM read is pinned to where the tenant is
// the ONLY pin (the kubebolt_* admin queries, the coverage probes).
// activeTenantID's "" means "no tenant filter": right for OSS, where nothing
// stamps tenant_id; in multi-tenant a caller with no org (see orgScoped) gets
// the sentinel that matches nothing — with "" it read every org's series.
func (h *handlers) metricsTenantPin(r *http.Request) string {
	if t := h.activeTenantID(r); t != "" || !auth.MultiTenantEnabled {
		return t
	}
	return noTenantSentinel
}

// noClusterUIDSentinel is used in place of a real kube-system UID
// when the backend couldn't read one (RBAC, slow EKS auth, partial
// connection). Real UIDs are 36-char lowercase hex with dashes; this
// value is intentionally not a valid UID so it can never collide.
const noClusterUIDSentinel = "__kubebolt_no_uid__"

// reservedScopeLabels are set by the SERVER to enforce isolation. Whatever a
// client sends for them is discarded before injection (stripReservedScopeLabels).
//
// Why this exists: injectLabelMatcher leaves a `{...}` selector untouched when it
// already mentions the label being injected. That skip is correct idempotency for
// INTERNAL composition — scopeQueryByCluster and scopeQueryByTenant must not
// fight each other — but the selector text arrives from the CALLER, so
// `node_load1{tenant_id=~".+"}` turned the injection into a no-op and handed any
// authenticated user every organization's series. Verified against the running
// stack: the correctly-scoped form returned 0 series, the bypass returned 4.
//
// The skip stays — composition still needs it. What changes is that untrusted
// input no longer reaches it.
var reservedScopeLabels = []string{TenantIDLabelName, "cluster_id"}

// stripReservedScopeLabels removes any client-supplied matcher for a
// server-injected label, so the injection that follows is AUTHORITATIVE.
//
// Strip rather than reject. Rejecting looked equivalent and was not: the
// /admin/ingest-activity page legitimately sends `tenant_id="<org>"` — it
// renders one card per tenant, and ListTenants already narrows an org admin to
// their OWN tenant, so the value it sends is the very one the server would
// inject. A 400 there broke a working page for no security gain.
//
// Stripping serves both callers with one rule:
//   - that page sends its own org        → stripped → server re-injects the
//     same value → identical result, page unaffected;
//   - an attacker sends `tenant_id=~".+"` or another org's id → stripped →
//     server injects the caller's org → confined.
//
// The server's value always wins, so there is nothing left to validate and no
// legitimate shape left to break.
//
// Scoped to selectors on purpose: `sum by (cluster_id) (...)` is legitimate and
// is what the fleet roll-up sends — a grouping clause shapes the output, it
// cannot widen what is matched. Quoted strings are masked first so a label NAME
// appearing as a literal argument (label_replace) is never touched.
func stripReservedScopeLabels(promQL string) string {
	masked, saved := maskQuotedStrings(promQL)

	out := metricSelectorRE.ReplaceAllStringFunc(masked, func(sel string) string {
		parts := strings.Split(sel[1:len(sel)-1], ",")
		kept := parts[:0]
		for _, p := range parts {
			if !isReservedMatcher(p) {
				kept = append(kept, p)
			}
		}
		if len(kept) == 0 {
			// The selector held nothing but reserved matchers. Emit `{}` rather
			// than deleting it: injectLabelMatcher treats an empty selector as a
			// valid injection site, and removing the braces would turn a bare
			// `{tenant_id=...}` — which has no metric name — into empty text.
			return "{}"
		}
		return "{" + strings.Join(kept, ",") + "}"
	})

	return unmaskQuotedStrings(out, saved)
}

// isReservedMatcher reports whether one comma-separated selector fragment is a
// matcher on a reserved label. Matches the LABEL NAME before the operator, so
// `tenant_id=`, `tenant_id=~`, `tenant_id!=` and `tenant_id!~` all count while
// a different label whose name merely contains one (`my_tenant_id`) does not.
func isReservedMatcher(fragment string) bool {
	name := strings.TrimSpace(fragment)
	if i := strings.IndexAny(name, "=!"); i >= 0 {
		name = strings.TrimSpace(name[:i])
	}
	for _, lbl := range reservedScopeLabels {
		if name == lbl {
			return true
		}
	}
	return false
}

// noTenantSentinel is the org-axis twin of noClusterUIDSentinel, used ONLY on
// the fleet path (see scopeQueryForRequest). Not a valid org UUID, so it
// matches no stamped tenant_id and the query returns zero series.
const noTenantSentinel = "__kubebolt_no_tenant__"

// fleetScope is the opt-in value of the `scope` query param that widens a
// metrics read from the active cluster to EVERY cluster in the caller's org.
// The Fleet roll-up (fleet spend KPI + the per-cluster cost/pods columns)
// aggregates `by (cluster_id)` across clusters, which the default scoping makes
// impossible — scopeQueryByCluster pins cluster_id to the single active UID.
const fleetScope = "fleet"

// scopeQueryByAllowedClusters pins cluster_id to a SET — the fleet path's
// replacement for the single-cluster pin it drops.
//
// Empty set fails closed with the same sentinel the single-cluster path uses:
// a caller entitled to no clusters must read zero series, never everything.
// Values are regex-quoted because a kube-system UID is hex-and-dashes today,
// but nothing in the type system guarantees that forever, and one unescaped
// metacharacter here would silently widen the matcher.
func scopeQueryByAllowedClusters(promQL string, ids []string) string {
	if len(ids) == 0 {
		return injectLabelMatcher(promQL, "cluster_id", noClusterUIDSentinel)
	}
	quoted := make([]string, len(ids))
	for i, id := range ids {
		quoted[i] = regexp.QuoteMeta(id)
	}
	matcher := fmt.Sprintf("cluster_id=~%q", "^("+strings.Join(quoted, "|")+")$")
	return injectMatcherExpr(promQL, "cluster_id", matcher)
}

// allowedClusterIDs returns the cluster_ids this caller may read, or nil when
// no narrowing applies. OSS is single-org and has no team ownership of
// clusters, so nothing narrows by team; the EE build layers team scoping on top
// (a non-admin sees only agent-proxy clusters owned by a team they belong to).
// Kept as the single seam cluster_scope.go consults so the middleware and
// every handler behind it stay byte-identical across editions. An API key's
// own cluster list (token_clusters.go) narrows it in both editions.
func (h *handlers) allowedClusterIDs(r *http.Request) ([]string, bool) {
	ids, narrowed := h.allowedClusterIDsByOrgAndTeam(r)
	// An API key's own cluster list narrows whatever the org and team rules
	// allowed — including "everything" (single-tenant, an admin-role key).
	return narrowIDsByToken(r, ids, narrowed)
}

// allowedClusterIDsByOrgAndTeam is allowedClusterIDs before the API key's
// cluster list is applied.
func (h *handlers) allowedClusterIDsByOrgAndTeam(r *http.Request) ([]string, bool) {
	org, narrow := orgScoped(r)
	if !narrow {
		return nil, false
	}
	if org == "" {
		return []string{}, true // multi-tenant, no org: no cluster (see orgScoped)
	}
	return nil, false
}

// scopeQueryForRequest applies read-side isolation to a public PromQL query.
//
// Org isolation is the HARD boundary and is applied unconditionally. Cluster
// scoping is the selector WITHIN an org, so `?scope=fleet` skips only that: the
// caller is asking for a roll-up over clusters its org already owns — exactly
// the set the Fleet page lists. Widening can never cross an org, because
// scopeQueryByTenant still pins tenant_id to the resolved org in EE; in OSS the
// whole VM belongs to the single tenant anyway (see activeTenantID).
//
// This deliberately mirrors handleAdminMetricsQuery, which has shipped with the
// same tenant-only shape since Spec #09 V2 — the fleet path reuses an existing
// trust model rather than introducing a new one.
func (h *handlers) scopeQueryForRequest(r *http.Request, q string) (string, vmReadFilter) {
	tenant := h.activeTenantID(r)
	// The filter VM enforces itself (vm_read_filter.go). Tenant through
	// metricsTenantPin: in multi-tenant a caller without an org pins to the
	// sentinel, never to "no tenant".
	filter := vmReadFilter{tenant: h.metricsTenantPin(r)}

	if r.URL.Query().Get("scope") == fleetScope {
		// Widening removes the cluster selector, which makes tenant_id the ONLY
		// thing between this read and another org's series — the per-cluster
		// path's fail-closed sentinel is gone. So fail closed on the org axis
		// too: in multi-tenant an unresolved org yields a sentinel that matches
		// nothing, rather than an entirely unscoped query. OSS keeps the empty
		// tenant, where it is the normal single-tenant signal (nothing stamps
		// tenant_id and the whole VM belongs to this install).
		if auth.MultiTenantEnabled && tenant == "" {
			tenant = noTenantSentinel
		}
		// Dropping the cluster pin also drops the confinement it was providing.
		// GET /clusters hides clusters owned by teams the caller isn't in
		// (scopeClustersByTeam), and switching to one is guarded — so before
		// this scope existed, a per-cluster read could only ever describe a
		// cluster the caller was entitled to. A fleet read must reinstate that
		// boundary explicitly, or it hands a team member the cost, node and pod
		// counts of clusters their own cluster list deliberately omits.
		if ids, narrow := h.allowedClusterIDs(r); narrow {
			q = scopeQueryByAllowedClusters(q, ids)
			filter.clusters, filter.setOn = ids, true
		}
		return scopeQueryByTenant(q, tenant), filter
	}

	uid := h.activeClusterUID(r.Context())
	q = scopeQueryByCluster(q, uid)
	if uid == "" {
		uid = noClusterUIDSentinel // same fail-closed rule as scopeQueryByCluster
	}
	filter.cluster = uid
	return scopeQueryByTenant(q, tenant), filter
}

// metricSelectorRE matches PromQL label selectors — the `{...}` chunk
// that follows a metric name or appears bare (e.g. `{source="hubble"}`).
// The simple `\{([^}]*)\}` pattern is enough because none of our query
// shapes include nested braces; label values can contain them in
// principle but all of ours are plain identifiers.
var metricSelectorRE = regexp.MustCompile(`\{([^}]*)\}`)

// bareMetricRE matches metric references that follow our agent's
// naming convention (one of these prefixes + `_` + body). Extend the
// list when a new metric family ships from the agent.
//
// Phase 2 of the Universal Data Plane Plan introduced two more
// scrape sources whose canonical metric names sit outside the
// original five-prefix list:
//
//   - `kubelet_*`  emitted by the agent for kubelet_volume_stats_*
//     (Day 1 of Phase 1)
//   - `kube_*`     emitted by kube-state-metrics scraped via vmagent
//     (Phase 2 Day 2-3)
//
// Without these prefixes, queries like `count(kube_pod_info)` or
// `count(kubelet_volume_stats_used_bytes)` would leave VictoriaMetrics
// unscoped, leaking samples across clusters that share the same VM.
// Fix surfaced in Phase 2 in-vivo testing — the coverage banner
// reported KSM as ACTIVE even when its cluster_id didn't match.
//
// Identifiers used as label names elsewhere — `cluster_id`, `pod_uid`,
// and any future `pod_*` label — would also match this regex. Two
// guards keep them from being misidentified as metric references:
// step 2 of scopeQueryByCluster skips text inside `{...}` selectors,
// AND skips text inside `by(...)` / `without(...)` aggregation clauses
// (see groupingClauseRE). Anything outside both is a real metric ref.
// E1 WS-C added `pv` for the OpenCost cost families: most of them
// already sit under covered prefixes (node_total_hourly_cost,
// container_cpu_allocation, pod_pvc_allocation) but `pv_hourly_cost`
// did not — an unscoped `sum(pv_hourly_cost)` would have summed
// EVERY tenant's volume costs on a shared VM. Exactly the
// multi-cluster leak the lifecycle demo plan warned about.
// `kubecost` (26-nov) for the rest of OpenCost's families: the load
// balancers, the management fee, spot. A Kobi Plan's baseline reads the
// cluster's bill straight from VictoriaMetrics, with no extra_filters behind
// it, so `sum(kubecost_load_balancer_cost)` summed every tenant's.
var bareMetricRE = regexp.MustCompile(
	`\b(?:node|pod|container|kubebolt|kubelet|kube|kubecost|hubble|pv)_[a-zA-Z0-9_]+\b`,
)

// groupingClauseRE matches the start of a PromQL aggregation grouping
// clause: `by(`, `by (`, `without(`, `without (`. The position right
// after the opening `(` is used to walk to the matching `)` so the
// inner identifiers — which are label names, not metric refs — can be
// excluded from pass 2 injection.
var groupingClauseRE = regexp.MustCompile(`\b(?:by|without)\s*\(`)

// scopeQueryByCluster injects `cluster_id="<uid>"` into every metric
// reference in a PromQL expression so a query can't accidentally sum
// series from other clusters that happen to report to the same VM.
// Does nothing when uid is empty (backend couldn't discover the UID,
// e.g. dev-mode without in-cluster creds). Idempotent: existing
// `cluster_id` matchers are left alone.
//
// Three passes:
//
//  0. Mask "..." quoted string literals with placeholders. Without this
//     step a regex-quantifier substring inside an argument to
//     label_replace (e.g. `"^(.+)-[a-z0-9]{6,12}$"`) is mistaken for
//     a label selector `{6,12}` by the brace-aware walker, ending up
//     with `cluster_id` injected into a regex literal — VM rejects.
//  1. Existing `{...}` selectors get `cluster_id` prepended (or are
//     skipped if they already have one). Handles `metric{a="b"}` and
//     bare label sets like `{source="hubble"}`.
//  2. Bare metric references with no selector get a fresh
//     `{cluster_id="..."}` appended. Handles
//     `sum(rate(node_cpu_usage_seconds_total[1m]))` and
//     `rate(node_network_receive_bytes_total[1m])` — query shapes used
//     by CapacityPage and NodesPage that have no `{...}` chunk for
//     pass 1 to find. Pass 2 walks the string honoring `{...}`
//     boundaries so label names inside selectors aren't mistaken for
//     metrics.
//
// Regex-based rather than a real PromQL parser because our query shapes
// are stable and simple. If we ever need multi-cluster aggregation or
// more complex expressions, switch to a proper AST rewrite.
func scopeQueryByCluster(promQL, uid string) string {
	if uid == "" {
		// Fail closed: an unknown UID becomes a sentinel that no real
		// agent would ever emit, so the query returns 0 series instead
		// of leaking data from other clusters in the same VM. Don't
		// short-circuit return — injectLabelMatcher still runs both
		// passes so the sentinel reaches bare metrics too.
		uid = noClusterUIDSentinel
	}
	return injectLabelMatcher(promQL, "cluster_id", uid)
}

// scopeQueryByTenant injects `tenant_id="<org>"` into every metric reference —
// the READ half of the W3 tenant isolation. The ingest path stamps tenant_id
// on every series (prom_write_injector.go for remote_write, agent/tenant_guard.go
// for gRPC), and this constrains a read to its own org. Composes with
// scopeQueryByCluster (run both: org is the hard boundary, cluster the
// selector within it).
//
// No-op when tenantID == "" — the OSS / single-tenant signal (see
// activeTenantID), where series carry no stamped tenant_id and a filter would
// hide them. In EE the caller passes the resolved org UUID, which matches the
// label the ingest path stamped.
func scopeQueryByTenant(promQL, tenantID string) string {
	if tenantID == "" {
		return promQL
	}
	return injectLabelMatcher(promQL, TenantIDLabelName, tenantID)
}

// injectLabelMatcher injects `labelName="value"` into every metric reference in
// a PromQL expression — the shared machinery behind scopeQueryByCluster
// (cluster_id) and scopeQueryByTenant (tenant_id). Idempotent per label: a
// selector that already carries labelName is left alone, so the two scopes
// compose and re-running either is a no-op.
//
// Three passes (plus a mask/unmask for string literals):
//
//  0. Mask "..." quoted string literals so a regex-quantifier substring like
//     `{6,12}` inside a label_replace argument isn't mistaken for a selector.
//  1. Existing `{...}` selectors get labelName prepended (skipped if already
//     present). Handles `metric{a="b"}` and bare `{source="hubble"}`.
//  2. Bare metric references with no selector get a fresh `{labelName="value"}`
//     appended, walking the string so label names inside selectors / `by(...)`
//     clauses aren't mistaken for metrics.
func injectLabelMatcher(promQL, labelName, value string) string {
	return injectMatcherExpr(promQL, labelName, fmt.Sprintf("%s=%q", labelName, value))
}

// injectMatcherExpr is injectLabelMatcher with the matcher supplied verbatim,
// so a caller can use an operator other than `=` — specifically `=~` for a set
// of allowed values (see scopeQueryByAllowedClusters). `labelName` is still
// needed on its own for the idempotency check: a selector that already carries
// the label is left alone regardless of which operator it used.
func injectMatcherExpr(promQL, labelName, injected string) string {
	// Pass 0: mask quoted string literals so their content can't be
	// misread as braces or metric refs by the later passes.
	masked, saved := maskQuotedStrings(promQL)

	// Pass 1: existing `{...}` selectors.
	masked = metricSelectorRE.ReplaceAllStringFunc(masked, func(sel string) string {
		inner := sel[1 : len(sel)-1]
		if strings.Contains(inner, labelName) {
			return sel
		}
		if strings.TrimSpace(inner) == "" {
			return "{" + injected + "}"
		}
		return "{" + injected + "," + inner + "}"
	})

	// Pass 2: bare metric references. Split into "outside-braces" and
	// "inside-braces" regions so identifiers within selectors (label
	// names) aren't rewritten. We pass `nextChar` into injectBareMetrics
	// so a metric that sits right at a chunk boundary followed by `{`
	// (i.e. pass 1 just rewrote its selector) doesn't get a duplicate
	// selector appended.
	var out strings.Builder
	out.Grow(len(masked) + 32)
	depth := 0
	chunkStart := 0
	for i := 0; i < len(masked); i++ {
		c := masked[i]
		if c == '{' {
			if depth == 0 {
				out.WriteString(injectBareMetrics(masked[chunkStart:i], injected, '{'))
				chunkStart = i
			}
			depth++
		} else if c == '}' {
			if depth > 0 {
				depth--
				if depth == 0 {
					out.WriteString(masked[chunkStart : i+1])
					chunkStart = i + 1
				}
			}
		}
	}
	if depth == 0 {
		out.WriteString(injectBareMetrics(masked[chunkStart:], injected, 0))
	} else {
		// Unbalanced braces — shouldn't happen for valid PromQL; emit
		// the trailing chunk verbatim and let VM surface the parse
		// error.
		out.WriteString(masked[chunkStart:])
	}

	// Pass 3: restore original string literals.
	return unmaskQuotedStrings(out.String(), saved)
}

// stringPlaceholderRE matches the synthetic placeholder that
// maskQuotedStrings emits for each "..." literal. The underscored
// shape doesn't match any keyword or metric prefix in bareMetricRE,
// so the walker treats it as inert text.
var stringPlaceholderRE = regexp.MustCompile(`__KB_STR_(\d+)__`)

// maskQuotedStrings replaces every "..." region in s with a stable
// placeholder. Backslash-escaped quotes inside strings are honored.
// Returns the masked text + the original literals indexed by
// placeholder number.
func maskQuotedStrings(s string) (string, []string) {
	var out strings.Builder
	out.Grow(len(s))
	saved := make([]string, 0, 4)
	i := 0
	for i < len(s) {
		c := s[i]
		if c != '"' {
			out.WriteByte(c)
			i++
			continue
		}
		// Scan to the closing quote, respecting `\"` escapes.
		j := i + 1
		for j < len(s) {
			if s[j] == '\\' && j+1 < len(s) {
				j += 2
				continue
			}
			if s[j] == '"' {
				break
			}
			j++
		}
		if j >= len(s) {
			// Unterminated quote — emit the rest verbatim and let VM
			// surface the parse error. No mask saved.
			out.WriteString(s[i:])
			return out.String(), saved
		}
		fmt.Fprintf(&out, "__KB_STR_%d__", len(saved))
		saved = append(saved, s[i:j+1])
		i = j + 1
	}
	return out.String(), saved
}

// unmaskQuotedStrings is the inverse of maskQuotedStrings.
func unmaskQuotedStrings(s string, saved []string) string {
	if len(saved) == 0 {
		return s
	}
	return stringPlaceholderRE.ReplaceAllStringFunc(s, func(m string) string {
		matches := stringPlaceholderRE.FindStringSubmatch(m)
		if len(matches) != 2 {
			return m
		}
		n, err := strconv.Atoi(matches[1])
		if err != nil || n < 0 || n >= len(saved) {
			return m
		}
		return saved[n]
	})
}

// injectBareMetrics finds bare metric references in s and appends a
// `{cluster_id="..."}` selector to each. A reference that's already
// followed by `{` (either inside s or at the chunk boundary via
// nextChar) is left as-is — pass 1 already handled the selector in
// that case. References sitting inside a `by(...)` or `without(...)`
// aggregation clause are also left alone — those are label names,
// not metric refs, even when they happen to share the same prefix
// (e.g. `pod_uid`). Without this guard, queries like
// `sum by (pod_uid) (...)` get rewritten to invalid PromQL
// (`sum by (pod_uid{cluster_id="..."}) (...)`).
func injectBareMetrics(s, injected string, nextChar byte) string {
	matches := bareMetricRE.FindAllStringIndex(s, -1)
	if len(matches) == 0 {
		return s
	}
	skipRegions := findGroupingRegions(s)
	inSkip := func(start int) bool {
		for _, r := range skipRegions {
			if start >= r[0] && start < r[1] {
				return true
			}
		}
		return false
	}
	var sb strings.Builder
	sb.Grow(len(s) + len(matches)*(len(injected)+2))
	last := 0
	for _, m := range matches {
		start, end := m[0], m[1]
		sb.WriteString(s[last:start])
		sb.WriteString(s[start:end])
		last = end
		if inSkip(start) {
			continue
		}
		var follow byte
		if end < len(s) {
			follow = s[end]
		} else {
			follow = nextChar
		}
		if follow != '{' {
			sb.WriteString("{" + injected + "}")
		}
	}
	sb.WriteString(s[last:])
	return sb.String()
}

// findGroupingRegions returns half-open spans [start, end) of the
// inner content of every `by(...)` / `without(...)` clause in s.
// `start` is the index of the first char after the opening `(`;
// `end` is the index of the matching `)`. Nested parentheses
// (rare in our queries but legal in PromQL) are tracked so an
// expression like `by(pod_uid) (sum(...))` doesn't accidentally
// extend the skip region into the metric body.
func findGroupingRegions(s string) [][2]int {
	locs := groupingClauseRE.FindAllStringIndex(s, -1)
	if len(locs) == 0 {
		return nil
	}
	regions := make([][2]int, 0, len(locs))
	for _, loc := range locs {
		innerStart := loc[1] // position after the opening '('
		depth := 1
		j := innerStart
		for ; j < len(s) && depth > 0; j++ {
			switch s[j] {
			case '(':
				depth++
			case ')':
				depth--
			}
		}
		if depth == 0 {
			// j-1 indexes the matching ')'. The skip region excludes
			// the ')' itself so the closing paren remains structurally
			// valid in any subsequent rewriting.
			regions = append(regions, [2]int{innerStart, j - 1})
		}
		// Unbalanced parentheses fall through with no region recorded;
		// VM will surface the parse error if this query reaches it.
	}
	return regions
}

// handleMetricsQueryRange proxies a PromQL range query to the TSDB.
//
// Query params (all required):
//
//	query  — PromQL expression
//	start  — RFC3339 or Unix seconds
//	end    — RFC3339 or Unix seconds
//	step   — Prometheus duration string (e.g. 15s, 1m)
//
// The response is VM's native JSON, returned verbatim. Content-Type is
// forced to application/json since we trust the TSDB response.
func (h *handlers) handleMetricsQueryRange(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("query")
	start := r.URL.Query().Get("start")
	end := r.URL.Query().Get("end")
	step := r.URL.Query().Get("step")

	if q == "" || start == "" || end == "" || step == "" {
		respondError(w, http.StatusBadRequest, "query, start, end, and step are all required")
		return
	}
	// Strip any client-supplied tenant_id/cluster_id so the server's own
	// injection below is authoritative (see stripReservedScopeLabels).
	q = stripReservedScopeLabels(q)

	q, filter := h.scopeQueryForRequest(r, q)

	target, err := url.Parse(metricsStorageURL() + "/api/v1/query_range")
	if err != nil {
		respondError(w, http.StatusInternalServerError, "invalid storage URL")
		return
	}
	params := url.Values{}
	params.Set("query", q)
	params.Set("start", start)
	params.Set("end", end)
	params.Set("step", step)
	filter.apply(params)
	target.RawQuery = params.Encode()

	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target.String(), nil)
	if err != nil {
		respondError(w, http.StatusInternalServerError, "build upstream request")
		return
	}
	req.Header.Set("Accept", "application/json")

	resp, err := metricsHTTPClient.Do(req)
	if err != nil {
		slog.Warn("tsdb query failed", slog.String("error", err.Error()))
		respondError(w, http.StatusBadGateway, "metrics storage unreachable")
		return
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		respondError(w, http.StatusBadGateway, "read upstream body")
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	if _, err := w.Write(body); err != nil {
		slog.Debug("metrics response write", slog.String("error", err.Error()))
	}
}

// handleMetricsQuery proxies a PromQL instant query. Used for single-point
// lookups (current value rather than a time range).
func (h *handlers) handleMetricsQuery(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("query")
	if q == "" {
		respondError(w, http.StatusBadRequest, "query is required")
		return
	}
	// Strip any client-supplied tenant_id/cluster_id so the server's own
	// injection below is authoritative (see stripReservedScopeLabels).
	q = stripReservedScopeLabels(q)
	q, filter := h.scopeQueryForRequest(r, q)
	target, _ := url.Parse(metricsStorageURL() + "/api/v1/query")
	params := url.Values{"query": {q}}
	if t := r.URL.Query().Get("time"); t != "" {
		params.Set("time", t)
	}
	filter.apply(params)
	target.RawQuery = params.Encode()

	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target.String(), nil)
	if err != nil {
		respondError(w, http.StatusInternalServerError, "build upstream request")
		return
	}
	req.Header.Set("Accept", "application/json")

	resp, err := metricsHTTPClient.Do(req)
	if err != nil {
		respondError(w, http.StatusBadGateway, "metrics storage unreachable")
		return
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		respondError(w, http.StatusBadGateway, "read upstream body")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

// handleAdminMetricsQuery is the admin-only PromQL pass-through for the
// /admin/ingest-activity panel's `kubebolt_*` observability metrics (Spec #09
// V2 Item 5b). These are tenant-scoped, NOT cluster-scoped, so it BYPASSES
// scopeQueryByCluster (a cluster_id label doesn't exist on these counters →
// zero series) but STILL applies scopeQueryByTenant (W3b) — an org-admin must
// see only their own org's ingest activity. Other dashboards (Capacity,
// Reliability, Monitor) use the cluster-scoped endpoint because their metrics
// ARE per-cluster.
func (h *handlers) handleAdminMetricsQuery(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("query")
	if q == "" {
		respondError(w, http.StatusBadRequest, "query is required")
		return
	}
	// Strip any client-supplied tenant_id/cluster_id so the server's own
	// injection below is authoritative (see stripReservedScopeLabels).
	q = stripReservedScopeLabels(q)
	// kubebolt_* are tenant-scoped: skip cluster scoping but still filter by
	// org so an admin sees only their own ingest activity. No-op in OSS.
	q = scopeQueryByTenant(q, h.metricsTenantPin(r))
	target, _ := url.Parse(metricsStorageURL() + "/api/v1/query")
	params := url.Values{"query": {q}}
	if t := r.URL.Query().Get("time"); t != "" {
		params.Set("time", t)
	}
	h.adminReadFilter(r).apply(params)
	target.RawQuery = params.Encode()

	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target.String(), nil)
	if err != nil {
		respondError(w, http.StatusInternalServerError, "build upstream request")
		return
	}
	req.Header.Set("Accept", "application/json")

	resp, err := metricsHTTPClient.Do(req)
	if err != nil {
		respondError(w, http.StatusBadGateway, "metrics storage unreachable")
		return
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		respondError(w, http.StatusBadGateway, "read upstream body")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

// handleAdminMetricsQueryRange is the range-query counterpart of
// handleAdminMetricsQuery. Same bypass-cluster-scoping semantic.
func (h *handlers) handleAdminMetricsQueryRange(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("query")
	start := r.URL.Query().Get("start")
	end := r.URL.Query().Get("end")
	step := r.URL.Query().Get("step")
	if q == "" || start == "" || end == "" || step == "" {
		respondError(w, http.StatusBadRequest, "query, start, end, and step are all required")
		return
	}
	// Strip any client-supplied tenant_id/cluster_id so the server's own
	// injection below is authoritative (see stripReservedScopeLabels).
	q = stripReservedScopeLabels(q)
	// Tenant-scope the kubebolt_* range query (cluster scoping skipped — see
	// handleAdminMetricsQuery). No-op in OSS.
	q = scopeQueryByTenant(q, h.metricsTenantPin(r))
	target, err := url.Parse(metricsStorageURL() + "/api/v1/query_range")
	if err != nil {
		respondError(w, http.StatusInternalServerError, "invalid storage URL")
		return
	}
	params := url.Values{}
	params.Set("query", q)
	params.Set("start", start)
	params.Set("end", end)
	params.Set("step", step)
	h.adminReadFilter(r).apply(params)
	target.RawQuery = params.Encode()

	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target.String(), nil)
	if err != nil {
		respondError(w, http.StatusInternalServerError, "build upstream request")
		return
	}
	req.Header.Set("Accept", "application/json")

	resp, err := metricsHTTPClient.Do(req)
	if err != nil {
		slog.Warn("admin tsdb query failed", slog.String("error", err.Error()))
		respondError(w, http.StatusBadGateway, "metrics storage unreachable")
		return
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		respondError(w, http.StatusBadGateway, "read upstream body")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

// adminReadFilter is the VM-enforced filter for the admin kubebolt_* reads:
// the org only — those counters are tenant-scoped and carry no cluster_id —
// plus, for an API key narrowed to some clusters, those clusters. A narrowed
// key reads nothing tenant-wide it could not read cluster by cluster.
func (h *handlers) adminReadFilter(r *http.Request) vmReadFilter {
	f := vmReadFilter{tenant: h.metricsTenantPin(r)}
	if set, narrowed := tokenClusterSet(r); narrowed {
		for id := range set {
			f.clusters = append(f.clusters, id)
		}
		f.setOn = true
	}
	return f
}
