package usernotify

import (
	"context"
	"errors"
	"testing"
	"time"
)

// clock is a settable clock both stores read through setNow.
type clock struct{ t time.Time }

func (c *clock) now() time.Time       { return c.t }
func (c *clock) tick(d time.Duration) { c.t = c.t.Add(d) }

type clockSetter interface{ setNow(func() time.Time) }

// storeContract is the one behaviour every Store keeps. newStore returns an
// empty store.
func storeContract(t *testing.T, newStore func(t *testing.T) Store) {
	ctx := context.Background()
	fresh := func(t *testing.T) (Store, *clock) {
		s := newStore(t)
		c := &clock{t: time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)}
		s.(clockSetter).setNow(c.now)
		return s, c
	}
	notice := func(org, user, key string, needs bool, title string) Notice {
		return Notice{OrgID: org, UserID: user, Kind: KindPlanCheckFailed, NeedsAction: needs,
			DedupeKey: key, ClusterID: "c1", Title: title, Link: "/plans/p1",
			Data: map[string]any{DataClusterName: "prod"}}
	}
	counts := func(t *testing.T, s Store, org, user string) Counts {
		t.Helper()
		c, err := s.Counts(ctx, org, user, ClusterFilter{All: true})
		if err != nil {
			t.Fatalf("Counts: %v", err)
		}
		return c
	}

	t.Run("insert is unread and counted", func(t *testing.T) {
		s, clk := fresh(t)
		n, err := s.Upsert(ctx, notice("o1", "u1", "plan:p1", false, "Plan verified"))
		if err != nil {
			t.Fatalf("Upsert: %v", err)
		}
		if n.ID == "" || n.ReadAt != nil || !n.CreatedAt.Equal(clk.t) || !n.UpdatedAt.Equal(clk.t) {
			t.Fatalf("stored = %+v", n)
		}
		if n.Data[DataClusterName] != "prod" {
			t.Fatalf("data = %v", n.Data)
		}
		c := counts(t, s, "o1", "u1")
		if c.NeedsYou != 0 || c.Info != 1 || c.LatestAt == nil || !c.LatestAt.Equal(clk.t) {
			t.Fatalf("counts = %+v", c)
		}
		if c := counts(t, s, "o1", "u2"); c.Info != 0 || c.LatestAt != nil {
			t.Fatalf("another person sees %+v", c)
		}
	})

	t.Run("same key updates, read state follows needs_action", func(t *testing.T) {
		s, clk := fresh(t)
		first, _ := s.Upsert(ctx, notice("o1", "u1", "plan:p1", true, "Check failed"))
		if c := counts(t, s, "o1", "u1"); c.NeedsYou != 1 || c.Info != 0 {
			t.Fatalf("needs-action counts = %+v", c)
		}
		clk.tick(time.Minute)
		if err := s.MarkRead(ctx, "o1", "u1", first.ID, clk.t); err != nil {
			t.Fatalf("MarkRead: %v", err)
		}
		if c := counts(t, s, "o1", "u1"); c.NeedsYou != 0 {
			t.Fatalf("after read = %+v", c)
		}
		// Resolved: good news keeps it read.
		clk.tick(time.Minute)
		res := notice("o1", "u1", "plan:p1", false, "Plan verified")
		res.Kind = KindPlanVerified
		got, err := s.Upsert(ctx, res)
		if err != nil {
			t.Fatalf("Upsert resolve: %v", err)
		}
		if got.ID != first.ID || got.ReadAt == nil || got.Kind != KindPlanVerified || got.Title != "Plan verified" ||
			!got.UpdatedAt.Equal(clk.t) || !got.CreatedAt.Equal(first.CreatedAt) {
			t.Fatalf("resolved = %+v (first %+v)", got, first)
		}
		if c := counts(t, s, "o1", "u1"); c.NeedsYou != 0 || c.Info != 0 {
			t.Fatalf("resolution raised the counter: %+v", c)
		}
		// An informative update stays read too.
		clk.tick(time.Minute)
		if got, _ = s.Upsert(ctx, notice("o1", "u1", "plan:p1", false, "Plan verified again")); got.ReadAt == nil {
			t.Fatalf("info update went unread")
		}
		// Asking for action again makes it unread.
		clk.tick(time.Minute)
		got, _ = s.Upsert(ctx, notice("o1", "u1", "plan:p1", true, "Check failed again"))
		if got.ReadAt != nil || got.ID != first.ID {
			t.Fatalf("needs action again but still read: %+v", got)
		}
		if c := counts(t, s, "o1", "u1"); c.NeedsYou != 1 {
			t.Fatalf("counts = %+v", c)
		}
		page, _, _ := s.List(ctx, "o1", "u1", ListQuery{Clusters: ClusterFilter{All: true}})
		if len(page) != 1 {
			t.Fatalf("one key must stay one row, got %d", len(page))
		}
	})

	t.Run("list order, pages and unread filter", func(t *testing.T) {
		s, clk := fresh(t)
		ids := map[string]string{}
		for i, spec := range []struct {
			key   string
			needs bool
		}{{"a", false}, {"b", true}, {"c", false}, {"d", true}, {"e", false}} {
			_ = i
			n, err := s.Upsert(ctx, notice("o1", "u1", spec.key, spec.needs, "t-"+spec.key))
			if err != nil {
				t.Fatalf("Upsert: %v", err)
			}
			ids[spec.key] = n.ID
			clk.tick(time.Second)
		}
		// needs-action newest first (d, b), then the rest newest first (e, c, a).
		want := []string{"d", "b", "e", "c", "a"}
		var got []string
		cursor := ""
		pages := 0
		for {
			page, next, err := s.List(ctx, "o1", "u1", ListQuery{Limit: 2, Before: cursor, Clusters: ClusterFilter{All: true}})
			if err != nil {
				t.Fatalf("List: %v", err)
			}
			pages++
			for _, n := range page {
				got = append(got, n.DedupeKey)
			}
			if next == "" {
				break
			}
			cursor = next
			if pages > 5 {
				t.Fatal("pagination does not end")
			}
		}
		if len(got) != len(want) {
			t.Fatalf("got %v, want %v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("got %v, want %v", got, want)
			}
		}
		if pages != 3 {
			t.Fatalf("pages = %d, want 3", pages)
		}
		_ = s.MarkRead(ctx, "o1", "u1", ids["d"], clk.t)
		_ = s.MarkRead(ctx, "o1", "u1", ids["c"], clk.t)
		page, _, _ := s.List(ctx, "o1", "u1", ListQuery{UnreadOnly: true, Clusters: ClusterFilter{All: true}})
		var unread []string
		for _, n := range page {
			unread = append(unread, n.DedupeKey)
		}
		if len(unread) != 3 || unread[0] != "b" || unread[1] != "e" || unread[2] != "a" {
			t.Fatalf("unread = %v", unread)
		}
		if _, _, err := s.List(ctx, "o1", "u1", ListQuery{Before: "not a cursor", Clusters: ClusterFilter{All: true}}); !errors.Is(err, ErrBadCursor) {
			t.Fatalf("bad cursor err = %v", err)
		}
	})

	t.Run("an updated notice keeps its key, person and org", func(t *testing.T) {
		s, clk := fresh(t)
		_, _ = s.Upsert(ctx, notice("o1", "u1", "plan:p1", true, "failed"))
		clk.tick(time.Minute)
		_, _ = s.Upsert(ctx, notice("o1", "u1", "plan:p1", false, "verified"))
		page, _, _ := s.List(ctx, "o1", "u1", ListQuery{Clusters: ClusterFilter{All: true}})
		if len(page) != 1 || page[0].DedupeKey != "plan:p1" || page[0].UserID != "u1" || page[0].OrgID != "o1" {
			t.Fatalf("after an update = %+v", page)
		}
		// Pruned, the key is free again: a new event makes a new, unread notice.
		clk.tick(31 * 24 * time.Hour)
		if n, _ := s.PruneOrg("o1", clk.t.Add(-30*24*time.Hour)); n != 1 {
			t.Fatalf("pruned %d", n)
		}
		again, _ := s.Upsert(ctx, notice("o1", "u1", "plan:p1", false, "again"))
		if again.ReadAt != nil || !again.CreatedAt.Equal(clk.t) {
			t.Fatalf("after prune = %+v", again)
		}
	})

	t.Run("create-only leaves an existing notice untouched", func(t *testing.T) {
		s, clk := fresh(t)
		first, _ := s.Upsert(ctx, notice("o1", "u1", "agent:c1:1.4.11", false, "first"))
		_ = s.MarkRead(ctx, "o1", "u1", first.ID, clk.t)
		clk.tick(6 * time.Hour)
		again := notice("o1", "u1", "agent:c1:1.4.11", false, "second")
		again.CreateOnly = true
		got, err := s.Upsert(ctx, again)
		if err != nil {
			t.Fatalf("Upsert: %v", err)
		}
		if got.ID != first.ID || got.Title != "first" || !got.UpdatedAt.Equal(first.UpdatedAt) || got.ReadAt == nil {
			t.Fatalf("create-only changed the notice: %+v", got)
		}
		fresh := notice("o1", "u1", "agent:c2:1.4.11", false, "new")
		fresh.CreateOnly = true
		if got, err := s.Upsert(ctx, fresh); err != nil || got.ID == "" || got.Title != "new" || got.ReadAt != nil {
			t.Fatalf("create-only did not create: %+v, %v", got, err)
		}
	})

	t.Run("update-only changes an existing notice and creates none", func(t *testing.T) {
		s, clk := fresh(t)
		upd := notice("o1", "u1", "episode:e1", false, "Resolved: x")
		upd.UpdateOnly = true
		got, err := s.Upsert(ctx, upd)
		if err != nil || got.ID != "" {
			t.Fatalf("update-only created %+v, %v", got, err)
		}
		if page, _, _ := s.List(ctx, "o1", "u1", ListQuery{Clusters: ClusterFilter{All: true}}); len(page) != 0 {
			t.Fatalf("update-only left %+v", page)
		}
		first, _ := s.Upsert(ctx, notice("o1", "u1", "episode:e1", false, "Critical: x"))
		clk.tick(time.Minute)
		got, err = s.Upsert(ctx, upd)
		if err != nil || got.ID != first.ID || got.Title != "Resolved: x" || got.ReadAt != nil || !got.UpdatedAt.Equal(clk.t) {
			t.Fatalf("update-only on an existing notice = %+v, %v", got, err)
		}
	})

	t.Run("keys of one kind, across people, per org", func(t *testing.T) {
		s, _ := fresh(t)
		lost := func(org, user, key string) Notice {
			n := notice(org, user, key, false, "lost")
			n.Kind = KindClusterLost
			return n
		}
		_, _ = s.Upsert(ctx, lost("o1", "u1", "contact:c1:100"))
		_, _ = s.Upsert(ctx, lost("o1", "u2", "contact:c1:100"))
		_, _ = s.Upsert(ctx, lost("o1", "u1", "contact:c2:200"))
		_, _ = s.Upsert(ctx, lost("o2", "u1", "contact:c9:900"))
		_, _ = s.Upsert(ctx, notice("o1", "u1", "plan:p1", false, "other kind"))
		keys, err := s.Keys(ctx, "o1", KindClusterLost)
		if err != nil || len(keys) != 2 || keys[0] != "contact:c1:100" || keys[1] != "contact:c2:200" {
			t.Fatalf("keys = %v, %v", keys, err)
		}
	})

	t.Run("cluster filter on read", func(t *testing.T) {
		s, clk := fresh(t)
		for _, c := range []string{"c1", "c2", ""} {
			n := notice("o1", "u1", "k-"+c, false, "t")
			n.ClusterID = c
			if _, err := s.Upsert(ctx, n); err != nil {
				t.Fatalf("Upsert: %v", err)
			}
			clk.tick(time.Second)
		}
		only := ClusterFilter{IDs: []string{"c1"}}
		page, _, _ := s.List(ctx, "o1", "u1", ListQuery{Clusters: only})
		if len(page) != 2 {
			t.Fatalf("filtered list = %d rows, want c1 + the org notice", len(page))
		}
		for _, n := range page {
			if n.ClusterID == "c2" {
				t.Fatalf("c2 notice leaked through the filter")
			}
		}
		c, _ := s.Counts(ctx, "o1", "u1", only)
		if c.Info != 2 {
			t.Fatalf("filtered counts = %+v", c)
		}
		none, _, _ := s.List(ctx, "o1", "u1", ListQuery{Clusters: ClusterFilter{IDs: []string{}}})
		if len(none) != 1 || none[0].ClusterID != "" {
			t.Fatalf("no clusters allowed: %+v", none)
		}
		n, err := s.MarkAllRead(ctx, "o1", "u1", only, clk.t)
		if err != nil || n != 2 {
			t.Fatalf("MarkAllRead = %d, %v", n, err)
		}
		if c := counts(t, s, "o1", "u1"); c.Info != 1 {
			t.Fatalf("the hidden c2 notice must stay unread: %+v", c)
		}
	})

	t.Run("mark read belongs to its person", func(t *testing.T) {
		s, clk := fresh(t)
		n, _ := s.Upsert(ctx, notice("o1", "u1", "k", false, "t"))
		if err := s.MarkRead(ctx, "o1", "u2", n.ID, clk.t); !errors.Is(err, ErrNotFound) {
			t.Fatalf("another person's notice: %v", err)
		}
		if err := s.MarkRead(ctx, "o2", "u1", n.ID, clk.t); !errors.Is(err, ErrNotFound) {
			t.Fatalf("another org's notice: %v", err)
		}
		if err := s.MarkRead(ctx, "o1", "u1", "nope", clk.t); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unknown id: %v", err)
		}
		first := clk.t
		_ = s.MarkRead(ctx, "o1", "u1", n.ID, first)
		clk.tick(time.Hour)
		if err := s.MarkRead(ctx, "o1", "u1", n.ID, clk.t); err != nil {
			t.Fatalf("second MarkRead: %v", err)
		}
		page, _, _ := s.List(ctx, "o1", "u1", ListQuery{Clusters: ClusterFilter{All: true}})
		if len(page) != 1 || page[0].ReadAt == nil || !page[0].ReadAt.Equal(first) {
			t.Fatalf("read_at moved: %+v", page)
		}
	})

	t.Run("orgs and people are apart", func(t *testing.T) {
		s, _ := fresh(t)
		_, _ = s.Upsert(ctx, notice("o1", "u1", "k", true, "one"))
		_, _ = s.Upsert(ctx, notice("o2", "u1", "k", false, "two"))
		if c := counts(t, s, "o1", "u1"); c.NeedsYou != 1 || c.Info != 0 {
			t.Fatalf("o1 = %+v", c)
		}
		if c := counts(t, s, "o2", "u1"); c.NeedsYou != 0 || c.Info != 1 {
			t.Fatalf("o2 = %+v", c)
		}
	})

	t.Run("preferences", func(t *testing.T) {
		s, _ := fresh(t)
		if p, err := s.Prefs(ctx, "o1", "u1"); err != nil || len(p) != 0 {
			t.Fatalf("empty prefs = %v, %v", p, err)
		}
		if err := s.SetPrefs(ctx, "o1", "u1", map[Category]bool{CategoryPlans: false, CategoryClusterContact: true}); err != nil {
			t.Fatalf("SetPrefs: %v", err)
		}
		if err := s.SetPrefs(ctx, "o1", "u1", map[Category]bool{CategoryClusterContact: false}); err != nil {
			t.Fatalf("SetPrefs: %v", err)
		}
		p, _ := s.Prefs(ctx, "o1", "u1")
		if len(p) != 2 || p[CategoryPlans] || p[CategoryClusterContact] {
			t.Fatalf("prefs = %v", p)
		}
		if p, _ := s.Prefs(ctx, "o1", "u2"); len(p) != 0 {
			t.Fatalf("another person's prefs = %v", p)
		}
	})

	t.Run("prune by age, per org", func(t *testing.T) {
		s, clk := fresh(t)
		_, _ = s.Upsert(ctx, notice("o1", "u1", "old", false, "old"))
		_, _ = s.Upsert(ctx, notice("o2", "u1", "old", false, "other org"))
		clk.tick(31 * 24 * time.Hour)
		_, _ = s.Upsert(ctx, notice("o1", "u1", "new", false, "new"))
		n, err := s.PruneOrg("o1", clk.t.Add(-30*24*time.Hour))
		if err != nil || n != 1 {
			t.Fatalf("PruneOrg = %d, %v", n, err)
		}
		page, _, _ := s.List(ctx, "o1", "u1", ListQuery{Clusters: ClusterFilter{All: true}})
		if len(page) != 1 || page[0].DedupeKey != "new" {
			t.Fatalf("after prune = %+v", page)
		}
		if c := counts(t, s, "o2", "u1"); c.Info != 1 {
			t.Fatalf("prune reached another org: %+v", c)
		}
		// The pruned key can be used again and starts unread.
		again, err := s.Upsert(ctx, notice("o1", "u1", "old", false, "old again"))
		if err != nil || again.ReadAt != nil || !again.CreatedAt.Equal(clk.t) {
			t.Fatalf("reused key = %+v, %v", again, err)
		}
	})

	t.Run("delete user", func(t *testing.T) {
		s, _ := fresh(t)
		_, _ = s.Upsert(ctx, notice("o1", "u1", "k", false, "t"))
		_, _ = s.Upsert(ctx, notice("o1", "u2", "k", false, "t"))
		_ = s.SetPrefs(ctx, "o1", "u1", map[Category]bool{CategoryPlans: false})
		if err := s.DeleteUser(ctx, "o1", "u1"); err != nil {
			t.Fatalf("DeleteUser: %v", err)
		}
		if c := counts(t, s, "o1", "u1"); c.Info != 0 || c.LatestAt != nil {
			t.Fatalf("deleted user still has %+v", c)
		}
		if p, _ := s.Prefs(ctx, "o1", "u1"); len(p) != 0 {
			t.Fatalf("deleted user still has prefs %v", p)
		}
		if c := counts(t, s, "o1", "u2"); c.Info != 1 {
			t.Fatalf("DeleteUser reached another person: %+v", c)
		}
		// Same key after the delete starts a new row.
		if n, err := s.Upsert(ctx, notice("o1", "u1", "k", false, "t")); err != nil || n.ReadAt != nil {
			t.Fatalf("after delete = %+v, %v", n, err)
		}
	})

	t.Run("rejects incomplete notices", func(t *testing.T) {
		s, _ := fresh(t)
		for _, n := range []Notice{
			{OrgID: "o1", Kind: KindPlanVerified, DedupeKey: "k", Title: "t"},
			{OrgID: "o1", UserID: "u1", Kind: KindPlanVerified, Title: "t"},
			{OrgID: "o1", UserID: "u1", Kind: KindPlanVerified, DedupeKey: "k"},
			{OrgID: "o1", UserID: "u1", Kind: "nope", DedupeKey: "k", Title: "t"},
		} {
			if _, err := s.Upsert(ctx, n); err == nil {
				t.Fatalf("accepted %+v", n)
			}
		}
	})
}
