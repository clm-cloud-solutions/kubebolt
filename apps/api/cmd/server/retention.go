package main

import (
	"context"
	"log/slog"
	"os"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/copilot"
	"github.com/kubebolt/kubebolt/apps/api/internal/opsmetrics"
)

// History retention — one hourly pass, per org, over every table that
// accumulates without bound.
//
// It is per-ORG rather than one global sweep because the stores' delete verbs
// are org-scoped by contract (audit.Store, insights.InsightStore,
// copilot.ConversationStore all expose PruneOrg): the EE build runs these
// stores on Postgres under row-level security, where a DELETE issued with no
// org matches ZERO rows and reports success — the previous per-store tickers
// did exactly that and had therefore never pruned anything there. Sharing the
// per-org shape keeps this file and the stores identical across editions; in
// OSS there is exactly one org and the loop runs once.
//
// The WINDOWS are where the editions differ. EE resolves each org's window
// from its plan (with a post-downgrade grace); OSS has no plans, so every org
// gets the operator-configured horizons below, read from the environment on
// every pass so a change is picked up without a code edit.
//
// Cost is trivial: N orgs × 3 deletes, once an hour, off the request path.
const retentionInterval = 1 * time.Hour

// retentionStartDelay is how long after boot the FIRST pass runs. It exists
// because a ticker-only job never fires on a process that restarts more often
// than its interval — a crash-looping or frequently-redeployed API would carry
// an hourly ticker it never reaches, and retention would silently never happen
// again. Short enough to be observable when validating, late enough to stay out
// of the way of everything else coming up at boot. Var, not const, so a test can
// shrink it.
var retentionStartDelay = 1 * time.Minute

// The deps are the narrowest interfaces this job actually uses, not the full
// stores. Retention needs three verbs, and depending on three verbs is what
// makes a pass testable without standing up the persistence engines.
type orgLister interface {
	ListTenants() ([]auth.Tenant, error)
}

type orgPruner interface {
	PruneOrg(orgID string, before time.Time) (int, error)
}

// refreshTokenPruner removes lapsed sign-in sessions. Refresh tokens are
// keyed by user, not org, so this runs once per pass.
type refreshTokenPruner interface {
	PruneExpiredRefreshTokens(ctx context.Context, before time.Time) (int, error)
}

type orgEventPruner interface {
	PruneEventsOrg(orgID string, before time.Time) (int, error)
}

// clusterScopedFindings / clusterScopedEvents are the two verbs the ORPHAN
// sweep needs: list the distinct clusters a store holds for an org, delete one
// cluster's rows wholesale. Satisfied by both findings store engines.
type clusterScopedFindings interface {
	ClusterIDs(tenantID string) ([]string, error)
	DeleteCluster(tenantID, clusterID string) (int, error)
}

type clusterScopedEvents interface {
	EventClusterIDs(tenantID string) ([]string, error)
	DeleteEventsCluster(tenantID, clusterID string) (int, error)
}

// retentionJob measures each pass for Administration › System › Health; set by
// startRetention, nil (measuring nothing) when a test calls a pass directly.
var retentionJob *opsmetrics.Job

type retentionDeps struct {
	tenants       orgLister
	insights      orgPruner
	findings      orgPruner
	events        orgEventPruner
	audit         orgPruner
	conversations orgPruner
	// feedback holds the 👍/👎 on Kobi's answers, a 👎's comment included: the
	// user's words, kept as long as the transcripts they rate.
	feedback orgPruner
	// plans holds Kobi Plans. They follow their own horizon
	// (KUBEBOLT_KOBI_PLANS_RETENTION_HORIZON, decision P13), not the plan
	// band: a plan is deleted with every version a fixed time after its last
	// update, like the audit trail.
	plans orgPruner
	// notifications holds the personal notifications bell. Its own horizon
	// (KUBEBOLT_NOTIFICATIONS_RETENTION_HORIZON, 30 days), not the plan band:
	// a notice is a pointer to something, and the something keeps its own
	// history.
	notifications orgPruner
	// Orphan sweep (in-vivo 2026-09-15): security data whose cluster is no
	// longer REGISTERED in the org. The sweeper can never resolve it (no
	// connector) and PruneOrg never touches actives, so without this a
	// cluster deleted from the tenant leaves immortal findings. registered
	// answers the org's KEEP set (uids + context names); ok=false means the
	// registry is unreadable and the sweep must skip — over-keeping is safe,
	// over-deleting is not. Independent of the plan window on purpose:
	// membership, not age.
	findingsClusters clusterScopedFindings
	eventClusters    clusterScopedEvents
	registered       func(orgID string) (map[string]struct{}, bool)
	// episodes prunes insight episodes + transitions (2.1.0). The store only
	// ever deletes NON-firing episodes — an old active episode is a live
	// problem, not garbage — so the cutoff here bounds history, never
	// detection. Nil when the lifecycle store is not wired.
	episodes orgPruner
	// refreshTokens drops refresh tokens past their expiry. Every sign-in
	// writes one and only logout or a password change removed them, so a
	// session that simply lapsed stayed forever. Nil when auth is off.
	refreshTokens refreshTokenPruner
}

// envHorizon reads a Go duration from env, falling back to def when unset,
// unparsable or non-positive.
func envHorizon(name string, def time.Duration) time.Duration {
	if v := os.Getenv(name); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
	}
	return def
}

// kobiPlansRetentionHorizon is how long a Kobi Plan is kept after its last
// update (P13). Default 90 days; a bad or non-positive value keeps the default.
func kobiPlansRetentionHorizon() time.Duration {
	return envHorizon("KUBEBOLT_KOBI_PLANS_RETENTION_HORIZON", 90*24*time.Hour)
}

// notificationsRetentionHorizon is how long a notice of the bell is kept
// after its last update. Default 30 days; a bad or non-positive value keeps
// the default.
func notificationsRetentionHorizon() time.Duration {
	return envHorizon("KUBEBOLT_NOTIFICATIONS_RETENTION_HORIZON", 30*24*time.Hour)
}

// auditRetentionHorizon is how long the mutation trail is kept.
//
// It is deliberately independent of the other windows. Everything else this
// pass deletes is observability data; the audit trail answers "who changed
// what", which is a compliance record about the account. 90 days is long
// enough for a quarter of history without unbounded growth.
func auditRetentionHorizon() time.Duration {
	return envHorizon("KUBEBOLT_AUDIT_RETENTION_HORIZON", 90*24*time.Hour)
}

// insightsRetentionHorizon bounds RESOLVED insights (active ones never expire).
// The same knob the standalone ticker read since Sprint 0, so an operator who
// set it keeps exactly the behaviour they configured.
func insightsRetentionHorizon() time.Duration {
	return envHorizon("KUBEBOLT_INSIGHTS_RETENTION_HORIZON", 7*24*time.Hour)
}

// findingsRetentionHorizon bounds security findings and runtime events (the
// stores arrive with the Security pillar; the knob is declared with the pass
// so the operator learns about all three windows in one place).
func findingsRetentionHorizon() time.Duration {
	return envHorizon("KUBEBOLT_FINDINGS_RETENTION_HORIZON", 30*24*time.Hour)
}

// conversationTenants is every tenant key an org's Kobi transcripts and
// ratings may be stored under: its id, and — on a single-tenant install, for
// the auto-seeded default org — the name the chat handlers key them by
// (copilot.DefaultConversationTenant, which is also what auth.ContextTenantID
// answers there). The org list carries the default org by its generated id, so
// with the id alone the hourly pass never matched a transcript, and a
// self-hosted install kept every conversation and every 👎 comment forever.
func conversationTenants(org auth.Tenant) []string {
	keys := []string{org.ID}
	if !auth.MultiTenantEnabled && org.Name == auth.DefaultTenantName && org.ID != copilot.DefaultConversationTenant {
		keys = append(keys, copilot.DefaultConversationTenant)
	}
	return keys
}

// conversationsRetentionHorizon bounds Kobi transcripts — the highest-PII
// store in the product. Same env the conversation store has always read; the
// horizon simply moved from "on write, only for users who keep chatting" to
// this pass, so a user who stops talking to Kobi still expires.
func conversationsRetentionHorizon() time.Duration {
	return envHorizon("KUBEBOLT_COPILOT_CONVERSATION_RETENTION_HORIZON", copilot.DefaultConversationRetention)
}

// startRetention launches the hourly pass. Returns immediately; the goroutine
// stops when ctx is cancelled. A nil tenant store (auth disabled) means there is
// no org list to iterate and nothing runs.
//
// The returned channel closes when the loop has exited: cancelling ctx stops
// new passes but does not wait for one in flight, so a caller that must not
// overlap with a pass (a test that changes package state next) waits on it.
func startRetention(ctx context.Context, d retentionDeps) <-chan struct{} {
	done := make(chan struct{})
	if d.tenants == nil {
		close(done)
		return done
	}
	retentionJob = opsmetrics.NewJob("retention", retentionInterval)
	go func() {
		defer close(done)
		first := time.NewTimer(retentionStartDelay)
		defer first.Stop()
		select {
		case <-ctx.Done():
			return
		case <-first.C:
			runRetentionPass(d, time.Now().UTC())
		}
		ticker := time.NewTicker(retentionInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				runRetentionPass(d, time.Now().UTC())
			}
		}
	}()
	return done
}

// runRetentionPass is the body of one tick, split out so a test can call it
// directly without waiting an hour.
func runRetentionPass(d retentionDeps, now time.Time) {
	// A pass where any prune failed is a failed run: the rows it should have
	// removed are still there.
	run := retentionJob.Start()
	defer run.End()
	failed := 0
	warn := func(msg string, args ...any) {
		failed++
		slog.Warn(msg, args...)
	}
	// Not per org, and before the org listing so a listing failure does not
	// skip it.
	refreshPruned := 0
	if d.refreshTokens != nil {
		n, err := d.refreshTokens.PruneExpiredRefreshTokens(context.Background(), now)
		if err != nil {
			warn("retention: refresh tokens prune failed", slog.String("error", err.Error()))
		} else {
			refreshPruned = n
		}
	}
	orgs, err := d.tenants.ListTenants()
	if err != nil {
		warn("retention: cannot list orgs", slog.String("error", err.Error()))
		return
	}
	var totalInsights, totalFindings, totalEvents, totalAudit, totalConversations, totalFeedback, totalPlans, totalNotifications, totalEpisodes, totalOrphans int
	auditCutoff := now.Add(-auditRetentionHorizon())
	plansCutoff := now.Add(-kobiPlansRetentionHorizon())
	notificationsCutoff := now.Add(-notificationsRetentionHorizon())
	insightsCutoff := now.Add(-insightsRetentionHorizon())
	findingsCutoff := now.Add(-findingsRetentionHorizon())
	conversationsCutoff := now.Add(-conversationsRetentionHorizon())
	for _, org := range orgs {
		// The bell, keyed by the org the request resolves
		// (auth.ContextTenantID), which is the default org's name on a
		// single-org install: conversationTenants prunes under both keys.
		if d.notifications != nil {
			for _, key := range conversationTenants(org) {
				if n, err := d.notifications.PruneOrg(key, notificationsCutoff); err != nil {
					warn("retention: notifications prune failed",
						slog.String("org", key), slog.String("error", err.Error()))
				} else {
					totalNotifications += n
				}
			}
		}
		// Kobi Plans follow their own horizon, like the audit trail. Keyed like
		// the conversations they come from (conversationTenants).
		if d.plans != nil {
			for _, key := range conversationTenants(org) {
				if n, err := d.plans.PruneOrg(key, plansCutoff); err != nil {
					warn("retention: kobi plans prune failed",
						slog.String("org", key), slog.String("error", err.Error()))
				} else {
					totalPlans += n
				}
			}
		}
		if d.audit != nil {
			if n, err := d.audit.PruneOrg(org.ID, auditCutoff); err != nil {
				warn("retention: audit prune failed",
					slog.String("org", org.ID), slog.String("error", err.Error()))
			} else {
				totalAudit += n
			}
		}

		totalOrphans += sweepSecurityOrphans(d, org.ID)
		if d.insights != nil {
			if n, err := d.insights.PruneOrg(org.ID, insightsCutoff); err != nil {
				warn("retention: insights prune failed",
					slog.String("org", org.ID), slog.String("error", err.Error()))
			} else {
				totalInsights += n
			}
		}
		if d.episodes != nil {
			if n, err := d.episodes.PruneOrg(org.ID, findingsCutoff); err != nil {
				warn("retention: episodes prune failed",
					slog.String("org", org.ID), slog.String("error", err.Error()))
			} else {
				totalEpisodes += n
			}
		}
		if d.findings != nil {
			if n, err := d.findings.PruneOrg(org.ID, findingsCutoff); err != nil {
				warn("retention: findings prune failed",
					slog.String("org", org.ID), slog.String("error", err.Error()))
			} else {
				totalFindings += n
			}
		}
		if d.events != nil {
			if n, err := d.events.PruneEventsOrg(org.ID, findingsCutoff); err != nil {
				warn("retention: runtime-events prune failed",
					slog.String("org", org.ID), slog.String("error", err.Error()))
			} else {
				totalEvents += n
			}
		}
		for _, key := range conversationTenants(org) {
			if d.conversations != nil {
				if n, err := d.conversations.PruneOrg(key, conversationsCutoff); err != nil {
					warn("retention: conversations prune failed",
						slog.String("org", key), slog.String("error", err.Error()))
				} else {
					totalConversations += n
				}
			}
			if d.feedback != nil {
				if n, err := d.feedback.PruneOrg(key, conversationsCutoff); err != nil {
					warn("retention: copilot feedback prune failed",
						slog.String("org", key), slog.String("error", err.Error()))
				} else {
					totalFeedback += n
				}
			}
		}
	}
	// Logged on EVERY pass, including the all-zero one. A retention job that
	// only speaks up when it deletes something cannot be distinguished from one
	// that is broken.
	slog.Info("retention pass",
		slog.Int("orgs", len(orgs)),
		slog.Int("insights_pruned", totalInsights),
		slog.Int("episodes_pruned", totalEpisodes),
		slog.Int("findings_pruned", totalFindings),
		slog.Int("security_orphans_removed", totalOrphans),
		slog.Int("runtime_events_pruned", totalEvents),
		slog.Int("audit_records_pruned", totalAudit),
		slog.Int("conversations_pruned", totalConversations),
		slog.Int("copilot_feedback_pruned", totalFeedback),
		slog.Int("kobi_plans_pruned", totalPlans),
		slog.Int("notifications_pruned", totalNotifications),
		slog.Int("expired_refresh_tokens_pruned", refreshPruned),
	)
	if failed == 0 {
		run.OK()
	}
}

// sweepSecurityOrphans deletes one org's findings + runtime events stored
// under clusters that are registered NOWHERE in the org — removed from the
// tenant before the delete cascade existed, or misattributed by the pre-2.0.3
// silent drop (finding #32). Registered-but-disconnected clusters keep their
// registry rows, so their history is untouched: the rule is membership, never
// liveness. Returns rows removed.
func sweepSecurityOrphans(d retentionDeps, orgID string) int {
	if d.registered == nil || (d.findingsClusters == nil && d.eventClusters == nil) {
		return 0
	}
	keep, ok := d.registered(orgID)
	if !ok {
		slog.Warn("retention: orphan sweep skipped — cluster registry unreadable",
			slog.String("org", orgID))
		return 0
	}
	removed := 0
	if d.findingsClusters != nil {
		ids, err := d.findingsClusters.ClusterIDs(orgID)
		if err != nil {
			slog.Warn("retention: orphan sweep cannot list finding clusters",
				slog.String("org", orgID), slog.String("error", err.Error()))
		} else {
			for _, id := range ids {
				if _, registered := keep[id]; registered || id == "" {
					continue
				}
				n, err := d.findingsClusters.DeleteCluster(orgID, id)
				if err != nil {
					slog.Warn("retention: orphan findings delete failed",
						slog.String("org", orgID), slog.String("cluster", id), slog.String("error", err.Error()))
					continue
				}
				removed += n
				slog.Info("retention: orphan cluster findings removed",
					slog.String("org", orgID), slog.String("cluster", id), slog.Int("count", n))
			}
		}
	}
	if d.eventClusters != nil {
		ids, err := d.eventClusters.EventClusterIDs(orgID)
		if err != nil {
			slog.Warn("retention: orphan sweep cannot list event clusters",
				slog.String("org", orgID), slog.String("error", err.Error()))
		} else {
			for _, id := range ids {
				if _, registered := keep[id]; registered || id == "" {
					continue
				}
				n, err := d.eventClusters.DeleteEventsCluster(orgID, id)
				if err != nil {
					slog.Warn("retention: orphan runtime-events delete failed",
						slog.String("org", orgID), slog.String("cluster", id), slog.String("error", err.Error()))
					continue
				}
				removed += n
				slog.Info("retention: orphan cluster runtime events removed",
					slog.String("org", orgID), slog.String("cluster", id), slog.Int("count", n))
			}
		}
	}
	return removed
}
