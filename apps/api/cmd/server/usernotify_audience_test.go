package main

import (
	"context"
	"errors"
	"path/filepath"
	"sort"
	"testing"

	bolt "go.etcd.io/bbolt"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

type fakeBellTeams struct{ members map[string][]auth.Membership }

func (f fakeBellTeams) ListMembers(_ context.Context, teamID string) ([]auth.Membership, error) {
	return f.members[teamID], nil
}
func (f fakeBellTeams) EnsureDefaultTeam(context.Context, string) (*auth.Team, error) {
	return nil, errors.New("the bell must not create teams")
}

type fakeBellUsers struct{ users []auth.User }

func (f fakeBellUsers) GetUser(_ context.Context, id string) (*auth.User, error) {
	for i := range f.users {
		if f.users[i].ID == id {
			return &f.users[i], nil
		}
	}
	return nil, errors.New("user not found")
}
func (f fakeBellUsers) ListUsers(context.Context) ([]auth.User, error) { return f.users, nil }

func bellTestStore(t *testing.T) usernotify.Store {
	t.Helper()
	db, err := bolt.Open(filepath.Join(t.TempDir(), "bell.db"), 0o600, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	s, err := usernotify.NewBoltStore(db, []byte("n"), []byte("k"), []byte("p"))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func noticeHolders(t *testing.T, s usernotify.Store, users ...string) []string {
	t.Helper()
	var out []string
	for _, u := range users {
		page, _, err := s.List(context.Background(), "org-1", u, usernotify.ListQuery{Clusters: usernotify.ClusterFilter{All: true}})
		if err != nil {
			t.Fatal(err)
		}
		if len(page) > 0 {
			out = append(out, u)
		}
	}
	sort.Strings(out)
	return out
}

func TestBellAudience_ApprovalsReachTheTeamsEditors(t *testing.T) {
	users := fakeBellUsers{users: []auth.User{
		{ID: "ana", Role: auth.RoleViewer},
		{ID: "bo", Role: auth.RoleEditor},
		{ID: "cy", Role: auth.RoleAdmin},
		{ID: "dee", Role: auth.RoleAdmin}, // org admin outside the team
		{ID: "eve", Role: auth.RoleViewer},
	}}
	teams := fakeBellTeams{members: map[string][]auth.Membership{
		"t-platform": {{UserID: "ana"}, {UserID: "bo"}, {UserID: "cy"}},
		// A team role elevates inside the team, but approving checks the ORG role.
		"t-viewers": {{UserID: "eve", TeamRole: auth.RoleAdmin}},
	}}
	teamOf := func(_, cluster string) string {
		return map[string]string{"c-prod": "t-platform", "c-lab": "t-viewers"}[cluster]
	}
	// The recipients' rule, not the kind, is under test: a kind both editions
	// have (approvals exist only with -tags ee).
	approval := usernotify.Message{Kind: usernotify.KindPlanCheckFailed, NeedsAction: true, DedupeKey: "approval:i1", Title: "Approve"}
	to := usernotify.Recipients{ClusterTeam: true, MinRole: usernotify.RoleEditor}

	s := bellTestStore(t)
	n := newBellNotifier(s, teams, users, teamOf)
	m := approval
	m.ClusterID = "c-prod"
	if got, err := n.Notify(context.Background(), "org-1", to, m); err != nil || got != 2 {
		t.Fatalf("Notify = %d, %v", got, err)
	}
	if got := noticeHolders(t, s, "ana", "bo", "cy", "dee"); len(got) != 2 || got[0] != "bo" || got[1] != "cy" {
		t.Fatalf("holders = %v, want the team's editor and admin", got)
	}

	// Nobody in the team can approve: the org's admins.
	s2 := bellTestStore(t)
	m.ClusterID = "c-lab"
	if _, err := newBellNotifier(s2, teams, users, teamOf).Notify(context.Background(), "org-1", to, m); err != nil {
		t.Fatal(err)
	}
	if got := noticeHolders(t, s2, "eve", "cy", "dee"); len(got) != 2 || got[0] != "cy" || got[1] != "dee" {
		t.Fatalf("fallback holders = %v, want the org admins", got)
	}
}

func TestBellAudience_NoTeamMeansTheWholeOrg(t *testing.T) {
	users := fakeBellUsers{users: []auth.User{{ID: "ana", Role: auth.RoleViewer}, {ID: "bo", Role: auth.RoleAdmin}}}
	s := bellTestStore(t)
	// No router (single-org install): the cluster's team is everyone, and no
	// team is ever created for it (EnsureDefaultTeam fails the test's fake).
	n := newBellNotifier(s, fakeBellTeams{}, users, nil)
	msg := usernotify.Message{Kind: usernotify.KindInsightCritical, DedupeKey: "episode:e1", ClusterID: "c1", Title: "Critical"}
	if got, err := n.Notify(context.Background(), "org-1", usernotify.Recipients{ClusterTeam: true}, msg); err != nil || got != 2 {
		t.Fatalf("Notify = %d, %v", got, err)
	}
}

func TestBellAudience_APersonGoneGetsNothing(t *testing.T) {
	s := bellTestStore(t)
	n := newBellNotifier(s, fakeBellTeams{}, fakeBellUsers{}, nil)
	msg := usernotify.Message{Kind: usernotify.KindPlanVerified, DedupeKey: "plan:p1", Title: "Verified"}
	if got, err := n.Notify(context.Background(), "org-1", usernotify.Recipients{UserID: "gone"}, msg); err != nil || got != 0 {
		t.Fatalf("Notify = %d, %v", got, err)
	}
	if newBellNotifier(nil, nil, fakeBellUsers{}, nil) != nil {
		t.Fatal("no store must give no notifier")
	}
}
