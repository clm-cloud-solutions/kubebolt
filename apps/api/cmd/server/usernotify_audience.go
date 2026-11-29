package main

import (
	"context"
	"log/slog"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

// bellAudience resolves who a notice of the bell is for, over the same team
// and user stores the alert channels use (notify_roster.go), so the bell and
// the team's alerts agree about who owns a cluster.
//
//   - A cluster's team is the one the alert router routes it to (TeamFor:
//     the owning team, else the org's default team). With no team for it —
//     no ownership store (single-org installs), or no cluster — it is the
//     whole org.
//   - Roles are the person's ORG role, the one every role check reads.
type bellAudience struct {
	teams  memberLister // nil without teams
	users  userLookup
	teamOf func(org, clusterID string) string // nil without a router
}

var _ usernotify.Audience = bellAudience{}

func (a bellAudience) octx(ctx context.Context, org string) context.Context {
	return auth.WithTenantID(ctx, org)
}

func (a bellAudience) User(ctx context.Context, org, userID string) (usernotify.Member, bool, error) {
	u, err := a.users.GetUser(a.octx(ctx, org), userID)
	if err != nil || u == nil {
		// Gone from the org (or never in it): the notice is not created.
		return usernotify.Member{}, false, nil
	}
	return usernotify.Member{UserID: u.ID, Role: usernotify.Role(u.Role)}, true, nil
}

func (a bellAudience) ClusterTeam(ctx context.Context, org, clusterID string) ([]usernotify.Member, error) {
	teamID := ""
	if a.teamOf != nil && clusterID != "" {
		teamID = a.teamOf(org, clusterID)
	}
	if teamID == "" || a.teams == nil {
		return a.everyone(ctx, org)
	}
	octx := a.octx(ctx, org)
	ms, err := a.teams.ListMembers(octx, teamID)
	if err != nil {
		return nil, err
	}
	out := make([]usernotify.Member, 0, len(ms))
	for _, m := range ms {
		u, err := a.users.GetUser(octx, m.UserID)
		if err != nil || u == nil {
			continue
		}
		out = append(out, usernotify.Member{UserID: u.ID, Role: usernotify.Role(u.Role)})
	}
	return out, nil
}

func (a bellAudience) OrgAdmins(ctx context.Context, org string) ([]usernotify.Member, error) {
	all, err := a.everyone(ctx, org)
	if err != nil {
		return nil, err
	}
	var out []usernotify.Member
	for _, m := range all {
		if m.Role == usernotify.RoleAdmin {
			out = append(out, m)
		}
	}
	return out, nil
}

// everyone is every person of the org (the user listing is org-scoped by ctx).
func (a bellAudience) everyone(ctx context.Context, org string) ([]usernotify.Member, error) {
	us, err := a.users.ListUsers(a.octx(ctx, org))
	if err != nil {
		return nil, err
	}
	out := make([]usernotify.Member, 0, len(us))
	for _, u := range us {
		out = append(out, usernotify.Member{UserID: u.ID, Role: usernotify.Role(u.Role)})
	}
	return out, nil
}

// newBellNotifier is the bell's single entry point, or nil when the install
// keeps no notices (auth off).
func newBellNotifier(store usernotify.Store, teams memberLister, users userLookup, teamOf func(org, clusterID string) string) *usernotify.Notifier {
	if store == nil || users == nil {
		return nil
	}
	return usernotify.NewNotifier(store, bellAudience{teams: teams, users: users, teamOf: teamOf}, slog.Default())
}
