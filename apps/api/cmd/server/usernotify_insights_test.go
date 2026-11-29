package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/models"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

func TestCriticalBursts(t *testing.T) {
	b := newCriticalBursts()
	clock := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	b.now = func() time.Time { return clock }
	step := func(d time.Duration) { clock = clock.Add(d) }

	// The first four go out alone; the fifth within the window starts the
	// burst, counting all five from the first one's time.
	first := clock
	for i := 1; i <= 4; i++ {
		if alone, _, _ := b.record("o|c1", 5, time.Minute); !alone {
			t.Fatalf("critical %d did not go out alone", i)
		}
		step(5 * time.Second)
	}
	alone, start, count := b.record("o|c1", 5, time.Minute)
	if alone || !start.Equal(first) || count != 5 {
		t.Fatalf("fifth = alone %v, start %v, count %d", alone, start, count)
	}
	// More in the burst count on the same notice, even past the first
	// window, while the cluster keeps sending.
	step(50 * time.Second)
	if alone, s, n := b.record("o|c1", 5, time.Minute); alone || !s.Equal(first) || n != 6 {
		t.Fatalf("sixth = alone %v, start %v, count %d", alone, s, n)
	}
	// Another cluster is counted apart.
	if alone, _, _ := b.record("o|c2", 5, time.Minute); !alone {
		t.Fatal("another cluster joined the burst")
	}
	// Quiet for a whole window: the next critical starts fresh.
	step(61 * time.Second)
	if alone, _, _ := b.record("o|c1", 5, time.Minute); !alone {
		t.Fatal("a quiet cluster stayed in its old burst")
	}
}

func TestCriticalMessage(t *testing.T) {
	in := models.Insight{ID: "ep1", ClusterID: "c1", Severity: "critical", Namespace: "shop",
		Title: "CrashLoopBackOff on orders-db-0", Message: "Restarted 6 times in 10 minutes."}

	m := criticalMessage(in, "prod", true, time.Time{}, 0)
	if m.Kind != usernotify.KindInsightCritical || m.NeedsAction {
		t.Fatalf("a critical insight is informative: %+v", m)
	}
	if m.DedupeKey != "episode:ep1" || m.Link != "/insights/episodes/ep1" || m.ClusterName != "prod" {
		t.Fatalf("alone = %+v", m)
	}
	if m.Title != "Critical: CrashLoopBackOff on orders-db-0" || m.Body != "Namespace shop. Restarted 6 times in 10 minutes." {
		t.Fatalf("text = %q / %q", m.Title, m.Body)
	}

	start := time.Unix(1795000000, 0)
	m = criticalMessage(in, "prod", false, start, 7)
	if m.DedupeKey != "burst:c1:1795000000" || m.Title != "7 critical insights on prod" || m.Link != "/insights" || m.NeedsAction {
		t.Fatalf("burst = %+v", m)
	}

	long := in
	long.Message = strings.Repeat("x", 400)
	long.Namespace = ""
	if got := criticalMessage(long, "prod", true, time.Time{}, 0).Body; len(got) > 245 || !strings.HasSuffix(got, "…") {
		t.Fatalf("long body not cut: %d chars", len(got))
	}
}

func TestBellInsights_OnlyCriticalsReachTheTeam(t *testing.T) {
	withMultiTenantMain(t)
	users := fakeBellUsers{users: []auth.User{{ID: "ana", Role: auth.RoleViewer}, {ID: "bo", Role: auth.RoleEditor}}}
	s := bellTestStore(t)
	b := newBellInsights(newBellNotifier(s, fakeBellTeams{}, users, nil))

	b.onNewInsight("prod", models.Insight{ID: "w1", TenantID: "org-1", ClusterID: "c1", Severity: "warning", Title: "w"})
	b.onNewInsight("prod", models.Insight{ID: "c1", TenantID: "org-1", ClusterID: "c1", Severity: "critical", Title: "c"})

	deadline := time.Now().Add(2 * time.Second)
	for {
		holders := noticeHolders(t, s, "ana", "bo")
		if len(holders) == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("holders = %v, want the whole team, viewers included", holders)
		}
		time.Sleep(10 * time.Millisecond)
	}
	page, _, _ := s.List(context.Background(), "org-1", "ana", usernotify.ListQuery{Clusters: usernotify.ClusterFilter{All: true}})
	if len(page) != 1 || page[0].DedupeKey != "episode:c1" {
		t.Fatalf("a warning reached the bell, or the critical did not: %+v", page)
	}
	var none *bellInsights
	none.onNewInsight("prod", models.Insight{ID: "x", Severity: "critical"}) // nil-safe
}

// A critical that resolves updates its own notice (N5) without changing
// whether it was read, and creates none for whoever never got one.
func TestBellInsights_ResolvedUpdatesItsNotice(t *testing.T) {
	withMultiTenantMain(t)
	users := fakeBellUsers{users: []auth.User{{ID: "ana", Role: auth.RoleViewer}}}
	s := bellTestStore(t)
	b := newBellInsights(newBellNotifier(s, fakeBellTeams{}, users, nil))
	opened := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	resolved := opened.Add(12 * time.Minute)
	in := models.Insight{ID: "ep1", TenantID: "org-1", ClusterID: "c1", Severity: "critical", Namespace: "shop",
		Title: "ImagePullBackOff on web", FirstSeen: opened}
	list := func() []usernotify.Notice {
		page, _, _ := s.List(context.Background(), "org-1", "ana", usernotify.ListQuery{Clusters: usernotify.ClusterFilter{All: true}})
		return page
	}
	waitFor := func(ok func([]usernotify.Notice) bool) []usernotify.Notice {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for {
			if got := list(); ok(got) {
				return got
			}
			if time.Now().After(deadline) {
				t.Fatalf("timed out; notices = %+v", list())
			}
			time.Sleep(10 * time.Millisecond)
		}
	}

	b.onNewInsight("prod", in)
	first := waitFor(func(n []usernotify.Notice) bool { return len(n) == 1 })[0]

	in.Resolved, in.ResolvedAt = true, &resolved
	b.onResolvedInsight("prod", in)
	got := waitFor(func(n []usernotify.Notice) bool { return len(n) == 1 && n[0].Title != first.Title })[0]
	if got.ID != first.ID || got.Title != "Resolved: ImagePullBackOff on web" || got.Body != "Namespace shop. Resolved after 12 minutes." {
		t.Fatalf("resolved = %+v", got)
	}
	if got.Data["resolved"] != true {
		t.Fatalf("resolved flag = %v", got.Data)
	}
	if got.ReadAt != nil || got.NeedsAction {
		t.Fatalf("an unread notice must stay unread and informative: %+v", got)
	}

	// A critical with no notice (it went into a burst) gets none on resolving.
	other := models.Insight{ID: "ep2", TenantID: "org-1", ClusterID: "c1", Severity: "critical", Title: "x",
		FirstSeen: opened, Resolved: true, ResolvedAt: &resolved}
	b.onResolvedInsight("prod", other)
	b.onNewInsight("prod", models.Insight{ID: "ep3", TenantID: "org-1", ClusterID: "c9", Severity: "critical", Title: "marker"})
	final := waitFor(func(n []usernotify.Notice) bool { return len(n) == 2 })
	for _, n := range final {
		if n.DedupeKey == "episode:ep2" {
			t.Fatalf("a resolution created a notice: %+v", n)
		}
	}
}

// A single-org install: the engine stamps the org's generated id on the
// insight, the bell's requests read under the default org's name. The notice
// must be where they read.
func TestBellInsights_SingleOrgWritesWhereRequestsRead(t *testing.T) {
	s := bellTestStore(t)
	users := fakeBellUsers{users: []auth.User{{ID: "ana", Role: auth.RoleViewer}}}
	b := newBellInsights(newBellNotifier(s, fakeBellTeams{}, users, nil))
	b.onNewInsight("prod", models.Insight{ID: "ep1", TenantID: "e84d526e-uuid", ClusterID: "c1", Severity: "critical", Title: "crash"})
	deadline := time.Now().Add(2 * time.Second)
	for {
		page, _, _ := s.List(context.Background(), auth.DefaultTenantName, "ana", usernotify.ListQuery{Clusters: usernotify.ClusterFilter{All: true}})
		if len(page) == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the notice is not under the key the bell's requests read")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
