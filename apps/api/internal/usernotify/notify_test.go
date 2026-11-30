package usernotify

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	bolt "go.etcd.io/bbolt"
)

func newTestBoltStore(t *testing.T) Store {
	t.Helper()
	db, err := bolt.Open(filepath.Join(t.TempDir(), "notify.db"), 0o600, nil)
	if err != nil {
		t.Fatalf("bolt.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	s, err := NewBoltStore(db, []byte("user_notifications"), []byte("user_notification_keys"), []byte("user_notification_prefs"))
	if err != nil {
		t.Fatalf("NewBoltStore: %v", err)
	}
	return s
}

func TestBoltStore_Contract(t *testing.T) {
	storeContract(t, newTestBoltStore)
}

// fakeAudience answers from fixed lists.
type fakeAudience struct {
	users  map[string]Member
	teams  map[string][]Member // by cluster id
	admins []Member
	err    error
}

func (a fakeAudience) User(_ context.Context, _, id string) (Member, bool, error) {
	m, ok := a.users[id]
	return m, ok, a.err
}
func (a fakeAudience) ClusterTeam(_ context.Context, _, clusterID string) ([]Member, error) {
	return a.teams[clusterID], a.err
}
func (a fakeAudience) OrgAdmins(context.Context, string) ([]Member, error) { return a.admins, a.err }

func people(t *testing.T, s Store, org string, users ...string) map[string]int {
	t.Helper()
	out := map[string]int{}
	for _, u := range users {
		page, _, err := s.List(context.Background(), org, u, ListQuery{Clusters: ClusterFilter{All: true}})
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		out[u] = len(page)
	}
	return out
}

func TestNotify_Recipients(t *testing.T) {
	ctx := context.Background()
	aud := fakeAudience{
		users: map[string]Member{"ana": {UserID: "ana", Role: RoleViewer}},
		teams: map[string][]Member{
			"c1": {{UserID: "ana", Role: RoleViewer}, {UserID: "bo", Role: RoleEditor}, {UserID: "cy", Role: RoleAdmin}, {UserID: "bo", Role: RoleEditor}},
			"c2": {{UserID: "ana", Role: RoleViewer}},
		},
		admins: []Member{{UserID: "dee", Role: RoleAdmin}},
	}
	msg := Message{Kind: KindInsightCritical, DedupeKey: "episode:e1", ClusterID: "c1", ClusterName: "prod", Title: "Critical"}

	t.Run("a person", func(t *testing.T) {
		s := newTestBoltStore(t)
		n := NewNotifier(s, aud, nil)
		if got, err := n.Notify(ctx, "o1", Recipients{UserID: "ana"}, msg); err != nil || got != 1 {
			t.Fatalf("Notify = %d, %v", got, err)
		}
		if got, err := n.Notify(ctx, "o1", Recipients{UserID: "gone"}, msg); err != nil || got != 0 {
			t.Fatalf("a person no longer in the org: %d, %v", got, err)
		}
	})

	t.Run("the whole team, once each", func(t *testing.T) {
		s := newTestBoltStore(t)
		got, err := NewNotifier(s, aud, nil).Notify(ctx, "o1", Recipients{ClusterTeam: true}, msg)
		if err != nil || got != 3 {
			t.Fatalf("Notify = %d, %v", got, err)
		}
		if p := people(t, s, "o1", "ana", "bo", "cy", "dee"); p["ana"] != 1 || p["bo"] != 1 || p["cy"] != 1 || p["dee"] != 0 {
			t.Fatalf("people = %v", p)
		}
		page, _, _ := s.List(ctx, "o1", "ana", ListQuery{Clusters: ClusterFilter{All: true}})
		if page[0].Data[DataClusterName] != "prod" || page[0].ClusterID != "c1" {
			t.Fatalf("notice = %+v", page[0])
		}
	})

	t.Run("min role narrows the team", func(t *testing.T) {
		s := newTestBoltStore(t)
		got, err := NewNotifier(s, aud, nil).Notify(ctx, "o1", Recipients{ClusterTeam: true, MinRole: RoleEditor}, msg)
		if err != nil || got != 2 {
			t.Fatalf("Notify = %d, %v", got, err)
		}
		if p := people(t, s, "o1", "ana", "bo", "cy"); p["ana"] != 0 || p["bo"] != 1 || p["cy"] != 1 {
			t.Fatalf("people = %v", p)
		}
	})

	t.Run("no one in the team can act: the org's admins", func(t *testing.T) {
		s := newTestBoltStore(t)
		m := msg
		m.ClusterID = "c2"
		got, err := NewNotifier(s, aud, nil).Notify(ctx, "o1", Recipients{ClusterTeam: true, MinRole: RoleEditor}, m)
		if err != nil || got != 1 {
			t.Fatalf("Notify = %d, %v", got, err)
		}
		if p := people(t, s, "o1", "ana", "dee"); p["ana"] != 0 || p["dee"] != 1 {
			t.Fatalf("people = %v", p)
		}
	})

	t.Run("org admins", func(t *testing.T) {
		s := newTestBoltStore(t)
		m := Message{Kind: KindInsightCritical, DedupeKey: "k", Title: "t"}
		if got, err := NewNotifier(s, aud, nil).Notify(ctx, "o1", Recipients{OrgAdmins: true}, m); err != nil || got != 1 {
			t.Fatalf("Notify = %d, %v", got, err)
		}
	})

	t.Run("exactly one form", func(t *testing.T) {
		s := newTestBoltStore(t)
		n := NewNotifier(s, aud, nil)
		for _, r := range []Recipients{{}, {UserID: "ana", OrgAdmins: true}, {ClusterTeam: true, OrgAdmins: true}} {
			if _, err := n.Notify(ctx, "o1", r, msg); !errors.Is(err, ErrNoRecipients) {
				t.Fatalf("%+v: err = %v", r, err)
			}
		}
	})

	t.Run("audience failure is returned", func(t *testing.T) {
		s := newTestBoltStore(t)
		bad := aud
		bad.err = errors.New("roster down")
		if _, err := NewNotifier(s, bad, nil).Notify(ctx, "o1", Recipients{ClusterTeam: true}, msg); err == nil {
			t.Fatal("no error")
		}
	})

	t.Run("nil notifier does nothing", func(t *testing.T) {
		var n *Notifier
		if got, err := n.Notify(ctx, "o1", Recipients{UserID: "ana"}, msg); got != 0 || err != nil {
			t.Fatalf("nil Notify = %d, %v", got, err)
		}
		if got, err := NewNotifier(nil, aud, nil).Notify(ctx, "o1", Recipients{UserID: "ana"}, msg); got != 0 || err != nil {
			t.Fatalf("no store = %d, %v", got, err)
		}
	})
}

func TestNotify_Preferences(t *testing.T) {
	ctx := context.Background()
	aud := fakeAudience{users: map[string]Member{"ana": {UserID: "ana", Role: RoleAdmin}}}
	s := newTestBoltStore(t)
	n := NewNotifier(s, aud, nil)
	if err := SetPreferences(ctx, s, "o1", "ana", map[Category]bool{CategoryPlans: false}); err != nil {
		t.Fatalf("SetPreferences: %v", err)
	}
	plan := Message{Kind: KindPlanCheckFailed, NeedsAction: true, DedupeKey: "plan:p1", Title: "Check failed"}
	if got, _ := n.Notify(ctx, "o1", Recipients{UserID: "ana"}, plan); got != 0 {
		t.Fatalf("a category turned off still notified")
	}
	contact := Message{Kind: KindClusterLost, DedupeKey: "contact:c1:1", ClusterID: "c1", Title: "Lost"}
	if got, _ := n.Notify(ctx, "o1", Recipients{UserID: "ana"}, contact); got != 1 {
		t.Fatalf("a category left on did not notify")
	}
	if _, ok := categoryInfo(CategoryApprovals); ok {
		// Approvals are locked: no stored preference can silence them.
		if err := s.SetPrefs(ctx, "o1", "ana", map[Category]bool{CategoryApprovals: false}); err != nil {
			t.Fatalf("SetPrefs: %v", err)
		}
		appr := Message{Kind: KindApprovalWaiting, NeedsAction: true, DedupeKey: "approval:i1", Title: "Approve"}
		if got, _ := n.Notify(ctx, "o1", Recipients{UserID: "ana"}, appr); got != 1 {
			t.Fatalf("a locked category was silenced")
		}
	}
}

func TestPreferences(t *testing.T) {
	ctx := context.Background()
	s := newTestBoltStore(t)
	all, err := Preferences(ctx, s, "o1", "u1", true)
	if err != nil {
		t.Fatalf("Preferences: %v", err)
	}
	if len(all) != len(Categories()) {
		t.Fatalf("admin sees %d rows, edition has %d", len(all), len(Categories()))
	}
	for _, p := range all {
		if !p.InApp {
			t.Fatalf("defaults must be on: %+v", p)
		}
	}
	viewer, _ := Preferences(ctx, s, "o1", "u1", false)
	for _, p := range viewer {
		if info, _ := categoryInfo(p.Category); info.AdminOnly {
			t.Fatalf("a non-admin sees the admin-only row %q", p.Category)
		}
	}

	if err := SetPreferences(ctx, s, "o1", "u1", map[Category]bool{CategoryPlans: false}); err != nil {
		t.Fatalf("SetPreferences: %v", err)
	}
	all, _ = Preferences(ctx, s, "o1", "u1", true)
	for _, p := range all {
		if p.Category == CategoryPlans && p.InApp {
			t.Fatal("plans still on")
		}
	}

	if err := SetPreferences(ctx, s, "o1", "u1", map[Category]bool{"nope": true}); !errors.Is(err, ErrUnknownCategory) {
		t.Fatalf("unknown category err = %v", err)
	}
	if _, ok := categoryInfo(CategoryApprovals); ok {
		err := SetPreferences(ctx, s, "o1", "u1", map[Category]bool{CategoryApprovals: false, CategoryClusterContact: false})
		if !errors.Is(err, ErrLocked) {
			t.Fatalf("locked err = %v", err)
		}
		// Nothing of a refused change is written.
		if p, _ := s.Prefs(ctx, "o1", "u1"); len(p) != 1 {
			t.Fatalf("a refused change wrote %v", p)
		}
		all, _ = Preferences(ctx, s, "o1", "u1", true)
		for _, p := range all {
			if p.Category == CategoryApprovals && (!p.InApp || !p.Locked) {
				t.Fatalf("approvals = %+v", p)
			}
		}
	}
}

func TestEveryKindHasACategory(t *testing.T) {
	for _, k := range []Kind{KindApprovalWaiting, KindApprovalResolved, KindPlanCheckFailed, KindPlanVerified,
		KindClusterLost, KindClusterBack, KindInsightCritical, KindCredits80, KindCredits100,
		KindPaymentFailed, KindAgentOutdated} {
		if _, ok := CategoryOf(k); !ok {
			t.Fatalf("%s has no category", k)
		}
	}
}
