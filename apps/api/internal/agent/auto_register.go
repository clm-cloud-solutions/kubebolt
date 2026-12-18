package agent

import (
	"log/slog"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/agent/channel"
)

// demotionGraceWindow is how long a capability-less agent waits before it
// demotes a cluster that is agent-proxy right now (finding #71). After an API
// restart every agent of a cluster reconnects in the same instant; the
// proxy-capable ones are mid-handshake (maybeAutoRegisterCluster runs BEFORE
// registry.Register, server.go), so a promread pod can see "no proxy-capable
// agent" and demote the cluster the DaemonSet agents just registered. Waiting
// out the burst, then re-checking, keeps the last word with the settled state
// instead of with whichever agent happened to write last.
var demotionGraceWindow = 30 * time.Second

// scheduleAfter runs fn after d. A package seam so the finding #71 tests can
// drive the deferred re-check deterministically instead of sleeping on a timer.
var scheduleAfter = func(d time.Duration, fn func()) { time.AfterFunc(d, fn) }

// ClusterRegistrar is the subset of cluster.Manager that the Channel
// handler needs to expose agent-proxy clusters. Defined here, not in
// the cluster package, to keep the import direction one-way: agent
// → channel → (nothing further). Defining the interface in the
// consumer's package is the standard Go workaround for what would
// otherwise be a cycle (apps/api/internal/cluster already imports
// apps/api/internal/agent/channel for the AgentRegistry / Transport).
//
// The cluster.Manager satisfies this implicitly via its
// AddAgentProxyCluster / RemoveAgentProxyCluster methods (commit 6).
type ClusterRegistrar interface {
	// AddAgentProxyCluster registers cluster_id as reachable via the
	// agent-proxy transport. Returns the contextName under which the
	// cluster is exposed in the manager's listing.
	AddAgentProxyCluster(clusterID, displayName string) (string, error)
	// The two demotions register cluster_id as a metrics-only cluster (the agent
	// ships metrics but advertises no kube-proxy, so there is no connector),
	// surfaced in ListClusters flagged Mode="metrics-only". Each re-checks its
	// condition and writes under ONE lock — a bare add, checked by the caller
	// first, was the check-then-act finding #71 left:
	//   - AddMetricsOnlyClusterUnlessProxy: a first registration; false when the
	//     cluster is agent-proxy at that instant.
	//   - DemoteRegisteredCluster: the grace window's deferred demotion; false
	//     when the cluster is no longer registered (deleted during the window).
	AddMetricsOnlyClusterUnlessProxy(clusterID, displayName string) (bool, error)
	DemoteRegisteredCluster(clusterID, displayName string) (bool, error)
	// RemoveAgentProxyCluster removes the agent-proxy registration.
	// Idempotent — a no-op if cluster_id wasn't registered.
	RemoveAgentProxyCluster(clusterID string)
	// IsAgentProxyCluster reports whether clusterID is agent-proxy RIGHT NOW —
	// the identity context exists (registered agent-proxy by boot restore or a
	// live kube-proxy agent) and it is not flagged metrics-only. A capability-less
	// agent consults it to tell a genuine first registration of a metrics-only
	// cluster (demote at once) from a demotion of a cluster that is agent-proxy at
	// this instant (defer and re-check — finding #71's reconnect race).
	IsAgentProxyCluster(clusterID string) bool
}

// IsSelfCluster reports whether clusterID is the same cluster the
// backend itself runs in.
//
// selfClusterID is the backend's own kube-system namespace UID, as
// discovered by DiscoverClusterID at boot. Empty when the backend
// isn't running in a Kubernetes cluster (e.g. dev runs with
// kubeconfig-on-disk, or in-cluster discovery failed): the function
// returns false unconditionally — the self-skip is gated off and
// callers proceed with their normal registration logic.
//
// When non-empty AND clusterID matches, the function returns true.
// Callers MUST skip registering an agent-proxy cluster in that
// scenario: the cluster is already exposed via the in-cluster
// kubeconfig context, so a second registration would surface the
// cluster TWICE in the UI selector. This is the topology of an
// operator installing both the backend and an agent in the same
// single cluster — the obvious happy-path of OSS self-hosted.
//
// Lives in a shared helper so the rule is pinned ONCE for every
// site that calls into the cluster manager's AddAgentProxyCluster:
//   - live-connect path: maybeAutoRegisterCluster (below)
//   - boot-time restore path: cmd/server/main.go boot loop that
//     replays persisted AgentRecord entries.
//
// Both sites must use this helper. cluster-validation BUG-2 (the
// live path) and BUG-3 (the boot path) are the same conceptual
// bug applied to different call sites — the helper exists so a
// future third caller can't accidentally regress the contract.
func IsSelfCluster(clusterID, selfClusterID string) bool {
	return selfClusterID != "" && clusterID == selfClusterID
}

// UnknownClusterID is the cluster_id of an agent that does not know which
// cluster it runs in. Agents up to 1.4.11 report it when they cannot read the
// kube-system namespace UID during their first 30 seconds, and keep it until
// the pod restarts; resolveAgentID returns it when neither the identity nor the
// Hello names a cluster.
//
// It is not a cluster. Every agent that started before its node could reach
// the apiserver reports the same value, whatever cluster it runs in.
// Registering it showed a node added to a cluster as a second cluster under the
// real one's name, and two clusters would share it. The Channel handler
// refuses such an agent (agentClusterUnknown), and no registration path
// registers it (IsUnknownClusterID).
const UnknownClusterID = "local"

// IsUnknownClusterID reports whether clusterID names no cluster: empty, or
// UnknownClusterID. Every site that registers a cluster from an agent's
// cluster_id checks it: the live path (maybeAutoRegisterCluster) and the boot
// restore of persisted agent records (cmd/server/main.go).
func IsUnknownClusterID(clusterID string) bool {
	return clusterID == "" || clusterID == UnknownClusterID
}

// maybeAutoRegisterCluster registers clusterID with the manager when
// auto-register is enabled AND the agent advertises the kube-proxy
// capability AND a registrar is wired AND the agent's cluster_id is
// NOT the backend's own cluster (which is already exposed via the
// in-cluster kubeconfig context). The decision lives in one place so
// the Channel handler stays small and the rule is easy to pin in
// tests.
//
// Returns true when the cluster was registered. The registration is
// durable: nothing removes it when the agent disconnects (see server.go).
func maybeAutoRegisterCluster(reg ClusterRegistrar, registry *channel.AgentRegistry, autoRegister bool, clusterID, displayName string, capabilities []string, selfClusterID string) bool {
	if reg == nil || !autoRegister {
		return false
	}
	if IsUnknownClusterID(clusterID) {
		// Channel refuses such an agent before it gets here; this guard keeps the
		// rule in the function every live registration goes through.
		slog.Warn("auto-register skipped: the agent does not know which cluster it runs in",
			slog.String("cluster_id", clusterID),
		)
		return false
	}
	if IsSelfCluster(clusterID, selfClusterID) {
		// Agent reports the backend's own cluster — already exposed
		// via the in-cluster context. Skip to avoid the duplicate
		// row in the UI cluster selector that operators surfaced in
		// cluster-validation BUG-2 (post-rc.2 retest, when Bug-1's
		// cluster_hint fix made the duplication visually obvious).
		slog.Debug("auto-register skipped: agent reports backend's own cluster_id (already in-cluster)",
			slog.String("cluster_id", clusterID),
		)
		return false
	}
	if registry == nil {
		// The registrar requires a wired registry on the manager side
		// (SetAgentRegistry), but defensively skip rather than panic.
		slog.Warn("auto-register skipped: agent registry not wired into manager",
			slog.String("cluster_id", clusterID),
		)
		return false
	}
	if !hasCapability(capabilities, "kube-proxy") {
		// A capability-less agent only speaks for ITSELF. The cluster's mode is the
		// union over its live agents, so a cluster that still has a proxy-capable
		// agent must NOT be demoted just because this one cannot proxy.
		//
		// Finding #41 (production, 2026-08-19): an EKS cluster ran five DaemonSet
		// agents with kube-proxy plus one Mode C (promread) Deployment pod without it.
		// The promread pod registered one second after the DaemonSet and its
		// AddMetricsOnlyCluster deleted the agent-proxy context mapping, which made
		// ClusterIDForContext return "" and every request 403 with "you do not have
		// access to this cluster" — an authorization error for a routing failure, on a
		// cluster whose owner was an org admin AND in the owning team.
		//
		// The check is safe against ordering: maybeAutoRegisterCluster runs BEFORE
		// registry.Register (server.go), so the agent handling this Hello is not yet in
		// the bucket and cannot vote for itself. A genuinely metrics-only cluster sees
		// an empty bucket on its first agent and demotes correctly; if a promread pod
		// happens to register first, the next proxy-capable agent promotes the cluster
		// back — AddAgentProxyCluster already clears the metrics-only entry.
		//
		// OSS is single-tenant: an empty tenant matches any live agent of the
		// cluster (the EE build passes the owning org so two orgs monitoring the
		// same physical cluster cannot vote for each other).
		if registry.HasProxyCapableAgent("", clusterID) {
			slog.Info("auto-register: keeping cluster agent-proxy — another live agent has kube-proxy",
				slog.String("cluster_id", clusterID),
				slog.String("display_name", displayName),
			)
			return false
		}
		// No proxy-capable agent is LIVE in the registry right now — but that read is
		// not the whole truth on a reconnect burst. Finding #71 (production,
		// 2026-11-06): after an API restart every agent of a cluster reconnects in the
		// same instant. maybeAutoRegisterCluster runs BEFORE registry.Register
		// (server.go), so the DaemonSet agents are between those two steps — already
		// calling AddAgentProxyCluster, not yet in the registry bucket. A promread pod
		// asking HasProxyCapableAgent here gets "no", then its AddMetricsOnlyCluster
		// lands AFTER the DaemonSet's registrations and wins. #41's promise that "the
		// next proxy-capable agent promotes it back" never comes, because the demotion
		// was last and no proxy-capable agent is left to register — the cluster stays
		// monitored-only until a DaemonSet agent reconnects for some other reason.
		//
		// So tell the two cases apart by the cluster's state right now, not by the racy
		// registry read:
		// deferDemotion lets the burst settle, then re-checks: it demotes only if there
		// is STILL no proxy-capable agent and the cluster is still registered — the
		// operator may have deleted it during the window, and the timer must not
		// bring it back. A proxy-capable agent arriving during the window cancels it.
		deferDemotion := func() {
			scheduleAfter(demotionGraceWindow, func() {
				if registry.HasProxyCapableAgent("", clusterID) {
					slog.Info("auto-register: demotion cancelled — a proxy-capable agent registered during the grace window",
						slog.String("cluster_id", clusterID),
						slog.String("display_name", displayName),
					)
					return
				}
				demoted, err := reg.DemoteRegisteredCluster(clusterID, displayName)
				if err != nil {
					slog.Warn("auto-register metrics-only cluster failed (after grace)",
						slog.String("cluster_id", clusterID),
						slog.String("error", err.Error()),
					)
					return
				}
				if !demoted {
					slog.Info("auto-register: demotion dropped — the cluster was removed during the grace window",
						slog.String("cluster_id", clusterID),
					)
					return
				}
				slog.Warn("cluster registered as metrics-only after grace — no live agent advertises kube-proxy; resource views are unavailable",
					slog.String("cluster_id", clusterID),
					slog.String("display_name", displayName),
				)
			})
		}
		if reg.IsAgentProxyCluster(clusterID) {
			// The cluster is agent-proxy at this instant (boot restore, or a DaemonSet
			// agent that registered earlier in this same burst). Demoting now would be
			// the check-then-act race: defer.
			deferDemotion()
			return false
		}
		// The cluster was never agent-proxy (a genuine metrics-only install, or a
		// promread-only cluster). Surface it monitored-only at once so it is visible
		// immediately — there is no agent-proxy view to lose, and a later proxy-capable
		// agent promotes it (AddAgentProxyCluster clears the metrics-only entry). Its
		// metrics reach VM independently of the proxy, so it gets a switchable,
		// connector-less entry in the selector — the UI shows the metrics dashboards and
		// degrades the resource views.
		added, err := reg.AddMetricsOnlyClusterUnlessProxy(clusterID, displayName)
		if err != nil {
			slog.Warn("auto-register metrics-only cluster failed",
				slog.String("cluster_id", clusterID),
				slog.String("error", err.Error()),
			)
			return false
		}
		if !added {
			// A proxy-capable agent's registration made the cluster agent-proxy between
			// the look above and the write (both start together on a fresh install):
			// the deferred path's case after all.
			deferDemotion()
			return false
		}
		// WARN, not INFO: this is a state change that removes every resource view for
		// the cluster. It read like routine registration in the log that took 95
		// minutes to diagnose in finding #41.
		slog.Warn("cluster registered as metrics-only — no live agent advertises kube-proxy; resource views are unavailable",
			slog.String("cluster_id", clusterID),
			slog.String("display_name", displayName),
		)
		return true
	}
	contextName, err := reg.AddAgentProxyCluster(clusterID, displayName)
	if err != nil {
		slog.Warn("auto-register agent-proxy cluster failed",
			slog.String("cluster_id", clusterID),
			slog.String("error", err.Error()),
		)
		return false
	}
	slog.Info("auto-registered agent-proxy cluster",
		slog.String("cluster_id", clusterID),
		slog.String("context", contextName),
		slog.String("display_name", displayName),
	)
	return true
}

// NOTE: there is intentionally no auto-unregister-on-disconnect. Agent-proxy
// cluster registrations are durable — a cluster stays listed even when every
// agent for it is offline, and only an explicit operator delete (via
// RemoveAgentProxyCluster) removes it. See the rationale at the
// maybeAutoRegisterCluster call site in server.go.

func hasCapability(caps []string, want string) bool {
	for _, c := range caps {
		if c == want {
			return true
		}
	}
	return false
}
