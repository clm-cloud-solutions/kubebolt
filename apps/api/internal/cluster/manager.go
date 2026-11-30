package cluster

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/kubebolt/kubebolt/apps/api/internal/agent/channel"
	"github.com/kubebolt/kubebolt/apps/api/internal/agentversion"
	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/insights"
	"github.com/kubebolt/kubebolt/apps/api/internal/metrics"
	"github.com/kubebolt/kubebolt/apps/api/internal/models"
	"github.com/kubebolt/kubebolt/apps/api/internal/websocket"
)

// Manager handles multiple cluster connections and switching between them.
type Manager struct {
	mu              sync.RWMutex
	kubeconfigPath  string
	kubeConfig      *clientcmdapi.Config
	inCluster       bool // true when running inside Kubernetes (no kubeconfig file)
	activeContext   string
	connector       *Connector
	collector       *metrics.Collector
	engine          *insights.Engine
	wsHub           *websocket.Hub
	metricInterval  time.Duration
	insightInterval time.Duration
	cancelFn        context.CancelFunc
	connErr         error          // set when the active context failed to connect
	storage         ClusterStore   // optional — nil when auth disabled; drives user-uploaded contexts and display names. W1 seam: BoltDB *Storage (OSS), Postgres (EE).
	selection       SelectionStore // optional — remembers the selected cluster across restarts (selection.go).
	adoptScheduled  atomic.Bool    // a default pick is already pending (selection.go).

	// agentRegistry is the live registry of connected kubebolt-agents.
	// Set by main.go via SetAgentRegistry once the gRPC server is up.
	// nil when the agent channel is disabled — agent-proxy clusters
	// then refuse to register.
	agentRegistry *channel.AgentRegistry
	// agentProxyContexts maps the synthetic contextName under which an
	// agent-proxy cluster is exposed in ListClusters → cluster_id.
	// Lookup-on-connect lets the manager pick the right ClusterAccess
	// without bolting a new field onto every kubeconfig entry.
	agentProxyContexts map[string]string
	// profiles cachea proveedor/región/versión por cluster_id para que la LISTA
	// de clusters pueda servirlos sin conectar a ninguno. Ver profile.go.
	profiles *profileCache
	// metricsOnlyContexts maps the synthetic contextName of a cluster whose agent
	// ships metrics but does NOT advertise kube-proxy → cluster_id. Parallel to
	// agentProxyContexts but NEVER gets a connector: connectToContextLocked skips
	// the WaitForCacheSync for these, ListClusters flags them Mode="metrics-only",
	// and requireConnector degrades the resource views instead of 503-ing.
	metricsOnlyContexts map[string]string

	// onNewInsight is invoked for each newly detected insight; wired to the
	// notifications manager from main.go. Nil when notifications are disabled.
	onNewInsight func(clusterContext string, insight models.Insight)
	// onResolvedInsight is invoked when an insight transitions to resolved.
	// Nil when notifications are disabled or includeResolved is false.
	onResolvedInsight func(clusterContext string, insight models.Insight)

	// insightStore persists insight identities across restarts (Sprint 0).
	// Set by main.go via SetInsightStore; nil when the BoltDB store is
	// unavailable, in which case engines run in-memory-only. tenantID
	// scopes every persisted record ("default" in OSS single-tenant).
	insightStore insights.InsightStore
	tenantID     string

	// cacheSyncTimeoutFn returns the live informer cache-sync deadline for a
	// cold connect, read per-connect so a Settings → General change takes
	// effect on the next switch with no restart. nil → connector uses its
	// built-in default. Wired from main.go to settingsRuntime.General().
	cacheSyncTimeoutFn func() time.Duration

	// connectTimeoutFn returns the live hard outer deadline on a single cluster
	// connect (startRuntime), read per-connect so a Settings → Agents & Ingest
	// change applies with no restart. nil / 0 → the DefaultConnectTimeout package
	// var (env baseline). Wired from main.go to settingsRuntime.IngestChannel().
	connectTimeoutFn func() time.Duration

	// runtimes holds per-(tenant,cluster) runtimes for NON-active clusters
	// (W2). The active cluster's runtime stays in the fields above
	// (m.connector/collector/engine/cancelFn); lazy spin-up into this pool
	// lands in A.3b. nil until first use — reads of a nil map are safe.
	runtimes map[poolKey]*clusterRuntime
	// spinFailures remembers each pooled runtime's last failed connect, so the
	// requests that keep arriving for it do not each start another one
	// (spin_backoff.go).
	spinFailures map[poolKey]*spinFailure

	// poolIdleTimeout / poolMaxRuntimes bound the parked-runtime pool (A.3d).
	// Each pooled runtime keeps live informers (memory + apiserver watches),
	// so the pool can't grow without bound: the reaper evicts runtimes idle
	// longer than poolIdleTimeout, and parking evicts the LRU when the pool
	// would exceed poolMaxRuntimes. Zero disables the respective limit (the
	// active runtime is never pooled, so it's never evicted; pinned runtimes,
	// runtimeIsPinnedLocked, are exempt from both). reaperStop stops the reaper
	// goroutine from Stop().
	poolIdleTimeout time.Duration
	poolMaxRuntimes int
	reaperStop      chan struct{}

	// activeGate is the broadcast gate of the CURRENTLY active runtime (the one
	// in m.connector/m.engine). Held true while active; parking flips it false
	// before stashing the runtime in the pool, and promoting flips the target's
	// gate true. Lets parked runtimes keep their informers + eval loop alive
	// (instant switch-back) without leaking WS events for a cluster nobody is
	// viewing (A.4 OSS hole). nil when nothing is connected.
	activeGate *atomic.Bool

	// metricsFreshness answers "is this metrics-only cluster shipping samples
	// into VM right now?" off the request path (its own mutex, never m.mu). The
	// robust liveness signal for metrics-only clusters: vmagent's HTTP ingest is
	// independent of the gRPC AgentChannel, so a flapping/absent channel mustn't
	// show OFFLINE while metrics still flow. nil in direct-struct test managers
	// (fresh() is nil-safe).
	metricsFreshness *metricsFreshnessCache
}

// poolKey identifies a pooled runtime. tenant is "default" in OSS.
type poolKey struct{ tenant, cluster string }

// clusterRuntime bundles the live machinery for one (tenant,cluster): the
// connector (informers), metrics collector, insights engine, and the cancel
// that tears down their goroutines. The active cluster's runtime currently
// lives in the Manager's own fields; pooled runtimes for non-active clusters
// (EE/multi-tenant) populate Manager.runtimes in A.3b.
// Design: internal/kubebolt-w2-connector-pool-design.md.
type clusterRuntime struct {
	connector *Connector
	collector *metrics.Collector
	engine    *insights.Engine
	cancelFn  context.CancelFunc
	connErr   error
	// gate is the shared active/parked broadcast switch for this runtime's
	// connector + engine (A.4 OSS hole). true = broadcasting (active), false =
	// parked (informers + eval keep running, WS broadcasts suppressed). The
	// manager flips it on park/promote; the connector and engine read it.
	gate *atomic.Bool
	// lastUsed is the wall-clock time this runtime was last parked or served
	// from the pool (A.3d). The idle reaper evicts pooled runtimes whose
	// lastUsed predates poolIdleTimeout; the cap evicts the LRU (oldest
	// lastUsed). Zero/unused for the active runtime — it's never pooled.
	// Guarded by Manager.mu.
	lastUsed time.Time
	// ready is closed when a pooled runtime finishes building (success or
	// failure), so concurrent callers single-flight on the same spin instead
	// of each launching a connector. nil for the active runtime (built
	// synchronously under the lock).
	ready chan struct{}
	// startedAt is when a pooled runtime's build began, and building the
	// connector it is building, published once the permission probe is done:
	// the connect progress reads them without waiting on ready
	// (prepare_progress.go).
	startedAt time.Time
	building  atomic.Pointer[Connector]
}

// SetInsightStore wires the persistent insights store + tenant scope. The
// initial cluster connection is async (kicked off inside NewManager), so the
// engine may ALREADY exist by the time main.go calls this — created with a nil
// store (the boot race). Future engines pick up m.insightStore; the live one
// is updated in place via engine.SetStore so it persists + serves history this
// session too. tenantID defaults to "default" (OSS single-tenant) when empty.
// InsightStore expone el store persistido de insights.
//
// Existe para que la FLOTA pueda leer el estado real de cada cluster sin
// conectar a ninguno. Hasta ahora el único camino al store pasaba por el
// engine (`/insights` → `eng.ListHistory`), y el engine exige un connector
// vivo — así que una vista de flota sólo podía hablar del cable, y decía
// «Healthy» de un cluster cuyo propio Overview decía «warning».
//
// El store no necesita connector: guarda por (tenant, cluster, fingerprint) y
// sobrevive a reinicios. Leer de aquí garantiza además que la flota y el
// Overview digan lo MISMO, porque es el mismo dato y no una segunda forma de
// deducirlo.
func (m *Manager) InsightStore() insights.InsightStore {
	if m == nil {
		return nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.insightStore
}

func (m *Manager) SetInsightStore(store insights.InsightStore, tenantID string) {
	m.mu.Lock()
	m.insightStore = store
	m.tenantID = tenantID
	eng := m.engine // capture under lock; call SetStore outside to avoid lock-ordering
	// Generalize the boot-race fix to the pool (A.3d): pooled (parked) engines
	// built before the store was wired must pick it up too, else a cluster you
	// switched away from stops persisting insights. In OSS this list is empty
	// at boot (SetInsightStore runs before any switch parks a runtime), so it's
	// a no-op there — but it keeps the pool correct under EE multi-tenant.
	var pooled []*insights.Engine
	for _, rt := range m.runtimes {
		if rt.engine != nil {
			pooled = append(pooled, rt.engine)
		}
	}
	m.mu.Unlock()
	if eng != nil {
		eng.SetStore(store, tenantID)
	}
	for _, e := range pooled {
		e.SetStore(store, tenantID)
	}
}

// SetOnNewInsight registers a callback invoked (asynchronously) for every new
// insight detected in the active cluster. Wire this to a notifications manager
// in main.go. The clusterContext passed to the callback is m.activeContext at
// the time the insight was emitted.
func (m *Manager) SetOnNewInsight(fn func(clusterContext string, insight models.Insight)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onNewInsight = fn
	// If an engine is already running, wire the hook immediately.
	if m.engine != nil {
		m.wireInsightHookLocked()
	}
}

// SetOnResolvedInsight registers a callback invoked when an insight in the
// active cluster transitions to resolved. Same wiring semantics as
// SetOnNewInsight.
func (m *Manager) SetOnResolvedInsight(fn func(clusterContext string, insight models.Insight)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onResolvedInsight = fn
	if m.engine != nil {
		m.wireInsightHookLocked()
	}
}

// bindInsightHooks wires this manager's notification dispatchers onto one engine,
// stamping the given cluster context into every call. Always-on (W2 §10): EVERY
// runtime — active or parked — gets the hook, so an insight on ANY connected
// cluster notifies (parked engines keep evaluating). Assumes m.mu is held (reads
// m.onNewInsight/m.onResolvedInsight).
func (m *Manager) bindInsightHooks(eng *insights.Engine, ctxName string) {
	if eng == nil {
		return
	}
	if m.onNewInsight != nil {
		hook := m.onNewInsight
		eng.SetOnNewInsight(func(insight models.Insight) {
			// Fired after the evaluation released the engine lock, so the
			// hook may read this manager while a switch rebinds hooks under
			// m.mu (finding #108).
			hook(ctxName, insight)
		})
	}
	if m.onResolvedInsight != nil {
		hook := m.onResolvedInsight
		eng.SetOnResolvedInsight(func(insight models.Insight) {
			hook(ctxName, insight)
		})
	}
}

// wireInsightHookLocked (re)attaches the notification hooks to EVERY runtime's
// engine: the active one (stamped with m.activeContext) and all parked pool
// runtimes (each stamped with its own context). Always-on (W2 §10) — parked
// clusters notify too, routed by context/tenant downstream. Assumes m.mu held.
func (m *Manager) wireInsightHookLocked() {
	m.bindInsightHooks(m.engine, m.activeContext)
	for pk, rt := range m.runtimes {
		m.bindInsightHooks(rt.engine, pk.cluster)
	}
}

// SetCacheSyncTimeoutProvider wires a provider for the informer cache-sync
// deadline, read fresh on every cold connect (Settings → General changes apply
// with no restart). Pass nil to fall back to the connector's built-in default.
func (m *Manager) SetCacheSyncTimeoutProvider(fn func() time.Duration) {
	m.mu.Lock()
	m.cacheSyncTimeoutFn = fn
	m.mu.Unlock()
}

// resolveCacheSyncTimeoutLocked returns the configured cache-sync deadline, or
// 0 (connector falls back to its default) when no provider is wired. Caller
// holds m.mu. The provider reads settingsRuntime, which has its own lock — no
// lock-ordering issue.
func (m *Manager) resolveCacheSyncTimeoutLocked() time.Duration {
	if m.cacheSyncTimeoutFn != nil {
		return m.cacheSyncTimeoutFn()
	}
	return 0
}

// SetConnectTimeoutProvider wires a provider for the agent-proxy connect
// deadline, read fresh on every cold connect (Settings → Agents & Ingest changes
// apply with no restart). Pass nil to fall back to the DefaultConnectTimeout baseline.
func (m *Manager) SetConnectTimeoutProvider(fn func() time.Duration) {
	m.mu.Lock()
	m.connectTimeoutFn = fn
	m.mu.Unlock()
}

// resolveConnectTimeoutLocked returns the live connect deadline: the wired
// provider's value when positive, else the DefaultConnectTimeout package var
// (env baseline). Caller holds m.mu (passed into startRuntime as a param, like
// cacheSyncTimeout). The provider reads settingsRuntime, which has its own lock —
// no lock-ordering issue.
func (m *Manager) resolveConnectTimeoutLocked() time.Duration {
	if m.connectTimeoutFn != nil {
		if d := m.connectTimeoutFn(); d > 0 {
			return d
		}
	}
	return DefaultConnectTimeout
}

// SetAgentRegistry attaches the live AgentRegistry to the manager so
// agent-proxy clusters can resolve their access at connect time. nil
// is tolerated (agent channel disabled) — AddAgentProxyCluster then
// returns an error.
func (m *Manager) SetAgentRegistry(r *channel.AgentRegistry) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.agentRegistry = r
}

// AgentRegistry returns the registry the manager was wired with, or
// nil. Used by handlers that surface live-agent state (admin endpoints
// in commit 8) without needing a separate plumbing path.
func (m *Manager) AgentRegistry() *channel.AgentRegistry {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.agentRegistry
}

// DisplayNameForCluster resolves the display name persisted for a cluster
// UID, "" when none.
//
// An agent-proxy cluster keeps its name under agent:<uid>, a key derived from
// the UID, so it deliberately works for clusters NO LONGER in the fleet:
// episode history needs to name the dead (the 2026-08-31 find: 131 expired
// episodes whose clusters can't be selected anywhere, showing as bare UIDs).
//
// A cluster served by another context has no agent:<uid> row. That is the
// in-cluster context of a Helm install, or a kubeconfig context. Its name is
// the one kept under that context, else the context's own name. Before,
// Plans and Kobi named such a cluster by its UID.
func (m *Manager) DisplayNameForCluster(ctx context.Context, clusterID string) string {
	if clusterID == "" {
		return ""
	}
	m.mu.RLock()
	st := m.storage
	m.mu.RUnlock()
	if st == nil {
		return ""
	}
	if name := st.GetDisplayName(ctx, AgentProxyContextName(clusterID)); name != "" {
		return name
	}
	ctxName := directContextOfClusterUID(ctx, st, clusterID)
	if ctxName == "" {
		return ""
	}
	if name := st.GetDisplayName(ctx, ctxName); name != "" {
		return name
	}
	return ctxName
}

// directContextOfClusterUID finds the kubeconfig or in-cluster context whose
// cached kube-system UID is clusterID, "" when none. Agent-proxy contexts are
// skipped: their name lives under agent:<uid>, already read. Sorted, so a
// cluster reached through two contexts always gets the same one.
func directContextOfClusterUID(ctx context.Context, st ClusterStore, clusterID string) string {
	uids, err := st.AllClusterUIDs(ctx)
	if err != nil {
		return ""
	}
	var found []string
	for name, uid := range uids {
		if uid == clusterID && !strings.HasPrefix(name, AgentProxyContextPrefix) {
			found = append(found, name)
		}
	}
	if len(found) == 0 {
		return ""
	}
	sort.Strings(found)
	return found[0]
}

// ClusterDisplayName resolves a context's human-friendly display name (e.g.
// "kind-kb-test3" instead of the raw "agent:<uid>" context). Falls back to
// the contextName itself when none is set or persistence is unavailable.
// orgID is accepted for parity with the multi-org edition, where display
// names are per org; this edition has one.
func (m *Manager) ClusterDisplayName(orgID, contextName string) string {
	m.mu.RLock()
	st := m.storage
	m.mu.RUnlock()
	if st == nil || contextName == "" {
		return contextName
	}
	if name := st.GetDisplayName(m.storeCtx(), contextName); name != "" {
		return name
	}
	return contextName
}

// AddAgentProxyCluster registers a cluster reachable only via the
// kubebolt-agent's outbound channel. The cluster shows up in
// ListClusters alongside kubeconfig-backed contexts under the
// synthetic name returned by AgentProxyContextName(clusterID), so
// the existing SwitchCluster + ListClusters flow keeps working with
// no special-casing in handlers. Idempotent — re-adding the same
// clusterID with a different displayName updates the display name
// only.
func (m *Manager) AddAgentProxyCluster(clusterID, displayName string) (string, error) {
	if clusterID == "" {
		return "", fmt.Errorf("clusterID is required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.agentRegistry == nil {
		return "", fmt.Errorf("agent registry is not configured")
	}
	contextName := AgentProxyContextName(clusterID)
	if m.agentProxyContexts == nil {
		m.agentProxyContexts = make(map[string]string)
	}
	m.agentProxyContexts[contextName] = clusterID
	// Mutually exclusive with metrics-only: an agent that (re)registers WITH kube-proxy
	// — a metrics-only cluster upgraded to reader/operator (the happy path of the
	// "enable the agent-proxy" notice) — must drop its metrics-only flag so ListClusters
	// stops reporting Mode="metrics-only" and connectToContextLocked stops skipping the
	// connector. delete on a nil/absent map is a safe no-op.
	delete(m.metricsOnlyContexts, contextName)
	if m.kubeConfig.Contexts == nil {
		m.kubeConfig.Contexts = map[string]*clientcmdapi.Context{}
	}
	if m.kubeConfig.Clusters == nil {
		m.kubeConfig.Clusters = map[string]*clientcmdapi.Cluster{}
	}
	m.kubeConfig.Clusters[contextName] = &clientcmdapi.Cluster{Server: agentProxyAPIServerURL(clusterID)}
	m.kubeConfig.Contexts[contextName] = &clientcmdapi.Context{Cluster: contextName}
	if displayName != "" && m.storage != nil {
		_ = m.storage.SetDisplayName(m.storeCtx(), contextName, displayName)
	}
	slog.Info("registered agent-proxy cluster",
		slog.String("cluster_id", clusterID),
		slog.String("context", contextName),
		slog.String("display_name", displayName),
	)

	// Auto-retry on register: boot-restore + agent-reconnect race.
	// When the API boots before the agent reconnects, the user's UI may
	// auto-switch to this cluster and Connector.Start() times out on
	// cache sync because no agent is listening yet. Once an agent
	// finally registers (this very call site, via auto_register.go),
	// we have a live channel — re-attempt the connector so the cluster
	// recovers without forcing the user to manually re-switch (which
	// isn't even reachable when this is the only cluster in the
	// dropdown). Skipped at boot-restore time because m.activeContext
	// is empty there. Skipped on subsequent Hellos when the connector
	// is already healthy. The retry runs in a goroutine so we don't
	// hold mu across ~5-20s of cache-sync I/O while every other agent
	// register and ListClusters call piles up behind it.
	// The Hello is the signal that the channel is up again: it may retry a
	// connect the backoff is holding back (spin_backoff.go), on the active
	// context's retry below as on the always-on spin further down.
	delete(m.spinFailures, poolKey{tenant: m.tenantID, cluster: contextName})
	if contextName == m.activeContext && m.connector == nil {
		go m.retryAgentProxyConnect(contextName, clusterID)
	}
	// Nothing selected and an agent just said hello: pick a default soon
	// (selection.go). Boot restore registers with no agent connected and is
	// skipped by the live-agent check.
	if m.activeContext == "" && m.agentRegistry != nil && m.agentRegistry.CountByCluster(clusterID) > 0 {
		m.scheduleDefaultSelectionLocked()
	}
	// Always-on (W2 §10): eager-spin this cluster's runtime into the pool as soon
	// as its agent connects, so it monitors (evaluates + notifies) even if nobody
	// opens it in the UI — and so monitoring resumes after a backend restart
	// without a manual view. The active context is covered by the retry above;
	// here we cover the non-active connected clusters. Skip if already pooled.
	if contextName != m.activeContext {
		pk := poolKey{tenant: m.tenantID, cluster: contextName}
		rt, pooled := m.runtimes[pk]
		// "Already pooled" is only a reason to skip when that runtime WORKS. A
		// pooled runtime that failed to connect is indistinguishable from a
		// healthy one to a bare presence check, and the agent's Hello is exactly
		// the event that makes a retry worth attempting — it is the signal that
		// the channel is now up.
		//
		// Without this, one failed spin is permanent. Observed locally: API up
		// at 20:21:45, agents registered 72s later (the eager spin's own wait is
		// 6s, so the boot attempt was always going to lose that race), the retry
		// on Hello then spun and failed, and both clusters sat "disconnected"
		// with live agents shipping metrics the whole time. The pool metric told
		// the story — runtimes{state="parked"}=2 while ListClusters said zero
		// connected. Only a manual cluster switch revived them.
		if pooled && rt != nil && rt.connErr != nil {
			m.evictPoolEntryLocked(pk, rt, "failed runtime, agent re-registered")
			pooled = false
		}
		if !pooled {
			go m.eagerSpinPooledRuntime(contextName, clusterID)
		}
	}
	return contextName, nil
}

// IsAgentProxyCluster reports whether clusterID is agent-proxy RIGHT NOW: the
// identity context exists (registered agent-proxy by boot restore or a live
// kube-proxy agent — agentProxyContexts is NOT cleared on a metrics-only
// downgrade, see finding #46) AND it is not flagged metrics-only. The
// agent-channel handler consults it before a capability-less agent demotes a
// cluster, to tell a genuine first registration of a metrics-only cluster from a
// demotion of a cluster that is agent-proxy at this instant — the finding #71
// reconnect race. Satisfies agent.ClusterRegistrar.
func (m *Manager) IsAgentProxyCluster(clusterID string) bool {
	if clusterID == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	contextName := AgentProxyContextName(clusterID)
	if _, ok := m.agentProxyContexts[contextName]; !ok {
		return false
	}
	_, metricsOnly := m.metricsOnlyContexts[contextName]
	return !metricsOnly
}

// AddMetricsOnlyCluster registers a cluster whose agent ships metrics but does NOT
// advertise kube-proxy — so it has no live-resource connector. It surfaces the cluster
// in ListClusters (switchable, flagged Mode="metrics-only") via the same synthetic-
// context machinery as AddAgentProxyCluster, but routes into metricsOnlyContexts so
// connectToContextLocked skips the connector entirely (no WaitForCacheSync, no 503).
// The metrics/Capacity dashboards query VictoriaMetrics directly; the resource views
// degrade behind requireConnector's metrics-only signal. No auto-retry connect (there
// is nothing to connect). Idempotent.
func (m *Manager) AddMetricsOnlyCluster(clusterID, displayName string) (string, error) {
	if clusterID == "" {
		return "", fmt.Errorf("clusterID is required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.addMetricsOnlyLocked(clusterID, displayName), nil
}

// AddMetricsOnlyClusterUnlessProxy is the first-registration demotion of a
// capability-less agent's cluster: re-checked and written under ONE lock. It
// does nothing (false) when the cluster became agent-proxy between the caller's
// look and this write — a proxy-capable agent's registration landing in that
// window used to be overwritten, the cluster left monitored-only until a
// DaemonSet agent reconnected (the check-then-act left by finding #71).
func (m *Manager) AddMetricsOnlyClusterUnlessProxy(clusterID, displayName string) (bool, error) {
	if clusterID == "" {
		return false, fmt.Errorf("clusterID is required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	contextName := AgentProxyContextName(clusterID)
	_, proxy := m.agentProxyContexts[contextName]
	_, metricsOnly := m.metricsOnlyContexts[contextName]
	if proxy && !metricsOnly {
		return false, nil
	}
	m.addMetricsOnlyLocked(clusterID, displayName)
	return true, nil
}

// DemoteRegisteredCluster is the grace window's deferred demotion: it demotes
// only while the cluster is still registered. It does nothing (false) when the
// operator deleted the cluster during the window — the timer re-creating it was
// a deleted cluster coming back, monitored-only, with no agent behind it.
func (m *Manager) DemoteRegisteredCluster(clusterID, displayName string) (bool, error) {
	if clusterID == "" {
		return false, fmt.Errorf("clusterID is required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, registered := m.agentProxyContexts[AgentProxyContextName(clusterID)]; !registered {
		return false, nil
	}
	m.addMetricsOnlyLocked(clusterID, displayName)
	return true, nil
}

// addMetricsOnlyLocked is AddMetricsOnlyCluster's body. Assumes m.mu held.
func (m *Manager) addMetricsOnlyLocked(clusterID, displayName string) string {
	contextName := AgentProxyContextName(clusterID)
	if m.metricsOnlyContexts == nil {
		m.metricsOnlyContexts = make(map[string]string)
	}
	m.metricsOnlyContexts[contextName] = clusterID
	// NOTE (finding #46): this used to also `delete(m.agentProxyContexts, contextName)`.
	// It must not. That map is IDENTITY — "which cluster is this context" — and
	// deleting it made ClusterIDForContext return "" for every later request on the
	// cluster, turning a routing failure into an authorization-looking one. The
	// downgrade is expressed by the metrics-only entry alone, which is checked ahead
	// of the proxy path everywhere it matters. (EE additionally keys this map by
	// org, so two organizations watching the same cluster can disagree about its
	// mode; OSS has one tenant and keeps the single key.)
	// Live-downgrade teardown: a metrics-only agent has no proxy, so the stale agent-proxy
	// runtime for this cluster MUST go — otherwise its informers relist-storm on "no agent
	// connected" and the connector keeps issuing kube_request to the now-metrics-only agent,
	// piling up pending calls that trip the stuck-watchdog into force-closing it every
	// ~StuckTimeout (a flap loop on an agent with no proxy at all). Keep the context
	// registered — it stays a switchable metrics-only cluster; only the runtime is torn down.
	if m.activeContext == contextName {
		// stopCurrent() Stops the connector + cancels informers (cancelling the in-flight
		// proxied requests so the agent's Multiplexor drains) and nils the runtime fields,
		// leaving activeContext = contextName — exactly the active state that
		// connectToContextLocked's metrics-only branch produces, so the cluster keeps
		// serving Overview-from-KSM.
		m.stopCurrent()
	}
	m.evictPooledContextLocked(contextName, "downgraded to metrics-only")
	if m.kubeConfig.Contexts == nil {
		m.kubeConfig.Contexts = map[string]*clientcmdapi.Context{}
	}
	if m.kubeConfig.Clusters == nil {
		m.kubeConfig.Clusters = map[string]*clientcmdapi.Cluster{}
	}
	m.kubeConfig.Clusters[contextName] = &clientcmdapi.Cluster{Server: agentProxyAPIServerURL(clusterID)}
	m.kubeConfig.Contexts[contextName] = &clientcmdapi.Context{Cluster: contextName}
	if displayName != "" && m.storage != nil {
		_ = m.storage.SetDisplayName(m.storeCtx(), contextName, displayName)
	}
	slog.Info("registered metrics-only cluster",
		slog.String("cluster_id", clusterID),
		slog.String("context", contextName),
		slog.String("display_name", displayName),
	)
	return contextName
}

// retryAgentProxyConnect re-runs connectToContextLocked for an agent-
// proxy context whose first connect failed (typically with cache-sync
// timeout) before any agent had registered. Called from
// AddAgentProxyCluster's goroutine after a fresh agent registration.
//
// Re-checks state under the lock because by the time the goroutine
// runs, the user could have switched away or another concurrent
// register-triggered retry could have already recovered the connector.
func (m *Manager) retryAgentProxyConnect(contextName, clusterID string) {
	// The agent can land in the registry just AFTER the proxy-cluster hook that
	// spawned us, so the first CountByCluster can briefly read 0 ("no agent
	// connected yet") even though the agent is alive. A single shot then strands
	// the cluster forever — there's no later trigger — which is fatal for an
	// install with ONE cluster (no other cluster to switch to and re-fire a
	// connect). So retry a few times with a short backoff, releasing the lock
	// between tries, until the registration settles. Only the registration race
	// is retried; a real connect error (cache-sync, etc.) returns immediately.
	//
	// CRITICAL (isolation): spin the runtime OUTSIDE the global lock. getOrSpinPooled
	// runs the slow connector.Start()/WaitForCacheSync (~20s) WITHOUT holding m.mu, then
	// we promote the built runtime to active under a BRIEF lock. The old path called
	// connectToContextLocked UNDER m.mu for the whole sync, so a single reconnecting
	// agent — or a metrics→operator upgrade — froze the API for every other cluster until
	// the sync finished.
	const maxAttempts = 12
	for attempt := 0; attempt < maxAttempts; attempt++ {
		m.mu.RLock()
		stillNeeded := contextName == m.activeContext && m.connector == nil
		m.mu.RUnlock()
		if !stillNeeded {
			return // switched away, or another goroutine already recovered it
		}
		if attempt == 0 {
			slog.Info("retrying connector after agent registered",
				slog.String("cluster_id", clusterID),
				slog.String("context", contextName),
			)
		}
		// Slow build, lock-free — never blocks other clusters.
		rt := m.getOrSpinPooled(m.tenantID, contextName)
		if rt == nil || rt.connector == nil {
			// Registration race (agent not visible in the registry yet) or a transient
			// connect error — both worth a short wait + retry; a hard error settles to
			// nil and the loop gives up after maxAttempts.
			time.Sleep(500 * time.Millisecond)
			continue
		}
		// Promote the spun runtime to active under a BRIEF lock — fast, no I/O held.
		// Mirrors SwitchCluster's pooled-promotion path.
		m.mu.Lock()
		if contextName == m.activeContext && m.connector == nil {
			delete(m.runtimes, poolKey{tenant: m.tenantID, cluster: contextName})
			m.connector = rt.connector
			m.collector = rt.collector
			m.engine = rt.engine
			m.cancelFn = rt.cancelFn
			m.activeGate = rt.gate
			if rt.gate != nil {
				rt.gate.Store(true) // promoted → resume broadcasting
			}
			m.activeContext = contextName
			m.connErr = nil
			m.wireInsightHookLocked()
		}
		m.mu.Unlock()
		slog.Info("connector recovered for agent-proxy cluster",
			slog.String("context", contextName),
			slog.Int("attempt", attempt+1),
		)
		// Push the recovery to connected UIs so they invalidate `['clusters']` +
		// `['cluster-overview']` immediately instead of waiting on the 30s refetch.
		if m.wsHub != nil {
			m.wsHub.Broadcast(websocket.ClusterConnected, map[string]string{
				"context":   contextName,
				"clusterId": clusterID,
			})
		}
		return
	}
	slog.Warn("connector retry exhausted — agent never became visible in the registry",
		slog.String("cluster_id", clusterID),
		slog.String("context", contextName),
	)
}

// RemoveAgentProxyCluster removes the agent-proxy registration for
// clusterID. If the manager is currently switched to it, disconnects
// first. No-op if the cluster wasn't registered.
func (m *Manager) RemoveAgentProxyCluster(clusterID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	contextName := AgentProxyContextName(clusterID)

	// Persistent cleanup — runs even when the in-memory context isn't registered,
	// so a disconnected cluster's lingering display name, cached UID and agent
	// records can still be deleted.
	if m.storage != nil {
		m.storage.DeleteDisplayName(m.storeCtx(), contextName)
		_ = m.storage.SetClusterUID(m.storeCtx(), contextName, "") // "" → delete the cached UID row
	}
	// And the agent records: boot restores a cluster for every record it finds,
	// so without this a deleted cluster came back on the next restart.
	if m.agentRegistry != nil {
		if n, err := m.agentRegistry.ForgetCluster(clusterID); err != nil {
			slog.Warn("cluster delete: agent records not removed; the cluster comes back on restart",
				slog.String("cluster_id", clusterID), slog.String("error", err.Error()))
		} else if n > 0 {
			slog.Info("cluster delete: agent records removed",
				slog.String("cluster_id", clusterID), slog.Int("count", n))
		}
	}

	// The cluster is no longer metrics-only either. Without it a metrics-only
	// cluster could not be deleted (the call answered 200 and the cluster stayed
	// listed), and the leftover flag kept a stale header for it reachable through
	// requireClusterAccess.
	delete(m.metricsOnlyContexts, contextName)

	// In-memory teardown — nothing to do if the context isn't registered. A
	// cluster that was only ever metrics-only has no agentProxyContexts entry but
	// does have the kubeconfig context AddMetricsOnlyCluster wrote.
	if _, ok := m.agentProxyContexts[contextName]; !ok && m.kubeConfig.Contexts[contextName] == nil {
		return
	}
	if m.activeContext == contextName {
		m.stopCurrent()
		m.activeContext = ""
	}
	m.evictPooledContextLocked(contextName, "cluster removed")
	delete(m.agentProxyContexts, contextName)
	delete(m.kubeConfig.Contexts, contextName)
	delete(m.kubeConfig.Clusters, contextName)
	slog.Info("removed agent-proxy cluster", slog.String("cluster_id", clusterID))
}

// SetStorage attaches a cluster storage to the manager. This must be called
// after NewManager but before the HTTP router starts serving. After attaching,
// the manager merges any user-uploaded kubeconfigs into its in-memory config.
func (m *Manager) SetStorage(s ClusterStore) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.storage = s
	return m.reloadUploadedContextsLocked()
}

// ClusterIDForContext returns the cluster_id an agent-proxy context maps to,
// or "" when contextName is not a registered agent-proxy context.
func (m *Manager) ClusterIDForContext(contextName string) string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.agentProxyContexts[contextName]
}

// IsMetricsOnlyContext reports whether contextName is a registered metrics-only
// cluster — a valid, connector-less cluster whose Overview is served from VM, not
// an unresolved agent-proxy context. requireClusterAccess uses it so a
// metrics-only cluster that was NEVER agent-proxy (its agent:<uid> context lives
// in metricsOnlyContexts, not agentProxyContexts, so ClusterIDForContext returns
// "") is not mistaken for "no agent connected yet" (finding #73).
func (m *Manager) IsMetricsOnlyContext(contextName string) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, ok := m.metricsOnlyContexts[contextName]
	return ok
}

// Storage returns the attached storage, or nil if none was set.
// CanonicalClusterID maps a UI-supplied context name to the kube-system UID that
// keys per-cluster state. This reconciles the two identities of a cluster: an
// agent-proxy context encodes the UID in its name (agent:<uid>), while a direct
// context (in-cluster / kubeconfig) carries a plain name whose UID lives in the
// persisted UID map. Falls back to the context name unchanged when no UID is
// known.
func (m *Manager) CanonicalClusterID(ctx context.Context, contextName string) string {
	if contextName == "" {
		return ""
	}
	// Agent-proxy context: the name is agent:<uid> — strip the prefix.
	if uid := RawClusterID(contextName); uid != contextName {
		return uid
	}
	// Direct context: the kube-system UID was persisted when its runtime resolved
	// (SetClusterUID).
	if m.storage != nil {
		if uid := m.storage.GetClusterUID(ctx, contextName); uid != "" {
			return uid
		}
	}
	return contextName
}

func (m *Manager) Storage() ClusterStore {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.storage
}

// storeCtx returns the context the manager threads into ClusterStore calls.
// Boot-time and manager-internal store access has no request org, so it carries
// the manager's default-org tenant (m.tenantID — the default tenant UUID in EE,
// "default"/empty in OSS) via auth.WithTenantID. The EE Postgres store reads
// this off the ctx and runs each query inside eedb.WithOrg so single-org cluster
// loading keeps working under RLS. The Bolt store ignores the ctx entirely.
// Falls back to context.Background() when m.tenantID is empty.
func (m *Manager) storeCtx() context.Context {
	if m.tenantID == "" {
		return context.Background()
	}
	return auth.WithTenantID(context.Background(), m.tenantID)
}

// orgStoreCtx returns a store context pinned to a SPECIFIC org — used when the
// org isn't the manager's default tenant (e.g. an agent-proxy cluster whose
// agent belongs to another org). Empty orgID (OSS single-tenant) falls back to
// the default store context.
// RegisteredClusterIdentifiers returns every identifier under which the org's
// REGISTERED clusters may hold stored data — cluster UIDs, their context
// names, every stored kubeconfig context (an uploaded context that never
// resolved a UID keys its findings by name), the live kubeconfig contexts,
// and the in-cluster identity. The retention pass subtracts this set from
// what the findings store holds to sweep ORPHANS (clusters removed from the
// tenant), so the contract is asymmetric on purpose: over-keeping is safe,
// over-deleting is not. ok=false when the durable registry is unavailable or
// unreadable — the caller must SKIP its cleanup, never guess.
func (m *Manager) RegisteredClusterIdentifiers(orgID string) (map[string]struct{}, bool) {
	m.mu.RLock()
	st := m.storage
	keep := make(map[string]struct{}, len(m.kubeConfig.Contexts)+8)
	for name := range m.kubeConfig.Contexts {
		keep[name] = struct{}{}
	}
	m.mu.RUnlock()
	if st == nil {
		return nil, false
	}
	octx := m.orgStoreCtx(orgID)
	uids, err := st.AllClusterUIDs(octx)
	if err != nil {
		return nil, false
	}
	for ctxName, uid := range uids {
		keep[ctxName] = struct{}{}
		if uid != "" {
			keep[uid] = struct{}{}
		}
	}
	cfgs, err := st.ListKubeconfigs(octx)
	if err != nil {
		return nil, false
	}
	for _, c := range cfgs {
		keep[c.Context] = struct{}{}
	}
	// The self-monitored cluster (the finding #30/#32 family): its registry
	// row can lag behind reality, and its data must never be orphan-swept.
	keep["in-cluster"] = struct{}{}
	return keep, true
}

func (m *Manager) orgStoreCtx(orgID string) context.Context {
	if orgID == "" {
		return m.storeCtx()
	}
	return auth.WithTenantID(context.Background(), orgID)
}

// reloadUploadedContextsLocked merges kubeconfigs from BoltDB into the in-memory
// config. Called on startup and after CRUD operations. Assumes m.mu is held.
func (m *Manager) reloadUploadedContextsLocked() error {
	if m.storage == nil {
		return nil
	}
	configs, err := m.storage.ListKubeconfigs(m.storeCtx())
	if err != nil {
		return fmt.Errorf("listing stored kubeconfigs: %w", err)
	}

	for _, stored := range configs {
		uploaded, err := clientcmd.Load(stored.Kubeconfig)
		if err != nil {
			slog.Warn("stored kubeconfig is invalid",
				slog.String("context", stored.Context),
				slog.String("error", err.Error()))
			continue
		}
		m.mergeKubeconfigLocked(uploaded)
	}
	return nil
}

// mergeKubeconfigLocked merges the contexts, clusters, and authInfos from src
// into m.kubeConfig. Existing entries with the same name are overwritten.
// Assumes m.mu is held.
func (m *Manager) mergeKubeconfigLocked(src *clientcmdapi.Config) {
	if m.kubeConfig.Contexts == nil {
		m.kubeConfig.Contexts = make(map[string]*clientcmdapi.Context)
	}
	if m.kubeConfig.Clusters == nil {
		m.kubeConfig.Clusters = make(map[string]*clientcmdapi.Cluster)
	}
	if m.kubeConfig.AuthInfos == nil {
		m.kubeConfig.AuthInfos = make(map[string]*clientcmdapi.AuthInfo)
	}
	for name, ctx := range src.Contexts {
		m.kubeConfig.Contexts[name] = ctx
	}
	for name, cl := range src.Clusters {
		m.kubeConfig.Clusters[name] = cl
	}
	for name, auth := range src.AuthInfos {
		m.kubeConfig.AuthInfos[name] = auth
	}
}

// ClusterInfo represents a cluster available in the kubeconfig.
type ClusterInfo struct {
	Name        string `json:"name"`
	Context     string `json:"context"`
	Server      string `json:"server"`
	Active      bool   `json:"active"`
	Status      string `json:"status"`                // "connected", "disconnected", "error"
	Error       string `json:"error,omitempty"`       // connection error message
	DisplayName string `json:"displayName,omitempty"` // optional user-defined friendly name
	Source      string `json:"source"`                // "file" (kubeconfig on disk), "uploaded" (added via UI), "in-cluster"

	// ClusterID is the kube-system namespace UID — the same value the
	// agent stamps on every sample's `cluster_id` label. Currently
	// known only for agent-proxy contexts (the Hello message carries
	// it on registration). Empty for direct-kubeconfig contexts that
	// we haven't probed at boot.
	//
	// Surfaced here so the admin UI can scope ingest tokens to a
	// specific cluster at issue-time (5a.1.a — Prometheus integration
	// per-cluster filtering).
	ClusterID string `json:"clusterId,omitempty"`

	// AgentConnected is the LIVENESS of an agent-proxy cluster: true when at least
	// one agent for this cluster_id is connected right now (or, for metrics-only,
	// VM is still fresh), independent of whether it's the active cluster. Lets the
	// UI render a Live/Offline badge so a durable-but-disconnected cluster is
	// visibly distinct from a live one. Always false for non-agent-proxy contexts.
	AgentConnected bool `json:"agentConnected"`

	// ConnectedSince is when the agent-proxy cluster's current agent registered.
	// Set only while AgentConnected.
	ConnectedSince *time.Time `json:"connectedSince,omitempty"`

	// LastSeen is the last agent contact of an agent-proxy cluster that is NOT
	// connected: the moment its last agent left, when this process saw it, or
	// else the last registration (the durable record), which is the earliest the
	// contact can have ended. Nil while connected (see ConnectedSince), and when
	// unknown (non-agent-proxy, or no durable record).
	//
	// It used to be set while connected too, to the registration time: a cluster
	// reporting right now read "last seen two days ago".
	LastSeen *time.Time `json:"lastSeen,omitempty"`

	// Mode distinguishes a metrics-only cluster ("metrics-only" — the agent ships
	// metrics but advertises no kube-proxy, so there is no live-resource connector),
	// a connected agent-proxy cluster's RBAC tier ("reader" / "operator"), or a normal
	// connector-backed cluster (""). The UI shows the metrics dashboards and degrades
	// the resource views when Mode == "metrics-only", and badges the connection type.
	Mode string `json:"mode,omitempty"`

	// CloudProvider / Region / KubernetesVersion identify WHERE the cluster runs
	// and on what — lo que la vista de flota pinta como icono del proveedor y
	// versión, para cada cluster y no sólo para el activo.
	//
	// Salen de la caché de perfiles (profile.go), no de una conexión: la flota se
	// pinta a propósito sin conectar a ningún cluster. Vacíos mientras el perfil
	// de ese cluster no se haya resuelto nunca en este proceso — el UI debe
	// pintarlos como «no lo sabemos», jamás como un valor por defecto.
	CloudProvider     string `json:"cloudProvider,omitempty"`
	Region            string `json:"region,omitempty"`
	KubernetesVersion string `json:"kubernetesVersion,omitempty"`

	// AgentUpdate says whether the cluster's live agents run the newest
	// release and, when one is behind a fix, why it should be upgraded
	// (agentversion). Absent without a live agent, or when none declared a
	// release version. KubeBolt never upgrades an agent: the UI gives the
	// reason and the Helm command.
	AgentUpdate *agentversion.Status `json:"agentUpdate,omitempty"`
}

// Pool bounds (A.3d). A parked runtime keeps live informers, so the pool is
// capped and idle-evicted. Defaults suit OSS (a handful of clusters in the
// switcher); EE tunes them per-org. Switching back to an evicted cluster pays
// the cold connect again — acceptable, since eviction only hits clusters left
// untouched for poolIdleTimeout.
const (
	defaultPoolIdleTimeout = 30 * time.Minute
	defaultPoolMaxRuntimes = 8
)

// NewManager creates a new cluster manager.
func NewManager(kubeconfigPath string, wsHub *websocket.Hub, metricInterval, insightInterval time.Duration) (*Manager, error) {
	// Try loading kubeconfig file first; fall back to in-cluster config
	kubeConfig, err := clientcmd.LoadFromFile(kubeconfigPath)
	if err != nil {
		// Check if running inside Kubernetes (ServiceAccount token available)
		if _, inClusterErr := rest.InClusterConfig(); inClusterErr == nil {
			slog.Info("no kubeconfig file found, using in-cluster configuration")
			m := &Manager{
				inCluster: true,
				kubeConfig: &clientcmdapi.Config{
					Contexts: map[string]*clientcmdapi.Context{
						"in-cluster": {Cluster: "in-cluster"},
					},
					Clusters: map[string]*clientcmdapi.Cluster{
						"in-cluster": {Server: "https://kubernetes.default.svc"},
					},
					CurrentContext: "in-cluster",
				},
				activeContext:    "in-cluster",
				wsHub:            wsHub,
				metricInterval:   metricInterval,
				profiles:         newProfileCache(),
				insightInterval:  insightInterval,
				poolIdleTimeout:  defaultPoolIdleTimeout,
				poolMaxRuntimes:  defaultPoolMaxRuntimes,
				reaperStop:       make(chan struct{}),
				metricsFreshness: newMetricsFreshnessCache(),
			}
			m.startPoolReaper()

			go func() {
				m.mu.Lock()
				defer m.mu.Unlock()
				if err := m.connectToContextLocked("in-cluster"); err != nil {
					slog.Warn("in-cluster connection failed, staying disconnected",
						slog.String("error", err.Error()))
					m.connErr = err
				}
			}()

			return m, nil
		}
		return nil, fmt.Errorf("loading kubeconfig: %w", err)
	}

	m := &Manager{
		kubeconfigPath:   kubeconfigPath,
		kubeConfig:       kubeConfig,
		activeContext:    kubeConfig.CurrentContext,
		wsHub:            wsHub,
		metricInterval:   metricInterval,
		profiles:         newProfileCache(),
		insightInterval:  insightInterval,
		poolIdleTimeout:  defaultPoolIdleTimeout,
		poolMaxRuntimes:  defaultPoolMaxRuntimes,
		reaperStop:       make(chan struct{}),
		metricsFreshness: newMetricsFreshnessCache(),
	}
	m.startPoolReaper()

	// Connect asynchronously so the HTTP server can bind immediately.
	// The manager starts in disconnected state; the UI will see 503s until ready.
	go func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if err := m.connectToContextLocked(kubeConfig.CurrentContext); err != nil {
			slog.Warn("initial cluster connection failed, staying disconnected",
				slog.String("context", kubeConfig.CurrentContext),
				slog.String("error", err.Error()))
			m.connErr = err
		}
	}()

	return m, nil
}

// ListClusters returns all available clusters from the kubeconfig.
// resolveConnectorLocked returns the live Connector backing a cluster context,
// mirroring the status="connected" determination in ListClusters: the global connector
// when this is the active context, else the pooled runtime's connector. Returns nil when
// no connector is up. Caller holds m.mu.
func (m *Manager) resolveConnectorLocked(ctxName string, isActive bool) *Connector {
	if isActive && ctxName == m.activeContext && m.connector != nil {
		return m.connector
	}
	if rt, ok := m.runtimes[poolKey{tenant: m.tenantID, cluster: ctxName}]; ok {
		return rt.connector
	}
	return nil
}

// MetricsOnlyClusterID returns the cluster_id when the request's resolved (active)
// cluster is a metrics-only cluster (the agent ships metrics but advertises no
// kube-proxy, so there is no connector), else "". Single-tenant: resolves to the active
// context. Lets requireConnector degrade (not 503) and the metrics query path scope to
// VM by UID without a connector. The ctx param is kept for signature parity with the
// EE multi-tenant variant; OSS resolves the single active context.
func (m *Manager) MetricsOnlyClusterID(ctx context.Context) string {
	key := RuntimeKeyFromContext(ctx)
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.metricsOnlyContexts[m.contextForKeyLocked(key)]
}

// ListClusters lists every cluster context. ctx is unused in this build and
// kept for signature parity with the Enterprise one, which resolves each
// row's runtime per organization.
func (m *Manager) ListClusters(_ context.Context) []ClusterInfo {
	m.mu.RLock()
	defer m.mu.RUnlock()

	// Pre-compute uploaded context names, display names, and
	// cached cluster UIDs (single DB read each — bulk lookup beats
	// per-context queries in the loop below).
	uploadedContexts := make(map[string]bool)
	displayNames := make(map[string]string)
	cachedUIDs := make(map[string]string)
	if m.storage != nil {
		sctx := m.storeCtx()
		if configs, err := m.storage.ListKubeconfigs(sctx); err == nil {
			for _, c := range configs {
				uploadedContexts[c.Context] = true
			}
		}
		if names, err := m.storage.AllDisplayNames(sctx); err == nil {
			displayNames = names
		}
		if uids, err := m.storage.AllClusterUIDs(sctx); err == nil {
			cachedUIDs = uids
		}
	}
	// Durable last-seen per cluster_id (single bulk read) — powers the "last seen …"
	// tooltip on an offline agent-proxy cluster's liveness badge.
	var lastSeenByCluster map[string]time.Time
	if m.agentRegistry != nil {
		lastSeenByCluster = m.agentRegistry.LastSeenByCluster()
	}
	// El perfil conocido del cluster. Cero cuando nunca se resolvió: el UI lo
	// pinta como ausencia en vez de inventar un proveedor.
	profileOf := func(clusterID string) ClusterProfile {
		return m.ProfileFor(clusterID)
	}

	var clusters []ClusterInfo
	for ctxName, ctx := range m.kubeConfig.Contexts {
		server := ""
		if cl, ok := m.kubeConfig.Clusters[ctx.Cluster]; ok {
			server = cl.Server
		}
		isActive := ctxName == m.activeContext
		metricsOnlyCID := m.metricsOnlyContexts[ctxName]
		status := "disconnected"
		connErrMsg := ""
		if metricsOnlyCID != "" {
			// Metrics-only cluster: no connector, so liveness IS "are metrics
			// arriving?" — NOT a live gRPC AgentChannel session. vmagent ships over
			// HTTP remote_write independently of the channel, so a flapping/absent
			// channel must NOT show OFFLINE while VM is still ingesting. Prefer the
			// live-channel signal (instant, no VM round-trip); fall back to VM
			// freshness so durable ingest reads as connected on its own.
			channelLive := m.agentRegistry != nil && m.agentRegistry.CountByCluster(metricsOnlyCID) > 0
			if channelLive || m.metricsFresh(m.tenantID, metricsOnlyCID) {
				status = "connected"
			}
		} else if isActive {
			// The globally-active slot: its health is the active connector's.
			if m.connector != nil {
				status = "connected"
			} else if m.connErr != nil {
				status = "error"
				// Name the cluster the way the operator does, never the internal
				// context ("agent:<uid>") the raw error embeds (in-vivo
				// 2026-09-16: the offline card showed
				// `could not connect to cluster "agent:b07…" — …`, a UUID nobody
				// recognizes). The diagnosis is kept; only the identifier changes.
				label := displayNames[ctxName]
				if label == "" {
					label = "this cluster"
				}
				connErrMsg = label + " is not reachable — the agent is not connected yet, or the initial cache sync did not complete"
			}
		} else if rt, ok := m.runtimes[poolKey{tenant: m.tenantID, cluster: ctxName}]; ok && rt.connector != nil {
			// A PARKED runtime with a live connector is connected, and saying so
			// is the whole point of always-on: its informers run, its insights
			// tick and the findings sweep visits it with nobody viewing it. This
			// check used to sit inside `isActive`, so every cluster the user was
			// not currently looking at reported "disconnected" — an operator with
			// ten monitored clusters saw nine offline, and the one cure that
			// appeared to work was selecting each in turn, which only flipped
			// isActive.
			status = "connected"
		}
		source := "file"
		switch {
		case m.agentProxyContexts[ctxName] != "":
			source = "agent-proxy"
		case metricsOnlyCID != "":
			source = "agent-proxy" // still an agent connection, just metrics-only (see Mode)
		case m.inCluster && ctxName == "in-cluster":
			source = "in-cluster"
		case uploadedContexts[ctxName]:
			source = "uploaded"
		}
		// Resolve ClusterID with a three-source preference:
		//   1. agent-proxy context — UID from the Hello message,
		//      available before any connection happens.
		//   2. live Connector for the active context — fresh from
		//      the kube-system namespace lookup we just did.
		//   3. cached UID from a past connection (5a.1.e) — lets
		//      direct-kubeconfig contexts the operator visited
		//      previously keep their UID visible without re-connecting.
		// Empty otherwise; the admin UI treats empty as "unknown,
		// pick Any cluster".
		clusterID := m.agentProxyContexts[ctxName]
		if clusterID == "" {
			clusterID = metricsOnlyCID
		}
		if clusterID == "" && isActive && m.connector != nil {
			clusterID = m.connector.ClusterUID()
		}
		if clusterID == "" {
			clusterID = cachedUIDs[ctxName]
		}
		mode := ""
		switch {
		case metricsOnlyCID != "":
			mode = "metrics-only"
		case source == "agent-proxy" && status == "connected":
			// Reader vs operator: probe the live connector's write-RBAC marker. Only
			// agent-proxy clusters with a connector up can be told apart; metrics-only
			// (handled above) and disconnected stay unlabeled.
			if conn := m.resolveConnectorLocked(ctxName, isActive); conn != nil {
				if conn.CanWrite() {
					mode = "operator"
				} else {
					mode = "reader"
				}
			}
		}
		// Liveness for the UI badge: a live gRPC channel (or, for metrics-only,
		// fresh VM ingest) means the agent-proxy cluster is reporting right now.
		agentConnected := false
		var lastSeen, connectedSince *time.Time
		if source == "agent-proxy" {
			agentConnected = clusterID != "" && m.agentRegistry != nil && m.agentRegistry.CountByCluster(clusterID) > 0
			if !agentConnected && metricsOnlyCID != "" {
				agentConnected = m.metricsFresh(m.tenantID, metricsOnlyCID)
			}
			// The durable record is stamped when an agent REGISTERS, so for a
			// cluster that went dark it is when that agent connected, maybe
			// days earlier. The moment its last agent left, when this process
			// saw it, is the last contact.
			if !agentConnected && clusterID != "" && m.agentRegistry != nil {
				if since, lost := m.agentRegistry.LostSince(clusterID); lost && !since.IsZero() {
					lastSeen = &since
				}
			}
			if ls, ok := lastSeenByCluster[clusterID]; lastSeen == nil && ok && !ls.IsZero() {
				lsCopy := ls
				lastSeen = &lsCopy
			}
			// Connected: the record's time is when the agent registered, which
			// says how long it has been connected, not when it was last seen.
			if agentConnected {
				connectedSince, lastSeen = lastSeen, nil
			}
		}
		clusters = append(clusters, ClusterInfo{
			Name:           ctx.Cluster,
			Context:        ctxName,
			Server:         server,
			Active:         isActive,
			Status:         status,
			Error:          connErrMsg,
			DisplayName:    displayNames[ctxName],
			Source:         source,
			ClusterID:      clusterID,
			AgentConnected: agentConnected,
			AgentUpdate:    m.agentUpdateOf(clusterID, ctxName, isActive),
			ConnectedSince: connectedSince,
			LastSeen:       lastSeen,
			Mode:           mode,

			CloudProvider:     profileOf(clusterID).Provider,
			Region:            profileOf(clusterID).Region,
			KubernetesVersion: profileOf(clusterID).Version,
		})
	}
	sort.Slice(clusters, func(i, j int) bool {
		return clusters[i].Context < clusters[j].Context
	})
	return clusters
}

// agentUpdateOf judges the cluster's live agents' versions against the newest
// release; nil without a live agent that declared one. The command names the
// cluster's own release and namespace when its live cache here can tell them
// (agent_install.go); otherwise the defaults. m.mu held (read).
func (m *Manager) agentUpdateOf(clusterID, ctxName string, isActive bool) *agentversion.Status {
	if clusterID == "" || m.agentRegistry == nil {
		return nil
	}
	st := agentversion.Evaluate(m.agentRegistry.AgentVersions(clusterID))
	if st != nil && st.Level != agentversion.LevelCurrent {
		st.ForInstall(m.agentInstallLocked(ctxName, isActive))
	}
	return st
}

// SwitchCluster switches the active cluster to the given context name.
func (m *Manager) SwitchCluster(contextName string) error {
	return m.switchCluster(contextName, false)
}

// switchCluster is SwitchCluster; onlyIfUnselected makes it a no-op
// (errAlreadySelected) when a cluster is already selected, checked under the
// same lock as the switch — the default pick must never override a cluster
// someone chose meanwhile.
func (m *Manager) switchCluster(contextName string, onlyIfUnselected bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if onlyIfUnselected && m.activeContext != "" {
		return errAlreadySelected
	}

	// Allow retry if currently disconnected from this context
	if contextName == m.activeContext && m.connector != nil {
		return nil
	}

	// Verify context exists
	if _, ok := m.kubeConfig.Contexts[contextName]; !ok {
		return fmt.Errorf("context %q not found in kubeconfig", contextName)
	}

	// Park the CURRENT active runtime in the pool instead of tearing it down,
	// so switching BACK to it later is instant (no reconnect). Its informers,
	// collector, and insight ticker stay live in the background.
	m.parkActiveLocked()
	m.rememberSelectionLocked(contextName)

	// Metrics-only cluster: there is no connector to spin. Mirror
	// connectToContextLocked's metrics-only branch — mark it active with a nil
	// runtime and return success. Without this the switch falls through to the
	// connector-spin path below, where getOrSpinPooled returns no connector (a
	// metrics-only cluster has none) and the switch reports "connecting failed"
	// even though the active context was already set. The API then answered 503
	// on a switch that actually took effect, so the UI did not navigate to the
	// Overview when switching from a global page (finding #73).
	if _, ok := m.metricsOnlyContexts[contextName]; ok {
		m.connector = nil
		m.collector = nil
		m.engine = nil
		m.cancelFn = nil
		m.activeGate = nil
		m.activeContext = contextName
		m.connErr = nil
		slog.Info("switched cluster context (metrics-only, no connector)", slog.String("context", contextName))
		return nil
	}

	// If the target is already pooled (previously connected, informers still
	// live), promote it — an INSTANT switch with no WaitForCacheSync. This is
	// the whole point: re-selecting a cluster you've already connected to
	// should be immediate, not a 20s reconnect every time.
	pk := poolKey{tenant: m.tenantID, cluster: contextName}
	if rt, ok := m.runtimes[pk]; ok && rt.connector != nil {
		delete(m.runtimes, pk)
		m.connector = rt.connector
		m.collector = rt.collector
		m.engine = rt.engine
		m.cancelFn = rt.cancelFn
		m.activeGate = rt.gate
		if rt.gate != nil {
			rt.gate.Store(true) // promoted → resume broadcasting
		}
		m.activeContext = contextName
		m.connErr = nil
		m.wireInsightHookLocked()
		slog.Info("switched cluster context (pooled, instant)", slog.String("context", contextName))
		return nil
	}

	// First connect to this cluster — the only slow path (~20s WaitForCacheSync).
	// CRITICAL (isolation): do NOT hold m.mu across the sync. Claim the active context,
	// RELEASE the lock, spin the runtime via getOrSpinPooled (which runs connector.Start()
	// lock-free), then re-acquire briefly to promote it. Holding m.mu across the ~20s
	// connect froze every OTHER cluster during a switch. The defer'd Unlock balances the
	// Lock re-acquired below.
	m.activeContext = contextName
	// An explicit switch is a person asking for this cluster now: it is not
	// held back by the backoff of an earlier failed connect.
	delete(m.spinFailures, poolKey{tenant: m.tenantID, cluster: contextName})
	m.mu.Unlock()

	rt := m.getOrSpinPooled(m.tenantID, contextName)

	m.mu.Lock()
	if rt == nil || rt.connector == nil {
		if m.activeContext == contextName {
			m.connErr = fmt.Errorf("could not connect to cluster %q — agent not connected yet, or cache sync failed", contextName)
		}
		slog.Warn("failed to connect to context, staying disconnected",
			slog.String("context", contextName))
		return fmt.Errorf("connecting to context %q failed", contextName)
	}
	// Promote the spun runtime to active only if this switch still owns the active
	// context and nothing connected it first.
	if m.activeContext == contextName && m.connector == nil {
		delete(m.runtimes, pk)
		m.connector = rt.connector
		m.collector = rt.collector
		m.engine = rt.engine
		m.cancelFn = rt.cancelFn
		m.activeGate = rt.gate
		if rt.gate != nil {
			rt.gate.Store(true) // promoted → resume broadcasting
		}
		m.connErr = nil
		m.wireInsightHookLocked()
	}
	slog.Info("switched cluster context (fresh connect)", slog.String("context", contextName))
	return nil
}

// parkActiveLocked moves the current active runtime (if any) into the pool,
// keyed by its context, so a later SwitchCluster back to it reuses the live,
// already-synced runtime instead of reconnecting. The runtime keeps running.
// Caller holds m.mu. Pool growth is bounded by the cap (enforced here) and the
// idle reaper (A.3d).
func (m *Manager) parkActiveLocked() {
	if m.connector == nil || m.activeContext == "" {
		return
	}
	if m.runtimes == nil {
		m.runtimes = map[poolKey]*clusterRuntime{}
	}
	m.runtimes[poolKey{tenant: m.tenantID, cluster: m.activeContext}] = &clusterRuntime{
		connector: m.connector,
		collector: m.collector,
		engine:    m.engine,
		cancelFn:  m.cancelFn,
		gate:      m.activeGate,
		lastUsed:  time.Now(),
	}
	// Parked → stop broadcasting (informers + eval keep running for instant
	// switch-back, but no WS noise for a cluster nobody is viewing).
	if m.activeGate != nil {
		m.activeGate.Store(false)
	}
	m.connector = nil
	m.collector = nil
	m.engine = nil
	m.cancelFn = nil
	m.activeGate = nil
	m.connErr = nil
	// Bound the pool: evict the LRU parked runtime(s) if we just went over cap.
	// The one we parked above has the freshest lastUsed, so it's never the
	// victim of its own park.
	m.enforcePoolCapLocked()
}

// evictPoolEntryLocked tears down one pooled runtime and removes it from the
// pool. Caller holds m.mu. Skips the goroutine teardown for placeholders still
// building (connector nil) but still deletes the map entry so a removed cluster
// doesn't linger. Never call this for the active runtime — it isn't pooled.
func (m *Manager) evictPoolEntryLocked(pk poolKey, rt *clusterRuntime, reason string) {
	if rt.cancelFn != nil {
		rt.cancelFn()
	}
	if rt.connector != nil {
		rt.connector.Stop()
	}
	delete(m.runtimes, pk)
	slog.Info("evicted pooled cluster runtime",
		slog.String("cluster", pk.cluster),
		slog.String("reason", reason))
}

// enforcePoolCapLocked evicts the least-recently-used pooled runtime(s) until
// the pool is within poolMaxRuntimes. Caller holds m.mu. Placeholders that are
// still building (connector nil) are not eligible victims — they have no
// informers to reclaim yet and a concurrent caller is blocked on their ready
// channel.
func (m *Manager) enforcePoolCapLocked() {
	if m.poolMaxRuntimes <= 0 {
		return
	}
	for {
		// Count only fully-built runtimes against the cap, and track the LRU
		// among them. Placeholders still building (connector nil) are exempt:
		// they hold no informers yet and a caller is blocked on their ready.
		built := 0
		var victimKey poolKey
		var victim *clusterRuntime
		for pk, rt := range m.runtimes {
			if rt.connector == nil {
				continue
			}
			built++
			// Always-on (W2 §10): pinned runtimes (a connected agent-proxy, the
			// platform's own cluster) are never the LRU victim. Bounded by the
			// per-org cluster cap, not the pool cap; if every built runtime is
			// pinned, no victim is chosen.
			if m.runtimeIsPinnedLocked(pk) {
				continue
			}
			if victim == nil || rt.lastUsed.Before(victim.lastUsed) {
				victimKey, victim = pk, rt
			}
		}
		if built <= m.poolMaxRuntimes || victim == nil {
			return
		}
		m.evictPoolEntryLocked(victimKey, victim, "pool cap")
	}
}

// evictPooledContextLocked evicts the pooled runtime for contextName, if one
// exists, so removing a cluster doesn't leak its parked informers. Caller holds
// m.mu. No-op when the context isn't pooled.
func (m *Manager) evictPooledContextLocked(contextName, reason string) {
	if m.runtimes == nil {
		return
	}
	pk := poolKey{tenant: m.tenantID, cluster: contextName}
	if rt, ok := m.runtimes[pk]; ok {
		m.evictPoolEntryLocked(pk, rt, reason)
	}
}

// runtimeIsConnectedProxyLocked reports whether the pooled runtime at key pk is an
// agent-proxy cluster whose agent is currently registered. Always-on (W2 §10):
// such runtimes are PINNED — kept resident (no idle reap, no LRU evict) so they
// keep evaluating + notifying. They become reapable again the moment the agent
// disconnects (CountByCluster drops to 0), so a dead proxy runtime never leaks.
// Assumes m.mu held.
func (m *Manager) runtimeIsConnectedProxyLocked(pk poolKey) bool {
	if m.agentRegistry == nil {
		return false
	}
	cid, ok := m.agentProxyContexts[pk.cluster]
	if !ok {
		return false // local-kubeconfig context — normal idle/LRU eviction applies
	}
	return m.agentRegistry.CountByCluster(cid) > 0
}

// runtimeIsPlatformClusterLocked reports whether the pooled runtime at key pk is
// the cluster KubeBolt itself runs in — the in-cluster context. It reaches the
// platform through no agent (an agent on this cluster is never registered as
// agent-proxy, agent.IsSelfCluster), so runtimeIsConnectedProxyLocked never
// covers it, yet it is reachable for as long as the API runs. Assumes m.mu held.
//
// Unpinned, it was the one cluster that stopped being monitored when nobody
// looked at it: a switch to another cluster parks it, the reaper evicted it 30
// minutes later, its engine stopped, and the watchdog expired its insights 15
// minutes after that — Fleet showed the platform's own cluster as NO DATA until
// someone opened it again.
func (m *Manager) runtimeIsPlatformClusterLocked(pk poolKey) bool {
	return m.inCluster && pk.cluster == "in-cluster"
}

// runtimeIsPinnedLocked reports whether the pooled runtime at key pk stays
// resident: no idle reap, no LRU evict, so it keeps evaluating and notifying
// while nobody views it (always-on, W2 §10). Assumes m.mu held.
func (m *Manager) runtimeIsPinnedLocked(pk poolKey) bool {
	return m.runtimeIsConnectedProxyLocked(pk) || m.runtimeIsPlatformClusterLocked(pk)
}

// eagerSpinPooledRuntime spins (and keeps) the pooled runtime for a freshly-
// connected agent-proxy cluster, so always-on monitoring starts at connect time
// rather than at first UI view (W2 §10). It waits out the register/visibility
// race cheaply (the agent can land in the registry just after this hook fires —
// same race as retryAgentProxyConnect), then spins ONCE: a real connect error
// shouldn't be retried for ~20s × 12. No lock held across the spin. Idempotent —
// getOrSpinPooled returns the existing runtime if a concurrent view already spun
// it. The reaper keeps the runtime resident while the agent stays connected.
func (m *Manager) eagerSpinPooledRuntime(contextName, clusterID string) {
	const maxWait = 12
	for attempt := 0; attempt < maxWait; attempt++ {
		m.mu.RLock()
		cid := m.agentProxyContexts[contextName]
		visible := m.agentRegistry != nil && cid != "" && m.agentRegistry.CountByCluster(cid) > 0
		m.mu.RUnlock()
		if visible {
			break
		}
		if attempt == maxWait-1 {
			return // agent never became visible — a later view or re-Hello will spin it
		}
		time.Sleep(500 * time.Millisecond)
	}
	if rt := m.getOrSpinPooled(m.tenantID, contextName); rt != nil && rt.connErr == nil {
		slog.Info("eager-spun agent-proxy runtime for always-on",
			slog.String("context", contextName),
			slog.String("cluster_id", clusterID),
		)
	}
}

// reapIdlePooledRuntimes evicts pooled runtimes left untouched longer than
// poolIdleTimeout. Runs on the reaper goroutine; takes m.mu itself.
func (m *Manager) reapIdlePooledRuntimes() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.poolIdleTimeout <= 0 || len(m.runtimes) == 0 {
		return
	}
	cutoff := time.Now().Add(-m.poolIdleTimeout)
	for pk, rt := range m.runtimes {
		if rt.connector == nil {
			continue // still building
		}
		// Always-on (W2 §10): a pinned runtime is kept resident so it keeps
		// evaluating + notifying even when nobody's viewing it. A connected
		// agent-proxy is reapable again the instant its agent disconnects; the
		// platform's own cluster never is.
		if m.runtimeIsPinnedLocked(pk) {
			continue
		}
		if rt.lastUsed.Before(cutoff) {
			m.evictPoolEntryLocked(pk, rt, "idle timeout")
		}
	}
}

// startPoolReaper launches the background goroutine that idle-evicts pooled
// runtimes. No-op when idle eviction is disabled (poolIdleTimeout <= 0) or the
// stop channel was never created (directly-constructed Managers in tests). The
// ticker fires at a quarter of the idle window, floored at 1m.
func (m *Manager) startPoolReaper() {
	if m.poolIdleTimeout <= 0 || m.reaperStop == nil {
		return
	}
	interval := m.poolIdleTimeout / 4
	if interval < time.Minute {
		interval = time.Minute
	}
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-m.reaperStop:
				return
			case <-ticker.C:
				m.reapIdlePooledRuntimes()
			}
		}
	}()
}

// PoolStats is a snapshot of the connector-runtime pool for observability
// (always-on, W2 §10.3): how many cluster runtimes are resident.
type PoolStats struct {
	Active   int // the global active runtime (0 or 1)
	Parked   int // built, pooled (non-active) runtimes — incl. eager-spun/pinned
	Building int // placeholders mid-spin (no informers yet)
}

// PoolStats returns a live snapshot of the runtime pool. Cheap (counts under the
// read lock); safe to call on every /metrics scrape.
func (m *Manager) PoolStats() PoolStats {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var s PoolStats
	if m.connector != nil {
		s.Active = 1
	}
	for _, rt := range m.runtimes {
		if rt.connector == nil {
			s.Building++
		} else {
			s.Parked++
		}
	}
	return s
}

// ConnError returns the last connection error, or nil if connected.
func (m *Manager) ConnError() error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.connErr
}

// ActiveContext returns the name of the currently active context.
func (m *Manager) ActiveContext() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.activeContext
}

// ActiveAgentProxyClusterID returns the cluster_id when the active
// session reaches its apiserver via agent-proxy (i.e. the only path
// to that cluster is through the connected kubebolt-agent). Empty
// string when the active session goes via kubeconfig / in-cluster /
// no active session at all.
//
// Used by destructive admin operations (Uninstall agent, force
// rolling restart) to detect "the action is about to sever the
// only path to the cluster I'm operating on" and gate behind an
// explicit force confirmation.
func (m *Manager) ActiveAgentProxyClusterID() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.agentProxyContexts[m.activeContext]
}

// activeContextForLocked answers "which cluster context is this request
// operating on?" — the single resolution shared by resolveRuntime,
// MetricsOnlyClusterID and the ctx-aware accessors below. It was copied
// verbatim in the first two, each carrying a "keep in sync with" comment; a
// third copy is exactly how the global slot leaks into per-request paths
// (finding #55). Caller holds m.mu.
//
// explicitCluster is the request's X-KubeBolt-Cluster when present; otherwise
// the active context. OSS is single-tenant, so the active context is that
// tenant's own selection — the EE build inserts the org's own selection
// (activeByTenant) and its first reachable cluster between the two.
func (m *Manager) activeContextForLocked(explicitCluster string) string {
	if explicitCluster != "" {
		return explicitCluster
	}
	return m.activeContext
}

// contextForKeyLocked is activeContextForLocked for a request's RuntimeKey:
// a key marked NoCluster resolves to no cluster, never to the active one.
// Every per-request resolution goes through here, so a request refused the
// active cluster cannot reach it through another accessor. Caller holds m.mu.
func (m *Manager) contextForKeyLocked(key RuntimeKey) string {
	if key.NoCluster {
		return ""
	}
	return m.activeContextForLocked(key.Cluster)
}

// ActiveContextFor is the per-request replacement for ActiveContext(). Handlers
// must use this: ActiveContext returns the single global slot, which in a
// multi-organization install is owned by whichever org switched cluster most
// recently, so reading it inside a request answers for the wrong tenant
// (finding #55). Keeping the handlers on this family is what lets OSS and EE
// share them byte for byte.
func (m *Manager) ActiveContextFor(ctx context.Context) string {
	key := RuntimeKeyFromContext(ctx)
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.contextForKeyLocked(key)
}

// ConnErrorFor is the per-request replacement for ConnError(). m.connErr
// belongs to the global slot; a pooled runtime carries its own. Returns nil
// when the request's cluster has no recorded failure.
//
// Note this cannot go through resolveRuntime: activeRuntimeLocked returns nil
// precisely when m.connector is nil, which is the failed-connect case whose
// error we need.
func (m *Manager) ConnErrorFor(ctx context.Context) error {
	key := RuntimeKeyFromContext(ctx)
	m.mu.RLock()
	defer m.mu.RUnlock()
	contextName := m.contextForKeyLocked(key)
	if contextName == "" {
		return nil
	}
	if contextName == m.activeContext {
		return m.connErr
	}
	pk := poolKey{tenant: key.Tenant, cluster: contextName}
	if rt, ok := m.runtimes[pk]; ok && rt != nil {
		return rt.connErr
	}
	return m.spinFailureErrLocked(pk, time.Now())
}

// ActiveAgentProxyClusterIDFor is the per-request replacement for
// ActiveAgentProxyClusterID(). Returns the cluster_id when the cluster THIS
// request operates on is reached via agent-proxy, else "".
//
// The destructive-action guards (uninstall agent, force restart) depend on it:
// reading the global slot instead would answer for whichever cluster was
// switched to last, not the one the request names.
func (m *Manager) ActiveAgentProxyClusterIDFor(ctx context.Context) string {
	key := RuntimeKeyFromContext(ctx)
	m.mu.RLock()
	defer m.mu.RUnlock()
	contextName := m.contextForKeyLocked(key)
	if contextName == "" {
		return ""
	}
	return m.agentProxyContexts[contextName]
}

// resolveRuntime returns the runtime for the request's (tenant,cluster),
// read from ctx's RuntimeKey (W2 A.1).
//
//   - Empty cluster, or the active context → the active runtime (today's
//     single-cluster behavior, unchanged). This is the only branch OSS
//     ever takes: the OSS frontend doesn't send X-KubeBolt-Cluster.
//   - A non-active cluster (EE/multi-tenant) → the pooled runtime, lazily
//     spun up on first request via single-flight (getOrSpinPooled).
//
// Returns nil when there is no runtime (startup before first connect, an
// unknown context, or a failed spin). Callers use the snapshot lock-free.
func (m *Manager) resolveRuntime(ctx context.Context) *clusterRuntime {
	key := RuntimeKeyFromContext(ctx)
	// No cluster at all — checked before the active-runtime shortcut below,
	// which would otherwise hand the request the active cluster.
	if key.NoCluster {
		return nil
	}
	m.mu.RLock()
	// Shares activeContextForLocked with MetricsOnlyClusterID and the ctx-aware
	// accessors, so the four cannot drift.
	active := m.activeContextForLocked(key.Cluster) == m.activeContext
	if active {
		rt := m.activeRuntimeLocked()
		m.mu.RUnlock()
		return rt
	}
	m.mu.RUnlock()
	return m.getOrSpinPooled(key.Tenant, key.Cluster)
}

// activeRuntimeLocked snapshots the active cluster's runtime. Caller holds
// m.mu. Returns nil when nothing is connected yet.
func (m *Manager) activeRuntimeLocked() *clusterRuntime {
	if m.connector == nil {
		return nil
	}
	return &clusterRuntime{
		connector: m.connector,
		collector: m.collector,
		engine:    m.engine,
		cancelFn:  m.cancelFn,
		connErr:   m.connErr,
	}
}

// getOrSpinPooled returns the pooled runtime for a non-active
// (tenant,cluster), lazily spinning it up on first request. Single-flight:
// the first caller reserves a placeholder and builds the connector OUTSIDE
// m.mu (Start can take ~20s); concurrent callers for the same key block on
// the placeholder's ready channel instead of launching a second connector.
// Returns nil on unknown context, no-agent-yet, or a failed build.
//
// NOTE (Fase B / EE): WS broadcasts are now (tenant,cluster)-tagged (A.4 seam)
// and the hub filters by client scope, but pooled runtimes are still gated-off
// in OSS (parkActiveLocked) and pooled engines don't get the notification hook
// (wireInsightHookLocked). EE flips this: pooled runtimes broadcast scoped (gate
// on), the frontend declares each client's active (tenant,cluster), and pooled
// engines notify. Harmless in OSS — the pool is only populated by a switch and
// Autopilot is single-cluster for now (internal/kubebolt-w2-connector-pool-design.md §4b).
func (m *Manager) getOrSpinPooled(tenant, contextName string) *clusterRuntime {
	pk := poolKey{tenant: tenant, cluster: contextName}

	m.mu.Lock()
	if m.runtimes == nil {
		m.runtimes = map[poolKey]*clusterRuntime{}
	}
	if rt, ok := m.runtimes[pk]; ok {
		rt.lastUsed = time.Now() // touch for LRU/idle accounting before releasing the lock
		m.mu.Unlock()
		<-rt.ready // wait if a concurrent caller is still building
		if rt.connErr != nil {
			return nil
		}
		return rt
	}
	// Same fast-fail as the active path: agent-proxy cluster with no agent.
	if cid, ok := m.agentProxyContexts[contextName]; ok && m.agentRegistry != nil && m.agentRegistry.CountByCluster(cid) == 0 {
		m.mu.Unlock()
		return nil
	}
	access := m.accessForContextLocked(contextName)
	if access == nil {
		m.mu.Unlock()
		return nil
	}
	// A connect that just failed is not restarted by every request that
	// arrives for the cluster: the UI polls every few seconds, and each new
	// attempt restarts the whole initial LIST through the agent. An agent's
	// Hello and an explicit switch clear the backoff.
	if m.spinBackingOffLocked(pk, time.Now()) {
		m.mu.Unlock()
		return nil
	}
	// Snapshot the mutable bits startRuntime needs, reserve the placeholder.
	agentProxyCID := m.agentProxyContexts[contextName]
	insightStore := m.insightStore
	tenantID := m.tenantID
	cacheSyncTimeout := m.resolveCacheSyncTimeoutLocked()
	connectTimeout := m.resolveConnectTimeoutLocked()
	started := time.Now()
	placeholder := &clusterRuntime{ready: make(chan struct{}), startedAt: started}
	m.runtimes[pk] = placeholder
	m.mu.Unlock()

	// Build outside the lock (connector.Start ~20s).
	built, err := m.startRuntime(access, contextName, agentProxyCID, insightStore, tenantID, cacheSyncTimeout, connectTimeout, placeholder.building.Store)
	if err != nil {
		// Every failed attempt is logged: this path used to drop the error, so a
		// cluster whose always-on runtime never came up left no trace at all.
		slog.Warn("cluster runtime failed to connect",
			slog.String("org", tenant),
			slog.String("context", contextName),
			slog.Duration("after", time.Since(started).Round(time.Millisecond)),
			slog.String("error", err.Error()),
		)
		m.mu.Lock()
		delete(m.runtimes, pk) // drop the failed placeholder so a retry rebuilds
		m.recordSpinFailureLocked(pk, err, time.Now())
		m.mu.Unlock()
		placeholder.connErr = err
		close(placeholder.ready)
		return nil
	}
	// A pooled (non-active) runtime doesn't broadcast in the OSS-degenerate
	// world — only the active cluster's events reach the shared hub. Full
	// per-(tenant,cluster) WS delivery for pooled runtimes is A.4.
	if built.gate != nil {
		built.gate.Store(false)
	}
	// The placeholder is already in m.runtimes, and ListClusters reads its
	// connector under m.mu without waiting on ready — so its fields are
	// published under the same lock (the race detector caught the unlocked
	// writes once a test listed clusters while one was spinning up).
	//
	// Always-on (W2 §10): wire the notification hook onto this pooled (parked)
	// runtime's engine so an insight on this cluster notifies even though it's not
	// the active one. Re-read the manager hooks under the lock.
	m.mu.Lock()
	delete(m.spinFailures, pk)
	placeholder.connector = built.connector
	placeholder.collector = built.collector
	placeholder.engine = built.engine
	placeholder.cancelFn = built.cancelFn
	placeholder.gate = built.gate
	placeholder.lastUsed = time.Now()
	m.bindInsightHooks(placeholder.engine, contextName)
	m.mu.Unlock()
	close(placeholder.ready)
	return placeholder
}

// Connector returns the *Connector for the request's (tenant,cluster).
func (m *Manager) Connector(ctx context.Context) *Connector {
	if rt := m.resolveRuntime(ctx); rt != nil {
		return rt.connector
	}
	return nil
}

// Collector returns the metrics collector for the request's (tenant,cluster).
func (m *Manager) Collector(ctx context.Context) *metrics.Collector {
	if rt := m.resolveRuntime(ctx); rt != nil {
		return rt.collector
	}
	return nil
}

// Engine returns the insights engine for the request's (tenant,cluster).
func (m *Manager) Engine(ctx context.Context) *insights.Engine {
	if rt := m.resolveRuntime(ctx); rt != nil {
		return rt.engine
	}
	return nil
}

// Stop stops the active connector and collector, and tears down every
// pooled (non-active) runtime.
func (m *Manager) Stop() {
	m.mu.Lock()
	defer m.mu.Unlock()
	// Stop the idle reaper. Guard against a double Stop() (and the
	// directly-constructed Managers in tests, which have a nil reaperStop).
	if m.reaperStop != nil {
		select {
		case <-m.reaperStop: // already closed
		default:
			close(m.reaperStop)
		}
	}
	m.stopCurrent()
	for pk, rt := range m.runtimes {
		if rt.cancelFn != nil {
			rt.cancelFn()
		}
		if rt.connector != nil {
			rt.connector.Stop()
		}
		delete(m.runtimes, pk)
	}
}

func (m *Manager) stopCurrent() {
	if m.cancelFn != nil {
		m.cancelFn()
		m.cancelFn = nil
	}
	if m.connector != nil {
		m.connector.Stop()
		m.connector = nil
	}
	m.collector = nil
	m.engine = nil
	m.activeGate = nil
	m.connErr = nil
}

// AddKubeconfig persists a user-uploaded kubeconfig and merges it into the
// in-memory config. Each context in the uploaded kubeconfig is saved as a
// separate StoredKubeconfig entry. Returns the context names that were added.
// Returns an error if storage is not configured or the kubeconfig is invalid.
func (m *Manager) AddKubeconfig(rawYAML []byte, uploadedBy string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.storage == nil {
		return nil, fmt.Errorf("cluster persistence is not available (auth may be disabled)")
	}
	if m.inCluster {
		return nil, fmt.Errorf("cannot add clusters in in-cluster mode")
	}

	parsed, err := clientcmd.Load(rawYAML)
	if err != nil {
		return nil, fmt.Errorf("invalid kubeconfig: %w", err)
	}
	if len(parsed.Contexts) == 0 {
		return nil, fmt.Errorf("kubeconfig contains no contexts")
	}

	// Check for name collisions with contexts already in the in-memory config
	// that come from sources OTHER than the uploaded store (i.e., file).
	existingUploaded := make(map[string]bool)
	if configs, err := m.storage.ListKubeconfigs(m.storeCtx()); err == nil {
		for _, c := range configs {
			existingUploaded[c.Context] = true
		}
	}
	for ctxName := range parsed.Contexts {
		if _, existsInMemory := m.kubeConfig.Contexts[ctxName]; existsInMemory && !existingUploaded[ctxName] {
			return nil, fmt.Errorf("context %q already exists in the kubeconfig file — rename it before uploading", ctxName)
		}
	}

	var added []string
	now := time.Now().UTC()
	for ctxName := range parsed.Contexts {
		// Persist one entry per context with the same raw YAML
		stored := &StoredKubeconfig{
			Context:    ctxName,
			Kubeconfig: rawYAML,
			UploadedAt: now,
			UploadedBy: uploadedBy,
		}
		if err := m.storage.SaveKubeconfig(m.storeCtx(), stored); err != nil {
			return nil, fmt.Errorf("persisting context %q: %w", ctxName, err)
		}
		added = append(added, ctxName)
	}

	// Merge into in-memory config
	m.mergeKubeconfigLocked(parsed)
	slog.Info("added cluster contexts from uploaded kubeconfig",
		slog.Int("count", len(added)),
		slog.Any("contexts", added))
	return added, nil
}

// RemoveUploadedContext deletes a user-uploaded context. Contexts originating
// from the kubeconfig file cannot be removed (we never touch the user's file).
// If the removed context is currently active, the manager disconnects.
func (m *Manager) RemoveUploadedContext(contextName string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.storage == nil {
		return fmt.Errorf("cluster persistence is not available")
	}

	stored, err := m.storage.GetKubeconfig(m.storeCtx(), contextName)
	if err != nil {
		return fmt.Errorf("lookup failed: %w", err)
	}
	if stored == nil {
		return fmt.Errorf("context %q was not added via the UI (cannot delete file-based contexts)", contextName)
	}

	// If this context is currently active, stop the connector
	if m.activeContext == contextName {
		m.stopCurrent()
		m.activeContext = ""
	}
	// Drop any parked runtime for it so its informers don't linger in the pool.
	m.evictPooledContextLocked(contextName, "cluster removed")

	// Remove from BoltDB
	if err := m.storage.DeleteKubeconfig(m.storeCtx(), contextName); err != nil {
		return err
	}

	// Remove from in-memory config. Only remove the context entry;
	// shared clusters/authInfos may still be referenced by others.
	delete(m.kubeConfig.Contexts, contextName)

	// Also remove any display name override
	m.storage.DeleteDisplayName(m.storeCtx(), contextName)

	slog.Info("removed uploaded cluster context", slog.String("context", contextName))
	return nil
}

// SetClusterDisplayName sets or clears a human-friendly display name
// for any context (file-based or uploaded). Pass an empty string to clear.
func (m *Manager) SetClusterDisplayName(contextName, displayName string) error {
	m.mu.RLock()
	_, exists := m.kubeConfig.Contexts[contextName]
	m.mu.RUnlock()
	if !exists {
		return fmt.Errorf("context %q not found", contextName)
	}
	if m.storage == nil {
		return fmt.Errorf("cluster persistence is not available")
	}
	return m.storage.SetDisplayName(m.storeCtx(), contextName, displayName)
}

func (m *Manager) connectToContext(contextName string) error {
	return m.connectToContextLocked(contextName)
}

// accessForContextLocked picks the right ClusterAccess for contextName.
// Agent-proxy registrations win over kubeconfig contexts so a cluster
// reached via agent-proxy can never be silently shadowed by a stale
// kubeconfig entry of the same name. Returns nil when the context is
// unknown.
func (m *Manager) accessForContextLocked(contextName string) *ClusterAccess {
	if cid, ok := m.agentProxyContexts[contextName]; ok {
		// m.tenantID is the runtime's org (default tenant UUID today; the
		// per-request org once the multi-org pooled threading lands). It
		// flows into the proxy transport so the registry's tenant guard
		// (W4) only resolves agents this org owns.
		return NewAgentProxyAccess(m.tenantID, cid, m.agentRegistry)
	}
	if m.inCluster && contextName == "in-cluster" {
		return NewInClusterAccess()
	}
	if m.kubeConfig != nil {
		if _, ok := m.kubeConfig.Contexts[contextName]; ok {
			return NewLocalAccess(m.kubeconfigPath, contextName)
		}
	}
	return nil
}

func (m *Manager) connectToContextLocked(contextName string) error {
	// Metrics-only cluster: no connector. The agent ships metrics (queried straight from
	// VM) but advertises no kube-proxy, so there's nothing to WaitForCacheSync. Mark it
	// active with a nil runtime — requireConnector degrades the resource views and the
	// metrics path scopes by UID via MetricsOnlyClusterID. SwitchCluster already parked
	// the prior active runtime, so no connector teardown is needed here.
	if _, ok := m.metricsOnlyContexts[contextName]; ok {
		m.connector = nil
		m.collector = nil
		m.engine = nil
		m.cancelFn = nil
		m.activeGate = nil
		m.activeContext = contextName
		m.connErr = nil
		return nil
	}
	// Fast-fail for agent-proxy contexts when no agent is connected.
	// Without this short-circuit, Connector.Start() spends the full
	// WaitForCacheSync(20s) timeout listing resources that all return
	// "channel: no agent connected" — burning 20s of UI lag on a
	// switch attempt that was always going to fail. The auto-retry
	// hook in AddAgentProxyCluster brings the connector up as soon as
	// an agent dials in (typically <5s after the first failure here).
	if cid, ok := m.agentProxyContexts[contextName]; ok && m.agentRegistry != nil && m.agentRegistry.CountByCluster(cid) == 0 {
		return fmt.Errorf("no agent connected yet for cluster %q — waiting for agent to register", cid)
	}
	access := m.accessForContextLocked(contextName)
	if access == nil {
		return fmt.Errorf("context %q is not registered", contextName)
	}
	// Build the active runtime. Holding m.mu across startRuntime keeps the
	// prior behavior (the ~20s connector.Start runs under the lock for a
	// switch). Pooled spins (getOrSpinPooled) call startRuntime OUTSIDE the
	// lock instead.
	rt, err := m.startRuntime(access, contextName, m.agentProxyContexts[contextName], m.insightStore, m.tenantID, m.resolveCacheSyncTimeoutLocked(), m.resolveConnectTimeoutLocked(), nil)
	if err != nil {
		return err
	}
	m.connector = rt.connector
	m.collector = rt.collector
	m.engine = rt.engine
	m.cancelFn = rt.cancelFn
	m.activeGate = rt.gate // active runtime broadcasts (gate already true)
	m.activeContext = contextName
	m.connErr = nil

	// Wire notification hook if one was registered before this connection
	// was established (or if we just switched clusters).
	m.wireInsightHookLocked()

	return nil
}

// startRuntime connects to contextName and returns a fully-started runtime
// (connector + collector + engine + the cancel that tears down their
// goroutines). It takes NO lock and reads only effectively-immutable
// Manager fields (wsHub, metricInterval, insightInterval, storage) plus the
// snapshot params the caller resolves under m.mu — so the slow
// connector.Start (~20s WaitForCacheSync) can run outside the lock for
// pooled spins. The active path calls it while holding m.mu (unchanged).
//
// Mirrors what connectToContextLocked used to inline — keep the two in sync.
//
// DefaultConnectTimeout is the hard outer deadline on a single cluster connect
// (startRuntime). Start() bounds its own WaitForCacheSync, but a stuck agent-proxy can
// wedge the live calls a connect makes BEFORE the sync (discovery, the permission probe)
// where no inner deadline applies — that was the ~8-minute spin in the goroutine dump.
// Bounding the WHOLE connect lets a stuck agent fail fast (cluster shown unreachable)
// instead of stranding the pool placeholder + starving m.mu readers via writer priority.
// Set from KUBEBOLT_AGENT_PROXY_CONNECT_TIMEOUT in main.go, never below the request
// timeout (config.EffectiveIdleBudgetSeconds); 0 = unbounded (not advised).
var DefaultConnectTimeout = 60 * time.Second

// connectDeadline is the outer deadline startRuntime races Start() against.
// It belongs to agent-proxy contexts only. A direct connection (kubeconfig,
// in-cluster) has no agent to wedge, and Start() is already bounded by its own
// cache-sync deadline; racing it against the shorter agent-proxy value (25s
// against 45s) only killed syncs that were progressing. On OpenShift a 138 MiB
// Events collection took ~30s to sync and the in-cluster context was reported
// as "agent may be stuck" — on a path with no agent (docs/guides/openshift.md).
func connectDeadline(agentProxyCID string, connectTimeout time.Duration) time.Duration {
	if agentProxyCID == "" {
		return 0
	}
	return connectTimeout
}

// publish, when not nil, receives the connector as soon as it exists (the
// permission probe done, the informers not yet started), so the connect's
// progress can be read while Start runs.
func (m *Manager) startRuntime(access *ClusterAccess, contextName, agentProxyCID string, insightStore insights.InsightStore, tenantID string, cacheSyncTimeout, connectTimeout time.Duration, publish func(*Connector)) (*clusterRuntime, error) {
	connector, err := NewConnectorFromAccess(access, m.wsHub)
	if err != nil {
		return nil, fmt.Errorf("connecting to context %s: %w", contextName, err)
	}
	if publish != nil {
		publish(connector)
	}
	// Apply the live cache-sync deadline before Start() (default when 0).
	connector.SetCacheSyncTimeout(cacheSyncTimeout)
	// Hard outer deadline on the WHOLE connect. Start() bounds its own WaitForCacheSync,
	// but a stuck agent-proxy can wedge the live calls before the sync (discovery, the
	// permission probe) where no inner deadline applies — the goroutine-dump hang was an
	// ~8-minute spin here, stranding the pool placeholder. Race Start against
	// the agent-proxy deadline (connectDeadline: direct connections are bounded by
	// the cache-sync deadline alone); on timeout, Stop() the connector (closes stopCh) and fail
	// fast so getOrSpinPooled's error path closes the placeholder ready (cluster shown
	// unreachable) instead of hanging. The buffered chan keeps the Start goroutine from
	// leaking when we time out — it sends and exits once Start unwinds.
	//
	// The deadline is an idle budget: the connect
	// fails when the cluster sends nothing for `to`, and keeps going while pages
	// arrive, up to maxConnectDuration. A fixed deadline cut a large cluster
	// behind a slow tunnel at the same point on every attempt.
	connectDone := make(chan error, 1)
	go func() { connectDone <- connector.Start() }()
	var connectErr error
	if to := connectDeadline(agentProxyCID, connectTimeout); to > 0 {
		budget, stopBudget := progressContext(context.Background(), connector.progress, to, maxConnectDuration)
		select {
		case connectErr = <-connectDone:
			stopBudget()
		case <-budget.Done():
			connector.Stop() // best-effort: closes stopCh, unblocks WaitForCacheSync
			return nil, fmt.Errorf("connect to context %s stopped: %v — agent may be stuck", contextName, context.Cause(budget))
		}
	} else {
		connectErr = <-connectDone
	}
	if connectErr != nil {
		connector.Stop()
		return nil, fmt.Errorf("starting connector for context %s: %w", contextName, connectErr)
	}

	// Shared broadcast gate for this runtime — starts enabled. The caller
	// (connectToContextLocked / getOrSpinPooled) decides whether this runtime
	// is active (keep enabled) or pooled (disable), and park/promote flip it.
	gate := &atomic.Bool{}
	gate.Store(true)
	connector.SetBroadcastGate(gate)
	// A.4: tag this runtime's WS broadcasts with (tenant, context) so EE
	// clients only receive their own cluster's events. OSS clients carry no
	// scope, so this is inert there.
	connector.SetWSScope(tenantID, contextName)
	// El perfil del cluster va a la caché que sirve la lista de flota.
	connector.SetProfileHook(func(clusterID, provider, region, version, platform string) {
		m.RememberProfile(clusterID, ClusterProfile{
			Provider: provider, Region: region, Version: version, Platform: platform,
		})
	})

	// A cluster reached through its agent: when the agent goes, this runtime
	// keeps serving its caches (nothing tears it down — the registration is
	// durable), so the connector has to be able to say they are the last
	// known state.
	if agentProxyCID != "" && m.agentRegistry != nil {
		reg := m.agentRegistry
		connector.SetContactLost(func() (time.Time, bool) {
			return reg.LostSince(agentProxyCID)
		})
	}

	collector := metrics.NewCollector(connector.MetricsClient(), m.metricInterval, connector.Permissions().ScopedNamespaces())
	connector.SetCollector(collector)

	ctx, cancel := context.WithCancel(context.Background())
	collector.Poll(ctx) // synchronous initial poll so metrics are ready first
	go collector.Start(ctx)

	// Stable clusterID for persisted insights: kube-system UID, else the
	// agent-proxy cluster_id, else the context name.
	engineClusterID := connector.ClusterUID()
	if engineClusterID == "" {
		if agentProxyCID != "" {
			engineClusterID = agentProxyCID
		} else {
			engineClusterID = contextName
		}
	}
	// Resuelve el perfil del cluster AQUÍ, al arrancar su runtime — no sólo al
	// construir su overview.
	//
	// El hook de GetOverview sólo dispara para el cluster ACTIVO, así que la
	// flota enseñaba el proveedor únicamente del seleccionado y el resto salía
	// sin icono: exactamente el indicador intermitente que la caché venía a
	// evitar, movido un paso más arriba.
	//
	// Aquí cuesta una lectura de la caché del informer, que ya está sincronizada
	// a esta altura, y cubre TODO cluster que llegue a tener runtime — incluidos
	// los agent-proxy, que lo obtienen al registrarse su agente.
	if engineClusterID != "" {
		platform, provider, region := connector.CloudProfile()
		version, _ := connector.ServerVersionCached()
		m.RememberProfile(engineClusterID, ClusterProfile{
			Provider: provider, Region: region, Version: version, Platform: platform,
		})
	}

	engine := insights.NewEngine(m.wsHub, insightStore, engineClusterID, tenantID)
	engine.SetBroadcastGate(gate)
	engine.SetWSScope(tenantID, contextName)

	go func() {
		ticker := time.NewTicker(m.insightInterval)
		defer ticker.Stop()
		evaluateInsights(connector, collector, engine)
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				evaluateInsights(connector, collector, engine)
			}
		}
	}()

	// Persist the resolved kube-system UID so ListClusters can populate
	// ClusterID without a re-connect. Skip on empty (lookup failed) rather
	// than overwriting a previously-good value.
	if m.storage != nil {
		if uid := connector.ClusterUID(); uid != "" {
			_ = m.storage.SetClusterUID(m.storeCtx(), contextName, uid)
		} else {
			// The read lost its race (finding #46). Persist it the moment the
			// background resolver wins one, instead of leaving the cluster blind
			// until someone restarts the API. The closure captures THIS runtime's
			// org and context, so a late write still lands under the right tenant
			// — same reasoning as the branch above (finding #17).
			ctxName := contextName
			connector.EnsureClusterUID(func(uid string) {
				_ = m.storage.SetClusterUID(m.storeCtx(), ctxName, uid)
			})
		}
	}

	return &clusterRuntime{connector: connector, collector: collector, engine: engine, cancelFn: cancel, gate: gate}, nil
}

func evaluateInsights(connector *Connector, collector *metrics.Collector, engine *insights.Engine) {
	// Helm releases come from their storage's metadata; only the releases a
	// Helm rule reports on (failed, pending-*) are decoded, each the first time
	// it is seen. Best-effort: a failed read keeps the last decode.
	helmCtx, helmCancel := context.WithTimeout(context.Background(), 30*time.Second)
	helmReleases, _ := connector.HelmReleasesWithStatus(helmCtx, insights.HelmStatusNeedsAttention)
	helmCancel()
	state := &insights.ClusterState{
		Pods:            connector.GetPods(),
		Deployments:     connector.GetDeployments(),
		Nodes:           connector.GetNodes(),
		HPAs:            connector.GetHPAs(),
		PVCs:            connector.GetPVCs(),
		Events:          connector.GetEventsRaw(),
		Services:        connector.GetServices(),
		EndpointSlices:  connector.GetEndpointSlices(),
		NetworkPolicies: connector.GetNetworkPolicies(),
		PDBs:            connector.GetPodDisruptionBudgets(),
		StatefulSets:    connector.GetStatefulSets(),
		DaemonSets:      connector.GetDaemonSets(),
		Jobs:            connector.GetJobs(),
		CronJobs:        connector.GetCronJobs(),
		StorageClasses:  connector.GetStorageClasses(),
		HelmReleases:    helmReleases,
		Certificates:    connector.listOptionalCRD("certificates", ""),
		ArgoApps:        connector.listOptionalCRD("argocdapps", ""),
		PodMetrics:      collector.GetAllPodMetrics(),
		NodeMetrics:     collector.GetAllNodeMetrics(),
	}
	state.CiliumPolicies, state.CiliumClusterwidePolicies, state.CiliumPoliciesKnown = connector.CiliumPolicyCoverage()
	engine.Evaluate(state)
}

// ReloadKubeconfig reloads the kubeconfig file to pick up new contexts.
func (m *Manager) ReloadKubeconfig() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	kubeConfig, err := clientcmd.LoadFromFile(m.kubeconfigPath)
	if err != nil {
		return fmt.Errorf("reloading kubeconfig: %w", err)
	}
	m.kubeConfig = kubeConfig
	return nil
}

// NewConnectorForContext creates a connector for a specific kubeconfig
// context. Thin wrapper around the access-aware entry point; kept for
// callers that haven't migrated to ClusterAccess yet.
func NewConnectorForContext(kubeconfigPath, contextName string, wsHub *websocket.Hub) (*Connector, error) {
	return NewConnectorFromAccess(NewLocalAccess(kubeconfigPath, contextName), wsHub)
}

// NewConnectorInCluster creates a connector using in-cluster ServiceAccount credentials.
func NewConnectorInCluster(wsHub *websocket.Hub) (*Connector, error) {
	return NewConnectorFromAccess(NewInClusterAccess(), wsHub)
}

// GetClusterInfoForContext returns models.ClusterInfo for a specific context.
func (m *Manager) GetClusterInfoForContext(contextName string) *models.ClusterInfoResponse {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ctx, ok := m.kubeConfig.Contexts[contextName]
	if !ok {
		return nil
	}
	server := ""
	if cl, ok := m.kubeConfig.Clusters[ctx.Cluster]; ok {
		server = cl.Server
	}
	return &models.ClusterInfoResponse{
		Name:    ctx.Cluster,
		Context: contextName,
		Server:  server,
		Active:  contextName == m.activeContext,
	}
}
