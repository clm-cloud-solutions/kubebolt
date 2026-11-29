package channel

import (
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	agentv2 "github.com/kubebolt/kubebolt/packages/proto/gen/kubebolt/agent/v2"
)

// Sender is the abstraction over the gRPC server stream that the Agent
// uses to push BackendMessages back to the agent. The Channel handler
// in apps/api/internal/agent/server.go provides the concrete impl by
// wrapping the agentv2.AgentChannel_ChannelServer it received.
//
// Extracted as an interface so tests can plug a chan-backed stub in
// without spinning up a real gRPC stream.
type Sender interface {
	Send(*agentv2.BackendMessage) error
}

// ErrAgentClosed is returned by Send when the underlying stream has
// been torn down. Transport callers should treat it as a signal to
// fail the in-flight RoundTrip and let the upper layer retry.
var ErrAgentClosed = errors.New("channel: agent closed")

// Agent is the backend's in-memory record of a single connected agent.
// One per open AgentChannel stream. The Multiplexor is owned by the
// Agent — when the agent disconnects, every in-flight request via that
// agent is cancelled.
type Agent struct {
	ClusterID string
	AgentID   string
	NodeName  string
	Identity  *auth.AgentIdentity
	Connected time.Time

	// Capabilities the agent declared in Hello. Stored here (in
	// addition to the helloMeta map) so registry filter functions like
	// GetProxyAgent can pick the right agent without a separate
	// helloMeta lookup. Empty/nil capabilities are treated as "no
	// special capability" — the agent only ships samples.
	Capabilities []string

	// Pending owns request_id correlation for kube_request issued via
	// this agent.
	Pending *Multiplexor

	// sendMu serializes Send calls — gRPC ServerStreams are not safe
	// for concurrent Send. The handler's main loop (heartbeat ack) and
	// the AgentProxyTransport.RoundTrip path both go through here.
	sendMu sync.Mutex
	sender Sender // nil after Close

	closeOnce sync.Once
	closed    chan struct{}
}

// NewAgent builds an Agent record. sender may be nil when the caller
// only needs the registry+pending machinery (typical in unit tests
// that don't exercise the outbound path); production code from
// server.go always passes a real Sender wrapping the stream.
//
// capabilities is the list the agent declared in Hello. Pass nil if
// unknown — the registry's GetProxyAgent picker treats nil
// capabilities as "no kube-proxy capability".
func NewAgent(clusterID, agentID, nodeName string, identity *auth.AgentIdentity, capabilities []string, sender Sender) *Agent {
	return &Agent{
		ClusterID:    clusterID,
		AgentID:      agentID,
		NodeName:     nodeName,
		Identity:     identity,
		Capabilities: capabilities,
		Connected:    time.Now().UTC(),
		Pending:      NewMultiplexor(),
		sender:       sender,
		closed:       make(chan struct{}),
	}
}

// Send pushes one BackendMessage to the agent's stream. Safe for
// concurrent callers. Returns ErrAgentClosed when Close() has run or
// the agent was constructed without a sender.
func (a *Agent) Send(msg *agentv2.BackendMessage) error {
	a.sendMu.Lock()
	defer a.sendMu.Unlock()
	if a.sender == nil {
		return ErrAgentClosed
	}
	return a.sender.Send(msg)
}

// Closed returns a channel that is closed when Close() is called.
// Goroutines that hold a reference to the agent (e.g. background
// watchers) should select on it to exit cleanly.
func (a *Agent) Closed() <-chan struct{} { return a.closed }

// Close marks the agent disconnected, drops the sender so any
// concurrent Send calls fail fast, and cancels every pending request.
// Idempotent.
func (a *Agent) Close() {
	a.closeOnce.Do(func() {
		a.sendMu.Lock()
		a.sender = nil
		a.sendMu.Unlock()
		close(a.closed)
		if a.Pending != nil {
			a.Pending.CancelAll()
		}
	})
}

// AgentSummary is the public shape used by List() — leaves out the
// Multiplexor and the close machinery so admin handlers can serialize
// it directly.
type AgentSummary struct {
	ClusterID string    `json:"clusterId"`
	AgentID   string    `json:"agentId"`
	NodeName  string    `json:"nodeName"`
	TenantID  string    `json:"tenantId,omitempty"`
	AuthMode  string    `json:"authMode,omitempty"`
	Connected time.Time `json:"connected"`
}

// AgentRegistry indexes connected agents by (cluster_id, agent_id).
//
// A DaemonSet is the canonical agent deployment shape: one Pod per
// node, all reporting the same cluster_id but different agent_ids
// (sha256 of tenant|cluster|node). Indexing by cluster_id alone would
// have them evict each other on every Hello. Instead the registry
// keeps one bucket per cluster_id with one slot per agent_id; reconnects
// from the same agent_id (same node) evict the previous record, which
// is the legitimate case the eviction-on-Register contract was meant
// to cover.
//
// Get(clusterID) returns ANY one of the connected agents — they're
// peers from the apiserver's perspective, all hitting the same
// in-cluster config when serving kube_request. Sprint A.5 doesn't
// need leader election for the proxy path; the first connected
// agent is fine. Sprint B+ may swap in a leased leader to align with
// the flow-collector pattern.
type AgentRegistry struct {
	mu     sync.RWMutex
	agents map[string]map[string]*Agent // cluster_id → agent_id → Agent

	// store is the persistent backing for restart-survival. Optional —
	// when nil, the registry is purely in-memory (the legacy
	// behavior). main.go wires a BoltAgentStore when auth is enabled,
	// since that's the only mode where the BoltDB file exists.
	store AgentStore

	// helloMeta carries the extra context (capabilities, display
	// name, agent version) that the server's handler captured at
	// Hello time but didn't fit into the Agent struct. The registry
	// reads it on Register so the persisted record is complete.
	// Populated via SetHelloMeta before Register; cleared on
	// Unregister.
	helloMeta map[string]map[string]HelloMeta // cluster_id → agent_id → meta

	// lost is when a cluster's last agent left: cluster_id → time. Set when
	// the cluster's bucket empties, cleared when one of its agents registers
	// again. In memory on purpose: it answers for the connectors of THIS
	// process, whose caches stopped updating at that moment (see LostSince).
	lost map[string]time.Time
}

// HelloMeta is the subset of the Hello envelope the registry persists
// alongside the Agent record. The handler in agent/server.go captures
// these from the Hello message at registration time.
type HelloMeta struct {
	Capabilities []string
	DisplayName  string // from Hello.Labels["kubebolt.io/cluster-name"]
	AgentVersion string
}

func NewAgentRegistry() *AgentRegistry {
	return &AgentRegistry{
		agents:    make(map[string]map[string]*Agent),
		helloMeta: make(map[string]map[string]HelloMeta),
		lost:      make(map[string]time.Time),
	}
}

// SetStore enables persistence. Calling with nil disables it. Idempotent;
// safe to call after construction (typical: main.go wires it post-auth-
// store-init). Existing records in the store are NOT auto-loaded — the
// caller drives boot-time restoration via store.List() so the cluster.
// Manager can stage AddAgentProxyCluster calls in the right phase.
func (r *AgentRegistry) SetStore(s AgentStore) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.store = s
}

// ForgetCluster deletes the persisted records of cluster_id: the operator
// deleted the cluster, and boot restores one for every record it finds. Live
// agents are left alone — one still connected re-registers the cluster on its
// next Hello, as before. Every tenant's records (single-tenant edition).
// Returns the count of removed records; 0 with no store.
func (r *AgentRegistry) ForgetCluster(clusterID string) (int, error) {
	r.mu.RLock()
	store := r.store
	r.mu.RUnlock()
	if store == nil {
		return 0, nil
	}
	return store.DeleteCluster("", clusterID)
}

// SetHelloMeta records the per-agent metadata captured from Hello so
// it can flow into the persisted AgentRecord on the upcoming Register.
// Cleared on Unregister. No-op when the registry has no store.
func (r *AgentRegistry) SetHelloMeta(clusterID, agentID string, meta HelloMeta) {
	r.mu.Lock()
	defer r.mu.Unlock()
	bucket, ok := r.helloMeta[clusterID]
	if !ok {
		bucket = make(map[string]HelloMeta)
		r.helloMeta[clusterID] = bucket
	}
	bucket[agentID] = meta
}

// Register inserts a, replacing any existing entry for the same
// (cluster_id, agent_id). Returns the evicted Agent (or nil) — that's
// the previous-session record from the SAME node, which is the only
// case where eviction is appropriate. Different nodes (different
// agent_id) coexist in the same cluster_id bucket.
//
// Caller MUST Close() the evicted Agent before its own handler returns,
// otherwise the stale Agent's Multiplexor leaks.
func (r *AgentRegistry) Register(a *Agent) (evicted *Agent) {
	if a == nil {
		return nil
	}
	r.mu.Lock()
	bucket, ok := r.agents[a.ClusterID]
	if !ok {
		bucket = make(map[string]*Agent)
		r.agents[a.ClusterID] = bucket
	}
	evicted = bucket[a.AgentID]
	bucket[a.AgentID] = a
	// Contact is back.
	delete(r.lost, a.ClusterID)
	store := r.store
	var meta HelloMeta
	if mb, ok := r.helloMeta[a.ClusterID]; ok {
		meta = mb[a.AgentID]
	}
	r.mu.Unlock()

	// Persist OUTSIDE the mutex — BoltDB writes are slow (~ms) and we
	// don't want them blocking concurrent Get/Unregister. The store
	// is internally synchronized.
	if store != nil {
		now := time.Now().UTC()
		rec := &AgentRecord{
			ClusterID:    a.ClusterID,
			AgentID:      a.AgentID,
			NodeName:     a.NodeName,
			FirstSeen:    a.Connected,
			LastSeen:     now,
			Capabilities: meta.Capabilities,
			DisplayName:  meta.DisplayName,
			AgentVersion: meta.AgentVersion,
		}
		if a.Identity != nil {
			rec.TenantID = a.Identity.TenantID
			rec.AuthMode = string(a.Identity.Mode)
		}
		// Errors are non-fatal — persistence is "nice to have"; the
		// in-memory registry already holds the live state. Logging is
		// the responsibility of the caller (server.go) which has the
		// slog context for the registration.
		_ = store.Upsert(rec)
	}
	return evicted
}

// agentMatchesTenant reports whether agent a may be handed to a caller
// scoped to tenantID. The org (tenant) is the HARD isolation boundary
// (W4 — multi-tenant scoping §⚡): a request for org A must never resolve
// an agent that authenticated under org B, even if A knows B's cluster_id.
//
// OSS-neutral by construction: an empty tenantID (single-tenant caller, OSS
// resolves every request to "default") OR an agent with no authenticated
// tenant (auth disabled — Identity nil or TenantID "") matches anything. So
// in a stock OSS install, where neither side carries a real tenant, behavior
// is identical to pre-guard. In EE every agent authenticates with a real
// TenantID and every request carries the caller's org, so the guard bites.
func agentMatchesTenant(a *Agent, tenantID string) bool {
	if tenantID == "" || a == nil || a.Identity == nil || a.Identity.TenantID == "" {
		return true
	}
	return a.Identity.TenantID == tenantID
}

// Get returns one connected agent for (tenant, cluster_id), or nil if
// none match. tenantID is the caller's org — see agentMatchesTenant
// (empty = OSS single-tenant, matches any). Multi-agent clusters: the
// choice is currently arbitrary (map iteration order). Used by callers
// who only need a registered agent reference (display, presence checks).
// For apiserver-proxy requests use GetProxyAgent — it filters by
// capability so a non-proxy-capable agent (e.g. the Mode C promread
// Deployment pod) doesn't get picked for a request it can't service.
func (r *AgentRegistry) Get(tenantID, clusterID string) *Agent {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, a := range r.agents[clusterID] {
		if agentMatchesTenant(a, tenantID) {
			return a
		}
	}
	return nil
}

// GetProxyAgent returns a connected agent for cluster_id that
// advertised the "kube-proxy" capability — i.e. one that can service
// apiserver-proxy round-trips dispatched by AgentProxyTransport. Falls
// back to an agent that declared NO capabilities at all, so pre-1.13
// agents (which predate capability declaration but DO serve proxy when
// the chart's RBAC tier permits it) keep working. Returns nil when no
// agent for this tenant can proxy.
//
// Discovered necessary in session 11-A re-validation (2026-05-27):
// after Fix #4 stopped the eviction loop, the DS pod (kube-proxy
// capable) and the Mode C promread Deployment pod (samples-only,
// NO kube-proxy) coexist in the registry. Get's arbitrary map
// iteration started returning the promread pod for kube_request
// dispatch ~half the time, breaking the apiserver-proxy connector
// with "cache sync timeout — cluster may be unreachable" because
// the promread pod ignores KubeProxyRequest messages.
func (r *AgentRegistry) GetProxyAgent(tenantID, clusterID string) *Agent {
	r.mu.RLock()
	defer r.mu.RUnlock()
	bucket := r.agents[clusterID]
	var fallback *Agent
	for _, a := range bucket {
		// Tenant guard first: an agent owned by another org is invisible
		// for both the kube-proxy pick AND the fallback, so a cross-org
		// cluster_id can never resolve a proxy target.
		if !agentMatchesTenant(a, tenantID) {
			continue
		}
		// Fallback candidates are agents that declared NOTHING — the pre-1.13
		// shape this fallback was written for. An agent that DID declare its
		// capabilities and left kube-proxy out has said, explicitly, that it
		// cannot proxy; picking it anyway means the KubeProxyRequest is ignored
		// by design and the caller blocks until its deadline.
		//
		// That is not hypothetical (finding #46, reproduced 2026-08-20): a Mode C
		// promread pod declares ["metrics"] and coexists with the DaemonSet. On an
		// API restart both register in the same millisecond; when the runtime spun
		// before the DaemonSet's Hello landed, this fell back to the promread pod,
		// the kube-system UID read sat for the full 15s timeout, and cluster_uids
		// was never written — so every VictoriaMetrics query for that cluster came
		// back empty. Metrics flowing in, Coverage bar dark, and only an API
		// restart cleared it. The two orgs on the same cluster with homogeneous
		// fleets resolved in half a second.
		if fallback == nil && len(a.Capabilities) == 0 {
			fallback = a
		}
		for _, c := range a.Capabilities {
			if c == "kube-proxy" {
				return a
			}
		}
	}
	return fallback
}

// GetByAgentID returns the agent with the exact (cluster_id, agent_id)
// pair, or nil — but only when it belongs to tenantID's org (see
// agentMatchesTenant; empty = OSS single-tenant, matches any). Used by
// admin handlers that want to address a specific node; the tenant guard
// keeps one org's admin from addressing another org's node.
func (r *AgentRegistry) GetByAgentID(tenantID, clusterID, agentID string) *Agent {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if bucket, ok := r.agents[clusterID]; ok {
		if a := bucket[agentID]; agentMatchesTenant(a, tenantID) {
			return a
		}
	}
	return nil
}

// Unregister removes the agent ONLY if its bucket slot still points at
// the same instance (pointer-equal). Protects against the race where:
//
//  1. node-A connects (Agent A1),
//  2. node-A reconnects (Agent A2 with same cluster_id + agent_id),
//     A2's Register evicts A1,
//  3. A1's handler exits and runs defer-Unregister.
//
// Without the equality check the stale Unregister would silently
// remove A2.
//
// Idempotent.
func (r *AgentRegistry) Unregister(a *Agent) {
	if a == nil {
		return
	}
	r.mu.Lock()
	bucket, ok := r.agents[a.ClusterID]
	if !ok {
		r.mu.Unlock()
		return
	}
	var removed bool
	if cur, ok := bucket[a.AgentID]; ok && cur == a {
		delete(bucket, a.AgentID)
		if len(bucket) == 0 {
			delete(r.agents, a.ClusterID)
			// The cluster's last agent just left: its connectors keep
			// serving their caches, which stop updating now.
			r.lost[a.ClusterID] = time.Now().UTC()
		}
		// Also clear the helloMeta cache for this slot — the
		// next Register from a brand-new connection will refresh.
		if mb, ok := r.helloMeta[a.ClusterID]; ok {
			delete(mb, a.AgentID)
			if len(mb) == 0 {
				delete(r.helloMeta, a.ClusterID)
			}
		}
		removed = true
	}
	store := r.store
	r.mu.Unlock()

	// Mark the persisted record as disconnected (don't delete — keep
	// it for forensics + cluster.Manager boot restore). Only fires
	// when we actually removed our entry from the live map; if the
	// pointer-equality check failed (stale Unregister from a previous
	// session — see comment above) we don't touch the store.
	if removed && store != nil {
		now := time.Now().UTC()
		// A shared store marks only this connection's record: another
		// replica may already hold the agent's new one (ConnectionDisconnecter).
		if cd, ok := store.(ConnectionDisconnecter); ok && !a.Connected.IsZero() {
			_, _ = cd.MarkConnectionDisconnected(a.ClusterID, a.AgentID, a.Connected, now)
		} else {
			_ = store.MarkDisconnected(a.ClusterID, a.AgentID, now)
		}
	}
}

// LiveKeys returns the (cluster_id, agent_id) of every agent connected to
// THIS replica — what a LivenessStore heartbeat refreshes.
func (r *AgentRegistry) LiveKeys() []AgentKey {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var out []AgentKey
	for _, bucket := range r.agents {
		for _, a := range bucket {
			out = append(out, AgentKey{ClusterID: a.ClusterID, AgentID: a.AgentID})
		}
	}
	return out
}

// List returns a snapshot of every connected agent across all clusters,
// sorted (cluster_id, agent_id) for stable test output.
func (r *AgentRegistry) List() []AgentSummary {
	r.mu.RLock()
	var out []AgentSummary
	for _, bucket := range r.agents {
		for _, a := range bucket {
			s := AgentSummary{
				ClusterID: a.ClusterID,
				AgentID:   a.AgentID,
				NodeName:  a.NodeName,
				Connected: a.Connected,
			}
			if a.Identity != nil {
				s.TenantID = a.Identity.TenantID
				s.AuthMode = string(a.Identity.Mode)
			}
			out = append(out, s)
		}
	}
	r.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool {
		if out[i].ClusterID != out[j].ClusterID {
			return out[i].ClusterID < out[j].ClusterID
		}
		return out[i].AgentID < out[j].AgentID
	})
	return out
}

// Count returns the total number of currently connected agents
// across all clusters.
func (r *AgentRegistry) Count() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	n := 0
	for _, bucket := range r.agents {
		n += len(bucket)
	}
	return n
}

// HasProxyCapableAgent reports whether ANY live agent of this cluster (within
// tenantID's org) advertises the kube-proxy capability.
//
// "Can this cluster be proxied" is a property of the CLUSTER — the union over
// its live agents — while kube-proxy is advertised per AGENT. A DaemonSet puts
// one agent on every node, and a Mode C (promread) Deployment adds one more that
// carries no kube-proxy at all; deciding the cluster's mode from whichever agent
// happened to register last let that single capability-less pod demote a fully
// proxy-capable cluster (finding #41, production 2026-08-19).
//
// Deliberately NOT GetProxyAgent() != nil: that helper falls back to any agent
// of the cluster when none is proxy-capable, which is right for picking a target
// but would answer "yes" here for a purely metrics-only cluster.
func (r *AgentRegistry) HasProxyCapableAgent(tenantID, clusterID string) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, a := range r.agents[clusterID] {
		if !agentMatchesTenant(a, tenantID) {
			continue
		}
		for _, c := range a.Capabilities {
			if c == "kube-proxy" {
				return true
			}
		}
	}
	return false
}

// AgentVersions returns the versions the cluster's live agents declared in
// their Hello, one per agent, empty ones left out. Feeds the «agent out of
// date» notice (agentversion.Evaluate).
func (r *AgentRegistry) AgentVersions(clusterID string) []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var out []string
	for id := range r.agents[clusterID] {
		if v := r.helloMeta[clusterID][id].AgentVersion; v != "" {
			out = append(out, v)
		}
	}
	return out
}

// CountByCluster returns the number of agents connected for the given
// cluster_id. 0 when no bucket exists.
func (r *AgentRegistry) CountByCluster(clusterID string) int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.agents[clusterID])
}

// LostSince reports whether clusterID has no agent connected right now and,
// when this process saw it leave, the moment its last agent did. That moment
// is when a connector reached through the agent stopped seeing the cluster:
// its informer caches keep answering with the state of then. The time is zero
// when the loss was not witnessed here.
//
// Lost is all KubeBolt knows. Whether the agent, its node or the network went
// down cannot be told from this side of the channel; with a single node, the
// agent goes down with it.
func (r *AgentRegistry) LostSince(clusterID string) (time.Time, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if len(r.agents[clusterID]) > 0 {
		return time.Time{}, false
	}
	return r.lost[clusterID], true
}

// LastSeenByCluster returns the most-recent LastSeen timestamp across all
// durable agent records, keyed by cluster_id. Used by the cluster list to show
// "last seen …" on a disconnected agent-proxy cluster (a live one renders "Live"
// and never reads this). Nil when no durable store is wired.
func (r *AgentRegistry) LastSeenByCluster() map[string]time.Time {
	r.mu.RLock()
	store := r.store
	r.mu.RUnlock()
	if store == nil {
		return nil
	}
	recs, err := store.List()
	if err != nil {
		return nil
	}
	out := make(map[string]time.Time, len(recs))
	for _, rec := range recs {
		if rec.LastSeen.After(out[rec.ClusterID]) {
			out[rec.ClusterID] = rec.LastSeen
		}
	}
	return out
}
