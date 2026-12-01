package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/labels"

	"github.com/kubebolt/kubebolt/apps/api/internal/cluster"
	"github.com/kubebolt/kubebolt/apps/api/internal/extclassify"
)

// FlowEdge is the rendered-friendly shape of a single flow, for both
// pod-to-pod and pod-to-external destinations. Matches what the
// frontend ClusterMap wants to read without doing further PromQL
// parsing.
//
// For external flows (destination outside the cluster), DstPod and
// DstNamespace are empty and DstIP carries the peer address. DstFqdn
// is populated when a DNS resolution from the same source pod to that
// IP was observed — letting the UI show a hostname instead of a
// raw address.
type FlowEdge struct {
	SrcNamespace string     `json:"srcNamespace"`
	SrcPod       string     `json:"srcPod"`
	DstNamespace string     `json:"dstNamespace"`
	DstPod       string     `json:"dstPod"`
	DstIP        string     `json:"dstIp,omitempty"`
	DstFqdn      string     `json:"dstFqdn,omitempty"`
	Verdict      string     `json:"verdict"`
	RatePerSec   float64    `json:"ratePerSec"`
	L7           *L7Summary `json:"l7,omitempty"`
}

// L7Summary decorates a forwarded edge with HTTP observations when the
// Cilium proxy has L7 visibility enabled for the destination pod.
// Absent on edges where no HTTP traffic was parsed.
type L7Summary struct {
	RequestsPerSec float64            `json:"requestsPerSec"`
	StatusClass    map[string]float64 `json:"statusClass"` // ok / redir / client_err / server_err / info / unknown → req/s
	AvgLatencyMs   float64            `json:"avgLatencyMs,omitempty"`
}

// FlowEdgesResponse wraps the edge list with window metadata so the UI
// can label the chart ("last 5m") without guessing.
type FlowEdgesResponse struct {
	Edges         []FlowEdge `json:"edges"`
	WindowMinutes int        `json:"windowMinutes"`
	Source        string     `json:"source"` // always "hubble" for now
	// SourcePresent is true when pod_flow_events_total has series for this
	// cluster within a 15m lookback — even when none fall inside the rate
	// window. It lets the UI tell "flows exist, none in the window" (quiet
	// cluster or ingest catching up after a reconnect) apart from "no Hubble
	// source at all" (never installed / agent metrics-only), so a transient
	// ingest gap doesn't read as a misconfiguration.
	SourcePresent bool `json:"sourcePresent"`
}

// handleFlowEdges executes the PromQL that aggregates pod_flow_events_total
// into per-pair rates over the requested window and shapes the result as
// FlowEdgesResponse. Params:
//
//	window=5m   (default 5, accepts plain minutes as integer)
//	namespace=<ns>  (optional — filters both src and dst to that namespace)
//
// The window is capped at 60 minutes to keep cardinality reasonable.
//
// When the agent has received L7 HTTP events from the Hubble proxy, two
// additional queries enrich the forwarded edges with status-class and
// average latency so the cluster map can color edges by HTTP health.
func (h *handlers) handleFlowEdges(w http.ResponseWriter, r *http.Request) {
	// 1-minute default: the cluster map is a "current activity" view, not
	// a historical one. Longer windows mask recent status-class changes
	// (e.g. a burst of 5xx takes minutes to dominate a 5m rate), which
	// the user has to wait out. Agent flushes every 5s, so 1m is plenty
	// of samples for stable rate() even on quiet pairs.
	windowMin := 1
	if v := r.URL.Query().Get("window"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			respondError(w, http.StatusBadRequest, "window must be a positive integer (minutes)")
			return
		}
		if n > 60 {
			n = 60
		}
		windowMin = n
	}

	ns := r.URL.Query().Get("namespace")

	resp, err := h.computeFlowEdges(r.Context(), windowMin, ns)
	if err != nil {
		respondError(w, http.StatusBadGateway, err.Error())
		return
	}
	respondJSON(w, http.StatusOK, resp)
}

// flowScope is whose flows a query may read: the cluster UID and the org the
// series are scoped to, and the connector whose caches tell pod and node
// addresses from external ones (nil for a metrics-only cluster).
type flowScope struct {
	uid    string
	tenant string
	conn   *cluster.Connector
}

// flowScopeFor resolves the scope from the request context — the same
// per-request accessors the dashboards use, never the global active slot.
func (h *handlers) flowScopeFor(ctx context.Context) flowScope {
	sc := flowScope{uid: h.activeClusterUID(ctx), tenant: h.activeTenantIDFor(ctx)}
	if h.manager != nil {
		sc.conn = h.manager.Connector(ctx)
	}
	return sc
}

// scope pins a query to the cluster and the org.
func (sc flowScope) scope(q string) string {
	return scopeQueryByTenant(scopeQueryByCluster(q, sc.uid), sc.tenant)
}

// computeFlowEdges is the body of GET /flows/edges for any caller that holds
// only a context (Kobi's get_external_connections): the cluster comes from
// ctx and so does the org — auth.TenantIDFromContext, with the same
// "default" → no tenant filter rule as the handler.
func (h *handlers) computeFlowEdges(ctx context.Context, windowMin int, ns string) (FlowEdgesResponse, error) {
	return computeFlowEdgesIn(ctx, h.flowScopeFor(ctx), windowMin, ns)
}

// computeFlowEdgesIn runs the flow queries for an explicit scope. The only
// error is the pod-to-pod query failing; every other query is best-effort.
func computeFlowEdgesIn(ctx context.Context, sc flowScope, windowMin int, ns string) (FlowEdgesResponse, error) {
	var eventsSelector string
	var httpSelector string
	var latSelector string
	if ns != "" {
		// Match either side in the requested namespace. Intra-namespace
		// traffic lights up both halves of the OR naturally.
		eventsSelector = fmt.Sprintf(`{source_namespace=%q,source="hubble"} or pod_flow_events_total{destination_namespace=%q,source="hubble"}`, ns, ns)
		httpSelector = fmt.Sprintf(`{source_namespace=%q,source="hubble"} or pod_flow_http_requests_total{destination_namespace=%q,source="hubble"}`, ns, ns)
		latSelector = fmt.Sprintf(`{source_namespace=%q,source="hubble"} or pod_flow_http_latency_seconds_sum{destination_namespace=%q,source="hubble"}`, ns, ns)
	} else {
		eventsSelector = `{source="hubble"}`
		httpSelector = `{source="hubble"}`
		latSelector = `{source="hubble"}`
	}
	// External and DNS queries always filter by source_namespace only —
	// destinations are external so there's no destination_namespace to
	// match when the user is scoping to a single namespace.
	var externalSelector, dnsSelector string
	if ns != "" {
		externalSelector = fmt.Sprintf(`{source_namespace=%q,source="hubble"}`, ns)
		dnsSelector = fmt.Sprintf(`{source_namespace=%q,source="hubble"}`, ns)
	} else {
		externalSelector = `{source="hubble"}`
		dnsSelector = `{source="hubble"}`
	}

	// Scope all three queries to the currently-connected cluster so a
	// secondary cluster (e.g. docker-desktop running in parallel with
	// kind) doesn't contribute flows that belong to a different
	// visual.
	// Tenant isolation: scope every flow query to the requesting org's
	// tenant_id too, not just the cluster. Without it a tenant with no agent
	// (no flows of its own) would see the default tenant's Hubble traffic on
	// the Cluster Map. "" (default org / OSS) leaves the query unscoped.
	scope := sc.scope
	eventsQuery := scope(fmt.Sprintf(
		`sum by (source_namespace, source_pod, destination_namespace, destination_pod, verdict) (rate(pod_flow_events_total%s[%dm]))`,
		eventsSelector, windowMin,
	))
	httpQuery := scope(fmt.Sprintf(
		`sum by (source_namespace, source_pod, destination_namespace, destination_pod, status_class) (rate(pod_flow_http_requests_total%s[%dm]))`,
		httpSelector, windowMin,
	))
	// Avg latency = rate(sum) / rate(count). Small windows with 0 count
	// yield NaN, which we filter out below.
	latQuery := scope(fmt.Sprintf(
		`sum by (source_namespace, source_pod, destination_namespace, destination_pod) (rate(pod_flow_http_latency_seconds_sum%s[%dm])) / sum by (source_namespace, source_pod, destination_namespace, destination_pod) (rate(pod_flow_http_latency_seconds_count%s[%dm]))`,
		latSelector, windowMin, latSelector, windowMin,
	))
	// Pod-to-external L4 flows — destination outside the cluster.
	// destination_ip carries the peer address; the DNS query below lets
	// us label it with an FQDN when the same pod resolved it recently.
	externalQuery := scope(fmt.Sprintf(
		`sum by (source_namespace, source_pod, destination_ip, verdict) (rate(pod_flow_external_events_total%s[%dm]))`,
		externalSelector, windowMin,
	))
	// DNS resolutions keyed to (src pod, ip) so the map below is O(1)
	// per external flow lookup. FQDN wins from the row with the
	// highest rate if the same IP resolves from multiple hostnames
	// (rare, e.g. CNAMEs observed both as origin and canonical).
	dnsQuery := scope(fmt.Sprintf(
		`sum by (source_namespace, source_pod, resolved_ip, fqdn) (rate(pod_dns_resolutions_total%s[%dm]))`,
		dnsSelector, windowMin,
	))

	eventsRows, err := runInstantQuery(ctx, eventsQuery)
	if err != nil {
		return FlowEdgesResponse{}, err
	}

	// L7 queries are best-effort — if they fail (metric doesn't exist
	// yet, VM hiccup) we still return the event rates. The cluster map
	// falls back to verdict coloring.
	httpRows, _ := runInstantQuery(ctx, httpQuery)
	latRows, _ := runInstantQuery(ctx, latQuery)
	// External flows + DNS are also best-effort. Clusters without
	// Cilium L7 DNS visibility simply see no FQDN labels; the external
	// edges still render, just with destination_ip as the visible peer.
	externalRows, _ := runInstantQuery(ctx, externalQuery)
	dnsRows, _ := runInstantQuery(ctx, dnsQuery)

	// Pre-bucket HTTP by pair so the edge-build loop below is O(1) lookup.
	httpByPair := map[pairKey]*L7Summary{}
	for _, row := range httpRows {
		k := pairKey{
			srcNs:  row.Labels["source_namespace"],
			srcPod: row.Labels["source_pod"],
			dstNs:  row.Labels["destination_namespace"],
			dstPod: row.Labels["destination_pod"],
		}
		sc := row.Labels["status_class"]
		if sc == "" {
			sc = "unknown"
		}
		s := httpByPair[k]
		if s == nil {
			s = &L7Summary{StatusClass: map[string]float64{}}
			httpByPair[k] = s
		}
		s.StatusClass[sc] += row.Value
		s.RequestsPerSec += row.Value
	}
	for _, row := range latRows {
		k := pairKey{
			srcNs:  row.Labels["source_namespace"],
			srcPod: row.Labels["source_pod"],
			dstNs:  row.Labels["destination_namespace"],
			dstPod: row.Labels["destination_pod"],
		}
		// VM returns NaN as "NaN" string; ParseFloat handles that and
		// yields NaN which we reject (!=), keeping the latency absent.
		if row.Value != row.Value || row.Value <= 0 {
			continue
		}
		if s := httpByPair[k]; s != nil {
			s.AvgLatencyMs = row.Value * 1000
		}
	}

	// Build a (src pod, resolved ip) → fqdn map, keeping the FQDN
	// with the highest resolution rate when an IP is known by several
	// names. This is the lookup table for turning external destination_ip
	// into a human-readable hostname.
	dnsByPodIP := map[dnsKey]dnsValue{}
	for _, row := range dnsRows {
		k := dnsKey{
			srcNs:  row.Labels["source_namespace"],
			srcPod: row.Labels["source_pod"],
			ip:     row.Labels["resolved_ip"],
		}
		if k.ip == "" {
			continue
		}
		if cur, ok := dnsByPodIP[k]; !ok || row.Value > cur.rate {
			dnsByPodIP[k] = dnsValue{fqdn: row.Labels["fqdn"], rate: row.Value}
		}
	}

	edges := buildPodFlowEdges(eventsRows, httpByPair)

	// Build a pod-IP → (namespace, name) index from the informer cache so
	// "external" rows whose destination_ip is actually a pod IP get
	// reclassified as pod-to-pod edges. Hubble drops the destination
	// identity when its
	// resolver loses the race against pod restarts, identity propagation,
	// or hostNetwork hops; the cluster state we already hold lets us
	// recover the mapping without an extra round trip. Built once per
	// request — the lister is in-memory and the index is GC'd after.
	podByIP := map[string]podRef{}
	nodeByIP := map[string]string{}
	// Pod CIDR ranges (one per node) let us distinguish a stale internal
	// IP — pod that died inside the metric rate window so the lister no
	// longer has it — from a genuinely external destination. Stale
	// internal IPs would otherwise pile up in the synthetic (external)
	// region after every pod restart.
	var podCIDRs []*net.IPNet
	if conn := sc.conn; conn != nil {
		if pl := conn.PodLister(); pl != nil {
			if pods, err := pl.List(labels.Everything()); err == nil {
				podByIP = podIndexByIP(pods)
			}
		}
		if nl := conn.NodeLister(); nl != nil {
			if nodes, err := nl.List(labels.Everything()); err == nil {
				nodeByIP = nodeIndexByIP(nodes)
				for _, n := range nodes {
					cidrs := n.Spec.PodCIDRs
					if len(cidrs) == 0 && n.Spec.PodCIDR != "" {
						cidrs = []string{n.Spec.PodCIDR}
					}
					for _, c := range cidrs {
						if _, ipnet, err := net.ParseCIDR(c); err == nil {
							podCIDRs = append(podCIDRs, ipnet)
						}
					}
				}
			}
		}
	}
	isClusterInternalIP := func(s string) bool {
		ip := net.ParseIP(s)
		if ip == nil {
			return false
		}
		for _, cidr := range podCIDRs {
			if cidr.Contains(ip) {
				return true
			}
		}
		return false
	}

	apiServer := map[string]bool{}
	for _, ip := range apiServerAddresses(sc.conn) {
		apiServer[ip] = true
	}
	edges = append(edges, externalPeers{
		podByIP:   podByIP,
		inPodCIDR: isClusterInternalIP,
		apiServer: apiServer,
		nodeByIP:  nodeByIP,
		dns:       dnsByPodIP,
	}.edges(externalRows)...)

	resp := FlowEdgesResponse{
		Edges:         edges,
		WindowMinutes: windowMin,
		Source:        "hubble",
		SourcePresent: len(edges) > 0,
	}
	// If the rate window came back empty, probe a wider 15m lookback to
	// distinguish "flows exist for this cluster but none landed in the window"
	// (quiet cluster, or ingest catching up after an agent reconnect) from "no
	// flow series at all" (Hubble not installed / agent in metrics-only mode).
	// Same cluster scope as the main queries. Best-effort — on probe failure we
	// leave SourcePresent=false and the UI shows the setup CTA.
	if !resp.SourcePresent {
		presence, _ := runInstantQuery(ctx, scope(`count(count_over_time(pod_flow_events_total{source="hubble"}[15m]))`))
		resp.SourcePresent = len(presence) > 0 && presence[0].Value > 0
	}
	return resp, nil
}

// dnsKey is one pod's DNS answer for one address; dnsValue the name it resolved
// and how often.
type dnsKey struct{ srcNs, srcPod, ip string }
type dnsValue struct {
	fqdn string
	rate float64
}

// podRef is a pod by namespace and name.
type podRef struct{ namespace, name string }

// apiServerFQDN names the API server's addresses on the map: the name pods
// reach it by, which get_external_connections also reads as kube-apiserver.
const apiServerFQDN = "kubernetes.default.svc"

// externalPeers turns external flow rows (an IP instead of a destination pod)
// into edges, from the cluster state read once per request.
type externalPeers struct {
	podByIP   map[string]podRef
	inPodCIDR func(ip string) bool
	// apiServer are the kubernetes Service's endpoints. On a managed control
	// plane (EKS, AKS, GKE) they are neither a pod nor outside the cluster,
	// and without a name they showed up in "(external)" as bare VPC IPs.
	apiServer map[string]bool
	// nodeByIP names the nodes' addresses. Traffic to a node (the kubelet, or
	// a hostNetwork pod listening on it) arrives as an external row with the
	// node's IP, and the map drew it to whichever hostNetwork pod on that node
	// the lister returned last (finding #76).
	nodeByIP map[string]string
	dns      map[dnsKey]dnsValue
}

// edges skips non-unicast destinations (isExternalPeer) and rows with no
// traffic in the window, then:
//  1. IP matches a current pod        → pod-to-pod edge
//  2. IP is in a pod CIDR but no match → dropped (orphan from the rate
//     window: the pod died and its IP is not recycled yet)
//  3. anything else                   → external edge, named by this pod's
//     recent DNS answer, else apiServerFQDN when it is the API server (on
//     kind or kubeadm a control-plane node's address), else the node's name
func (p externalPeers) edges(rows []vmRow) []FlowEdge {
	var out []FlowEdge
	for _, row := range rows {
		srcNs := row.Labels["source_namespace"]
		srcPod := row.Labels["source_pod"]
		ip := row.Labels["destination_ip"]
		if !isExternalPeer(ip) {
			continue
		}
		// The agent keeps one cumulative counter per (pod, destination IP)
		// from the moment it starts and sends every one on each flush, so an
		// address a pod reached once an hour ago still comes back, at rate 0.
		// A managed endpoint that answers each lookup with a new address (S3)
		// left dozens of idle endpoints in "(external)" for the window's
		// "live" view; a pod that no longer talks to something is not an edge.
		if row.Value <= 0 {
			continue
		}
		edge := FlowEdge{
			SrcNamespace: srcNs,
			SrcPod:       srcPod,
			Verdict:      row.Labels["verdict"],
			RatePerSec:   row.Value,
		}
		if ref, ok := p.podByIP[ip]; ok {
			edge.DstNamespace = ref.namespace
			edge.DstPod = ref.name
		} else if p.inPodCIDR != nil && p.inPodCIDR(ip) {
			// Stale pod IP: the matching live pod, if any, already has its
			// current edge.
			continue
		} else {
			edge.DstIP = ip
			if v, ok := p.dns[dnsKey{srcNs: srcNs, srcPod: srcPod, ip: ip}]; ok {
				edge.DstFqdn = v.fqdn
			} else if p.apiServer[ip] {
				edge.DstFqdn = apiServerFQDN
			} else if node, ok := p.nodeByIP[ip]; ok {
				edge.DstFqdn = node
			}
		}
		out = append(out, edge)
	}
	return out
}

// podIndexByIP maps each pod's IP to the pod, for external rows whose address is
// really a pod. hostNetwork pods are left out: their IP is the node's, shared by
// every hostNetwork pod on it, so the last one listed won traffic meant for the
// node or for another of them. Their node's address is named by nodeIndexByIP.
func podIndexByIP(pods []*corev1.Pod) map[string]podRef {
	out := make(map[string]podRef, len(pods))
	for _, p := range pods {
		if p.Spec.HostNetwork || p.Status.PodIP == "" {
			continue
		}
		out[p.Status.PodIP] = podRef{namespace: p.Namespace, name: p.Name}
	}
	return out
}

// nodeIndexByIP maps each node's internal and external addresses to its name.
func nodeIndexByIP(nodes []*corev1.Node) map[string]string {
	out := map[string]string{}
	for _, n := range nodes {
		for _, a := range n.Status.Addresses {
			if (a.Type == corev1.NodeInternalIP || a.Type == corev1.NodeExternalIP) && a.Address != "" {
				out[a.Address] = n.Name
			}
		}
	}
	return out
}

// isExternalPeer reports whether an external flow's destination IP is a host the
// map can draw as an endpoint. Multicast and unspecified addresses are not
// (extclassify.IsNonUnicast, the rule get_external_connections applies too): a
// pod sends an IPv6 Router Solicitation to ff02::2 when its interface comes up,
// an IPv4-only datapath drops it, and the map drew a red edge to an "(external)"
// endpoint after every pod restart. An address that does not parse is kept: the
// map shows what the agent reported rather than hiding it.
func isExternalPeer(ip string) bool {
	if ip == "" {
		return false
	}
	a, err := netip.ParseAddr(ip)
	return err != nil || !extclassify.IsNonUnicast(a)
}

// pairKey identifies a directed pod-to-pod flow (source → destination) for
// joining L4 event rows with their L7 summary.
type pairKey struct{ srcNs, srcPod, dstNs, dstPod string }

func pairKeyOf(row vmRow) pairKey {
	return pairKey{
		srcNs:  row.Labels["source_namespace"],
		srcPod: row.Labels["source_pod"],
		dstNs:  row.Labels["destination_namespace"],
		dstPod: row.Labels["destination_pod"],
	}
}

// buildPodFlowEdges turns pod-to-pod L4 event rows into edges, attaching each
// pair's L7 summary and collapsing the redirect/forward duplication an L7
// CiliumNetworkPolicy introduces.
//
// An L7 CNP makes Cilium redirect matching traffic to its Envoy proxy, which
// Hubble reports as a SECOND L4 flow — verdict "redirected" — alongside the
// "forwarded" one for the same pair. The HTTP metric lands on the forwarded leg,
// so the redirected row carries no L7 and would draw a ghost "No L7 visibility"
// edge over the real one. So: drop a redirect when a forwarded edge already
// covers the pair; surface a lone redirect (no forwarded counterpart in the
// window) as forwarded, since it IS an allowed flow.
func buildPodFlowEdges(eventsRows []vmRow, httpByPair map[pairKey]*L7Summary) []FlowEdge {
	// The agent sends every counter it holds on each flush, so a pair that talked
	// once since it started comes back at rate 0 and was drawn as a live edge
	// with one particle (finding #76). Rows with no traffic in the window go
	// first, before the merge below: an idle forwarded row must not make a
	// redirected twin that does carry traffic give way to it.
	live := make([]vmRow, 0, len(eventsRows))
	for _, row := range eventsRows {
		if row.Value > 0 {
			live = append(live, row)
		}
	}

	forwardedPairs := map[pairKey]bool{}
	for _, row := range live {
		if row.Labels["verdict"] == "forwarded" {
			forwardedPairs[pairKeyOf(row)] = true
		}
	}

	edges := make([]FlowEdge, 0, len(live))
	for _, row := range live {
		k := pairKeyOf(row)
		verdict := row.Labels["verdict"]
		if verdict == "redirected" {
			if forwardedPairs[k] {
				continue // redundant with the forwarded edge — skip the ghost
			}
			verdict = "forwarded" // lone L7-proxied flow: it's allowed
		}
		edge := FlowEdge{
			SrcNamespace: k.srcNs,
			SrcPod:       k.srcPod,
			DstNamespace: k.dstNs,
			DstPod:       k.dstPod,
			Verdict:      verdict,
			RatePerSec:   row.Value,
		}
		// Only attach L7 to the forwarded edge — dropped flows by
		// definition never reached the proxy.
		if edge.Verdict == "forwarded" {
			if s, ok := httpByPair[k]; ok {
				edge.L7 = s
			}
		}
		edges = append(edges, edge)
	}
	return edges
}

// vmRow is one result row from a VictoriaMetrics instant query, shaped
// for the handler's needs (labels + parsed float value).
type vmRow struct {
	Labels map[string]string
	Value  float64
}

func runInstantQuery(ctx context.Context, query string) ([]vmRow, error) {
	return runInstantQueryAt(ctx, query, time.Time{})
}

// runInstantQueryAt evaluates the query at a moment in the past (a window
// that ended before now); the zero time is now.
func runInstantQueryAt(ctx context.Context, query string, at time.Time) ([]vmRow, error) {
	return runInstantQueryWith(ctx, metricsHTTPClient, query, at)
}

// runInstantQueryWith is runInstantQueryAt on a client of its own: its call
// site's label and timeout (right-sizing's usage reads).
func runInstantQueryWith(ctx context.Context, client *http.Client, query string, at time.Time) ([]vmRow, error) {
	target, _ := url.Parse(metricsStorageURL() + "/api/v1/query")
	params := url.Values{"query": {query}}
	if !at.IsZero() {
		params.Set("time", strconv.FormatInt(at.Unix(), 10))
	}
	target.RawQuery = params.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("build upstream request")
	}
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("metrics storage unreachable")
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("read upstream body")
	}
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("upstream %d: %s", resp.StatusCode, string(body))
	}

	var vmResp struct {
		Data struct {
			Result []struct {
				Metric map[string]string `json:"metric"`
				Value  [2]interface{}    `json:"value"`
			} `json:"result"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &vmResp); err != nil {
		return nil, fmt.Errorf("parse upstream body: %s", err.Error())
	}

	out := make([]vmRow, 0, len(vmResp.Data.Result))
	for _, r := range vmResp.Data.Result {
		rateStr, ok := r.Value[1].(string)
		if !ok {
			continue
		}
		rate, err := strconv.ParseFloat(rateStr, 64)
		if err != nil {
			continue
		}
		out = append(out, vmRow{Labels: r.Metric, Value: rate})
	}
	return out, nil
}
