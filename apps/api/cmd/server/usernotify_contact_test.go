package main

import (
	"context"
	"testing"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/agent/channel"
	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

var t0 = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

func TestContactStates(t *testing.T) {
	withMultiTenantMain(t)
	recs := []channel.AgentRecord{
		// c1: one node gone, one alive → alive.
		{TenantID: "o1", ClusterID: "c1", AgentID: "a", LastSeen: t0, DisconnectedAt: t0},
		{TenantID: "o1", ClusterID: "c1", AgentID: "b", LastSeen: t0.Add(9 * time.Minute)},
		// c2: both disconnected → lost since the later one.
		{TenantID: "o1", ClusterID: "c2", AgentID: "a", LastSeen: t0, DisconnectedAt: t0, DisplayName: "prod"},
		{TenantID: "o1", ClusterID: "c2", AgentID: "b", LastSeen: t0.Add(2 * time.Minute), DisconnectedAt: t0.Add(2 * time.Minute)},
		// c3: "connected", but its replica stopped refreshing it → lost since its last refresh.
		{TenantID: "o2", ClusterID: "c3", AgentID: "a", LastSeen: t0.Add(-30 * time.Minute)},
		// No tenant: the default org.
		{ClusterID: "c4", AgentID: "a", LastSeen: t0.Add(9 * time.Minute)},
	}
	got := map[string]clusterContact{}
	for _, c := range contactStates(recs, t0.Add(10*time.Minute), 15*time.Minute) {
		got[c.org+"|"+c.cluster] = c
	}
	if c := got["o1|c1"]; !c.alive || !c.since.IsZero() {
		t.Fatalf("c1 = %+v, want alive", c)
	}
	if c := got["o1|c2"]; c.alive || !c.since.Equal(t0.Add(2*time.Minute)) || c.name != "prod" {
		t.Fatalf("c2 = %+v", c)
	}
	if c := got["o2|c3"]; c.alive || !c.since.Equal(t0.Add(-30*time.Minute)) {
		t.Fatalf("c3 = %+v, want lost since its last refresh", c)
	}
	if c, ok := got[auth.DefaultTenantName+"|c4"]; !ok || !c.alive {
		t.Fatalf("c4 = %+v, %v", c, ok)
	}
	// One process owns the records (staleAfter 0): connected is alive, however old.
	for _, c := range contactStates(recs, t0.Add(10*time.Minute), 0) {
		if c.cluster == "c3" && !c.alive {
			t.Fatal("with authoritative records an old connected one must count as alive")
		}
	}
}

func TestOutageLosses(t *testing.T) {
	at := func(org, cluster string, min int) clusterContact {
		return clusterContact{org: org, cluster: cluster, since: t0.Add(time.Duration(min) * time.Minute)}
	}
	// Three orgs within minutes: ours.
	if got := outageLosses([]clusterContact{at("o1", "a", 0), at("o2", "b", 2), at("o3", "c", 4), at("o4", "d", 40)}); !got["o1|a"] || !got["o2|b"] || !got["o3|c"] || got["o4|d"] {
		t.Fatalf("outage = %v", got)
	}
	// Two orgs, or the same org many times: theirs.
	if got := outageLosses([]clusterContact{at("o1", "a", 0), at("o1", "b", 0), at("o1", "c", 1), at("o2", "d", 1)}); len(got) != 0 {
		t.Fatalf("not an outage = %v", got)
	}
}

func TestContactKey(t *testing.T) {
	cluster, since, ok := sinceOfKey(contactKey("6f1c-uid", t0))
	if !ok || cluster != "6f1c-uid" || !since.Equal(t0) {
		t.Fatalf("round trip = %q %v %v", cluster, since, ok)
	}
	if _, _, ok := sinceOfKey("plan:p1"); ok {
		t.Fatal("a plan key read as a contact key")
	}
}

// One process, one org, a team of two: the detector end to end.
func TestContactDetector_LostThenBack(t *testing.T) {
	withMultiTenantMain(t)
	agents := channel.NewMemoryAgentStore()
	notices := bellTestStore(t)
	users := fakeBellUsers{users: []auth.User{{ID: "ana", Role: auth.RoleViewer}, {ID: "bo", Role: auth.RoleAdmin}}}
	leader := true
	d := newContactDetector(agents, notices, newBellNotifier(notices, fakeBellTeams{}, users, nil),
		func(_, cluster string) string { return map[string]string{"c1": "prod"}[cluster] }, func() bool { return leader })
	now := t0
	d.now = func() time.Time { return now }
	d.started = t0
	ctx := context.Background()
	list := func(user string) []usernotify.Notice {
		page, _, _ := notices.List(ctx, "org-1", user, usernotify.ListQuery{Clusters: usernotify.ClusterFilter{All: true}})
		return page
	}

	_ = agents.Upsert(&channel.AgentRecord{TenantID: "org-1", ClusterID: "c1", AgentID: "a", FirstSeen: t0, LastSeen: t0})
	_ = agents.MarkDisconnected("c1", "a", t0.Add(time.Minute))

	// Within the boot grace: nothing, however long it has been lost.
	now = t0.Add(4 * time.Minute)
	d.pass(ctx)
	if len(list("ana")) != 0 {
		t.Fatal("notified during the boot grace")
	}
	// Lost for 4 minutes: still inside its 5-minute grace.
	now = t0.Add(5 * time.Minute)
	d.pass(ctx)
	if len(list("ana")) != 0 {
		t.Fatal("notified before the 5-minute grace")
	}
	// Not the leader: another replica reports it.
	now = t0.Add(7 * time.Minute)
	leader = false
	d.pass(ctx)
	if len(list("ana")) != 0 {
		t.Fatal("a replica without the lease notified")
	}
	leader = true
	d.pass(ctx)
	lost := list("ana")
	if len(lost) != 1 || lost[0].Kind != usernotify.KindClusterLost || lost[0].Title != "prod lost contact" || lost[0].NeedsAction {
		t.Fatalf("lost = %+v", lost)
	}
	if lost[0].DedupeKey != contactKey("c1", t0.Add(time.Minute)) || len(list("bo")) != 1 {
		t.Fatalf("key %q, bo %d", lost[0].DedupeKey, len(list("bo")))
	}
	// Later passes leave it as it is.
	now = t0.Add(20 * time.Minute)
	d.pass(ctx)
	if again := list("ana"); len(again) != 1 || !again[0].UpdatedAt.Equal(lost[0].UpdatedAt) {
		t.Fatalf("a later pass moved the notice: %+v", again)
	}
	_ = notices.MarkRead(ctx, "org-1", "ana", lost[0].ID, now)

	// The agent is back: the same notice, now cluster_back, still read.
	_ = agents.Upsert(&channel.AgentRecord{TenantID: "org-1", ClusterID: "c1", AgentID: "a", FirstSeen: now, LastSeen: now})
	now = t0.Add(25 * time.Minute)
	d.pass(ctx)
	back := list("ana")
	if len(back) != 1 || back[0].ID != lost[0].ID || back[0].Kind != usernotify.KindClusterBack || back[0].ReadAt == nil {
		t.Fatalf("back = %+v", back)
	}
	if back[0].Title != "prod is back in contact" || back[0].Body != "An agent reconnected after 24 minutes without contact." {
		t.Fatalf("back text = %q / %q", back[0].Title, back[0].Body)
	}
	// And only once.
	d.pass(ctx)
	if again := list("ana"); !again[0].UpdatedAt.Equal(back[0].UpdatedAt) {
		t.Fatal("the back notice was rewritten on the next pass")
	}
}

// Three organizations losing contact in the same minutes is KubeBolt's
// outage (N12): the bell stays quiet.
func TestContactDetector_OurOutageIsQuiet(t *testing.T) {
	withMultiTenantMain(t)
	agents := channel.NewMemoryAgentStore()
	notices := bellTestStore(t)
	users := fakeBellUsers{users: []auth.User{{ID: "ana", Role: auth.RoleAdmin}}}
	d := newContactDetector(agents, notices, newBellNotifier(notices, fakeBellTeams{}, users, nil), nil, nil)
	d.now = func() time.Time { return t0.Add(30 * time.Minute) }
	d.started = t0
	for i, org := range []string{"o1", "o2", "o3"} {
		c := "c" + org
		_ = agents.Upsert(&channel.AgentRecord{TenantID: org, ClusterID: c, AgentID: "a", FirstSeen: t0, LastSeen: t0})
		_ = agents.MarkDisconnected(c, "a", t0.Add(time.Duration(i)*time.Minute))
	}
	d.pass(context.Background())
	for _, org := range []string{"o1", "o2", "o3"} {
		page, _, _ := notices.List(context.Background(), org, "ana", usernotify.ListQuery{Clusters: usernotify.ClusterFilter{All: true}})
		if len(page) != 0 {
			t.Fatalf("%s was told about our own outage: %+v", org, page)
		}
	}
}

// A single-org install keys every request under the default org's name, while
// the agent records carry the org's generated id: the states must use the
// former, or the bell writes where nobody reads.
func TestContactStates_SingleOrgUsesTheRequestKey(t *testing.T) {
	recs := []channel.AgentRecord{{TenantID: "e84d526e-uuid", ClusterID: "c1", AgentID: "a", LastSeen: t0, DisconnectedAt: t0}}
	states := contactStates(recs, t0.Add(10*time.Minute), 0)
	if len(states) != 1 || states[0].org != auth.DefaultTenantName {
		t.Fatalf("states = %+v, want the default org's key", states)
	}
}
