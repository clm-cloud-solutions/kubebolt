package api

import (
	"context"
	"log/slog"
	"strings"

	"github.com/kubebolt/kubebolt/apps/api/internal/kobiplan"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

// What a verification pass of a Kobi Plan tells its author in the bell (the
// sweep and «Verify now» both go through verifyPlan):
//
//   - a step fails its checks for the first time → plan_check_failed, which
//     asks for action (roll it back from the plan);
//   - the plan becomes verified → plan_verified, the same notice, informative.
//
// One notice per plan (plan:<id>): the verified update takes over a failed
// one without marking it unread again. A step that keeps failing on later
// passes adds nothing.

// planPassStart is what planBellMessage needs from a plan before a pass:
// Verify edits the steps in place, so a copy of the plan would change with it.
type planPassStart struct {
	status kobiplan.Status
	failed map[string]bool // steps whose last checks failed
}

func planPassStartOf(p kobiplan.Plan) planPassStart {
	st := planPassStart{status: p.Status, failed: map[string]bool{}}
	for _, s := range p.Steps {
		if r := s.Verification.Result; r != nil && !r.Passed {
			st.failed[s.ID] = true
		}
	}
	return st
}

// planBellMessage is the notice a pass from before to after calls for, if
// any.
func planBellMessage(before planPassStart, after kobiplan.Plan) (usernotify.Message, bool) {
	failedBefore := before.failed
	link := "/plans/" + after.ID
	for _, s := range after.Steps {
		r := s.Verification.Result
		if r == nil || r.Passed || failedBefore[s.ID] {
			continue
		}
		body := planName(after) + ": " + s.Target.Name + " failed its checks"
		if d := strings.TrimSpace(r.Detail); d != "" {
			body += " (" + d + ")"
		}
		body += ". Roll it back from the plan."
		return usernotify.Message{
			Kind: usernotify.KindPlanCheckFailed, NeedsAction: true,
			DedupeKey: "plan:" + after.ID, ClusterID: after.ClusterID,
			Title: "A plan you exported needs a look", Body: body, Link: link,
		}, true
	}
	if before.status != kobiplan.StatusVerified && after.Status == kobiplan.StatusVerified {
		return usernotify.Message{
			Kind:      usernotify.KindPlanVerified,
			DedupeKey: "plan:" + after.ID, ClusterID: after.ClusterID,
			Title: "Plan verified: " + planName(after),
			Body:  "Every applied step passed its checks.",
			Link:  link,
		}, true
	}
	return usernotify.Message{}, false
}

func planName(p kobiplan.Plan) string {
	if t := strings.TrimSpace(p.Title); t != "" {
		return t
	}
	return "Kobi Plan"
}

// notifyPlanPass sends what planBellMessage decided to the plan's author, or
// to the cluster's team when nobody made it (an Autopilot plan).
func (h *handlers) notifyPlanPass(ctx context.Context, tenant string, before planPassStart, after kobiplan.Plan) {
	msg, ok := planBellMessage(before, after)
	if !ok {
		return
	}
	n := userNotifier()
	if n == nil {
		return
	}
	msg.ClusterName = h.clusterDisplayName(tenant, after.ClusterID)
	to := usernotify.Recipients{UserID: after.Source.UserID}
	if to.UserID == "" {
		to = usernotify.Recipients{ClusterTeam: true}
	}
	if _, err := n.Notify(ctx, tenant, to, msg); err != nil {
		slog.Warn("bell: plan notice failed",
			slog.String("plan", after.ID), slog.String("kind", string(msg.Kind)), slog.String("error", err.Error()))
	}
}

// clusterDisplayName is the name a notice gives a cluster known by its id, or
// "" when there is none. An agent-proxy cluster is keyed `agent:<cluster_id>`;
// a kubeconfig context is found through the live map, and its own name is a
// fair label when nobody gave it another. ClusterDisplayName echoes its input
// when it finds nothing, so "resolved to the key I passed in" means not found.
func (h *handlers) clusterDisplayName(org, clusterID string) string {
	if h.manager == nil || clusterID == "" {
		return ""
	}
	agentCtx := "agent:" + clusterID
	if name := h.manager.ClusterDisplayName(org, agentCtx); name != "" && name != agentCtx {
		return name
	}
	if ctxName := h.manager.ContextNameForClusterID(org, clusterID); ctxName != "" && ctxName != clusterID {
		return h.manager.ClusterDisplayName(org, ctxName)
	}
	return ""
}
