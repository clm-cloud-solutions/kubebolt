package channel

import (
	"path/filepath"
	"testing"
	"time"

	bolt "go.etcd.io/bbolt"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
)

// TestRegistry_PersistOnRegister verifies the AgentRegistry calls
// Upsert on the wired AgentStore at Register time, including the
// HelloMeta context (capabilities, display name, version).
func TestRegistry_PersistOnRegister(t *testing.T) {
	store := NewMemoryAgentStore()
	r := NewAgentRegistry()
	r.SetStore(store)

	r.SetHelloMeta("c1", "agent-1", HelloMeta{
		Capabilities: []string{"metrics", "kube-proxy"},
		DisplayName:  "kind-test (via agent)",
		AgentVersion: "0.2.0",
	})
	a := NewAgent("c1", "agent-1", "node-a", &auth.AgentIdentity{TenantID: "t1", Mode: auth.ModeIngestToken}, nil, nil)
	r.Register(a)

	recs, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(recs) != 1 {
		t.Fatalf("expected 1 record, got %d", len(recs))
	}
	rec := recs[0]
	if rec.ClusterID != "c1" || rec.AgentID != "agent-1" {
		t.Errorf("wrong key: %+v", rec)
	}
	if rec.NodeName != "node-a" {
		t.Errorf("NodeName = %q, want node-a", rec.NodeName)
	}
	if rec.TenantID != "t1" {
		t.Errorf("TenantID = %q, want t1", rec.TenantID)
	}
	if rec.AuthMode != string(auth.ModeIngestToken) {
		t.Errorf("AuthMode = %q, want ingest-token", rec.AuthMode)
	}
	if rec.DisplayName != "kind-test (via agent)" {
		t.Errorf("DisplayName = %q", rec.DisplayName)
	}
	if rec.AgentVersion != "0.2.0" {
		t.Errorf("AgentVersion = %q", rec.AgentVersion)
	}
	if !rec.HasKubeProxy() {
		t.Errorf("HasKubeProxy() = false; capabilities = %v", rec.Capabilities)
	}
	if !rec.Connected() {
		t.Errorf("expected Connected()=true after Register")
	}
}

// TestRegistry_MarkDisconnectedOnUnregister verifies Unregister bumps
// DisconnectedAt on the persisted record (not delete — we keep records
// for forensics + restart restore).
func TestRegistry_MarkDisconnectedOnUnregister(t *testing.T) {
	store := NewMemoryAgentStore()
	r := NewAgentRegistry()
	r.SetStore(store)

	a := NewAgent("c1", "agent-1", "node-a", nil, nil, nil)
	r.Register(a)
	r.Unregister(a)

	recs, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(recs) != 1 {
		t.Fatalf("expected record retained after Unregister, got %d", len(recs))
	}
	if recs[0].Connected() {
		t.Errorf("expected Connected()=false after Unregister")
	}
	if recs[0].DisconnectedAt.IsZero() {
		t.Errorf("DisconnectedAt should be non-zero")
	}
}

// TestRegistry_StalUnregisterDoesNotOverwriteCurrent — the
// pointer-equality check in Unregister already protects the in-memory
// map; verify it ALSO skips the store write so a stale defer doesn't
// mark a freshly-reconnected record as disconnected.
func TestRegistry_StaleUnregisterDoesNotMarkDisconnected(t *testing.T) {
	store := NewMemoryAgentStore()
	r := NewAgentRegistry()
	r.SetStore(store)

	a1 := NewAgent("c1", "agent-1", "node-a", nil, nil, nil)
	r.Register(a1)
	a2 := NewAgent("c1", "agent-1", "node-a", nil, nil, nil) // same key, new pointer
	r.Register(a2)

	// Stale Unregister of a1 (e.g. its handler exiting after a2's
	// Register evicted it). Should NOT touch a2's record.
	r.Unregister(a1)

	recs, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(recs) != 1 {
		t.Fatalf("expected 1 record, got %d", len(recs))
	}
	if !recs[0].Connected() {
		t.Errorf("a2 marked disconnected by stale a1 Unregister")
	}
}

// TestStore_Prune verifies disconnected records older than `before`
// are removed and connected ones are preserved.
func TestStore_Prune(t *testing.T) {
	store := NewMemoryAgentStore()

	now := time.Now().UTC()
	old := now.Add(-48 * time.Hour)
	recent := now.Add(-1 * time.Hour)

	// Connected — must survive any prune.
	_ = store.Upsert(&AgentRecord{ClusterID: "c1", AgentID: "live", FirstSeen: old, LastSeen: now})
	// Disconnected long ago — should prune.
	_ = store.Upsert(&AgentRecord{ClusterID: "c1", AgentID: "ancient", FirstSeen: old, LastSeen: old, DisconnectedAt: old})
	// Disconnected recently — should NOT prune (within horizon).
	_ = store.Upsert(&AgentRecord{ClusterID: "c1", AgentID: "fresh", FirstSeen: recent, LastSeen: recent, DisconnectedAt: recent})

	removed, err := store.Prune(now.Add(-24 * time.Hour))
	if err != nil {
		t.Fatalf("Prune: %v", err)
	}
	if removed != 1 {
		t.Errorf("removed = %d, want 1 (only 'ancient')", removed)
	}
	recs, _ := store.List()
	ids := make(map[string]bool)
	for _, r := range recs {
		ids[r.AgentID] = true
	}
	if !ids["live"] || !ids["fresh"] || ids["ancient"] {
		t.Errorf("after prune: %v", ids)
	}
}

// TestStore_DeleteCluster: the operator's delete drops the cluster's records,
// connected or not, in both stores — boot restores a cluster for every record
// left. A caller org takes its own records and the tenant-less ones; "" takes
// them all; other clusters and other orgs keep theirs.
func TestStore_DeleteCluster(t *testing.T) {
	bolted := func(t *testing.T) AgentStore {
		db, err := bolt.Open(filepath.Join(t.TempDir(), "test.db"), 0600, &bolt.Options{Timeout: 5 * time.Second})
		if err != nil {
			t.Fatalf("bolt.Open: %v", err)
		}
		t.Cleanup(func() { _ = db.Close() })
		bucket := []byte("agents")
		if err := db.Update(func(tx *bolt.Tx) error { _, err := tx.CreateBucketIfNotExists(bucket); return err }); err != nil {
			t.Fatalf("CreateBucket: %v", err)
		}
		return NewBoltAgentStore(db, bucket)
	}
	stores := map[string]func(*testing.T) AgentStore{
		"memory": func(*testing.T) AgentStore { return NewMemoryAgentStore() },
		"bolt":   bolted,
	}
	for name, open := range stores {
		t.Run(name, func(t *testing.T) {
			store := open(t)
			now := time.Now().UTC()
			for _, rec := range []AgentRecord{
				{ClusterID: "c1", AgentID: "a-live", TenantID: "org-a", FirstSeen: now, LastSeen: now},
				{ClusterID: "c1", AgentID: "a-gone", TenantID: "org-a", FirstSeen: now, LastSeen: now, DisconnectedAt: now},
				{ClusterID: "c1", AgentID: "b", TenantID: "org-b", FirstSeen: now, LastSeen: now},
				{ClusterID: "c1", AgentID: "anon", FirstSeen: now, LastSeen: now},
				{ClusterID: "c10", AgentID: "a", TenantID: "org-a", FirstSeen: now, LastSeen: now},
			} {
				rec := rec
				if err := store.Upsert(&rec); err != nil {
					t.Fatalf("Upsert: %v", err)
				}
			}

			removed, err := store.DeleteCluster("org-a", "c1")
			if err != nil || removed != 3 {
				t.Fatalf("DeleteCluster(org-a, c1) = %d, %v; want 3 (org-a's two + the tenant-less one)", removed, err)
			}
			left := map[string]bool{}
			recs, _ := store.List()
			for _, r := range recs {
				left[r.ClusterID+"/"+r.AgentID] = true
			}
			if len(left) != 2 || !left["c1/b"] || !left["c10/a"] {
				t.Errorf("after DeleteCluster(org-a, c1): %v, want c1/b (org-b) and c10/a (another cluster)", left)
			}

			if removed, err := store.DeleteCluster("", "c1"); err != nil || removed != 1 {
				t.Errorf("DeleteCluster(\"\", c1) = %d, %v; want 1 (every tenant)", removed, err)
			}
			if _, err := store.DeleteCluster("org-a", ""); err == nil {
				t.Error("DeleteCluster with no clusterID should error")
			}
		})
	}
}

// TestBoltAgentStore_MarkAllDisconnected: at boot no agent is connected, so a
// record the previous process left "connected" gets the boot time as its
// disconnect and reaches the prune horizon like any other; one already
// disconnected keeps its own time, and LastSeen is never rewritten.
func TestBoltAgentStore_MarkAllDisconnected(t *testing.T) {
	db, err := bolt.Open(filepath.Join(t.TempDir(), "test.db"), 0600, &bolt.Options{Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("bolt.Open: %v", err)
	}
	defer db.Close()
	bucket := []byte("agents")
	if err := db.Update(func(tx *bolt.Tx) error { _, err := tx.CreateBucketIfNotExists(bucket); return err }); err != nil {
		t.Fatalf("CreateBucket: %v", err)
	}
	store := NewBoltAgentStore(db, bucket)
	seen := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	left := time.Date(2026, 6, 2, 0, 0, 0, 0, time.UTC)
	_ = store.Upsert(&AgentRecord{ClusterID: "c1", AgentID: "never-left", FirstSeen: seen, LastSeen: seen})
	_ = store.Upsert(&AgentRecord{ClusterID: "c1", AgentID: "left", FirstSeen: seen, LastSeen: left, DisconnectedAt: left})

	boot := time.Date(2026, 10, 13, 18, 0, 0, 0, time.UTC)
	stamped, err := store.MarkAllDisconnected(boot)
	if err != nil || stamped != 1 {
		t.Fatalf("MarkAllDisconnected = %d, %v; want 1", stamped, err)
	}
	recs, _ := store.List()
	byID := map[string]AgentRecord{}
	for _, r := range recs {
		byID[r.AgentID] = r
	}
	if got := byID["never-left"]; !got.DisconnectedAt.Equal(boot) || !got.LastSeen.Equal(seen) {
		t.Errorf("never-left = disconnected %v, last seen %v; want %v and %v", got.DisconnectedAt, got.LastSeen, boot, seen)
	}
	if got := byID["left"]; !got.DisconnectedAt.Equal(left) {
		t.Errorf("left = disconnected %v; want its own %v", got.DisconnectedAt, left)
	}

	// The hourly prune passes now-24h. An hour after boot only the June one
	// is past it; a day after boot the one stamped at boot is too.
	horizon := 24 * time.Hour
	if removed, _ := store.Prune(boot.Add(time.Hour - horizon)); removed != 1 {
		t.Errorf("prune an hour after boot removed %d, want 1 (only the one that left in June)", removed)
	}
	if removed, _ := store.Prune(boot.Add(25*time.Hour - horizon)); removed != 1 {
		t.Errorf("prune a day after boot removed %d, want 1 (the one stamped at boot)", removed)
	}
}

// TestBoltAgentStore_RoundTrip exercises the BoltDB-backed store
// against a temporary file: write some records, reopen the file,
// list them back. This is what protects the boot-restore path
// (cluster.Manager.AddAgentProxyCluster after restart) from silent
// drift in the schema or bucket name.
func TestBoltAgentStore_RoundTrip(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")

	bucket := []byte("agents")

	// First open: write 2 records.
	{
		db, err := bolt.Open(dbPath, 0600, &bolt.Options{Timeout: 5 * time.Second})
		if err != nil {
			t.Fatalf("bolt.Open: %v", err)
		}
		err = db.Update(func(tx *bolt.Tx) error {
			_, err := tx.CreateBucketIfNotExists(bucket)
			return err
		})
		if err != nil {
			t.Fatalf("CreateBucket: %v", err)
		}
		store := NewBoltAgentStore(db, bucket)
		now := time.Now().UTC()
		_ = store.Upsert(&AgentRecord{
			ClusterID:    "cluster-1",
			AgentID:      "agent-a",
			NodeName:     "n1",
			TenantID:     "t1",
			Capabilities: []string{"metrics", "kube-proxy"},
			DisplayName:  "kind-1 (via agent)",
			FirstSeen:    now,
			LastSeen:     now,
		})
		_ = store.Upsert(&AgentRecord{
			ClusterID:    "cluster-2",
			AgentID:      "agent-b",
			NodeName:     "n2",
			Capabilities: []string{"metrics"},
			FirstSeen:    now,
			LastSeen:     now,
		})
		_ = db.Close()
	}

	// Second open: read back, verify.
	{
		db, err := bolt.Open(dbPath, 0600, &bolt.Options{Timeout: 5 * time.Second})
		if err != nil {
			t.Fatalf("bolt.Open #2: %v", err)
		}
		defer db.Close()
		store := NewBoltAgentStore(db, bucket)
		recs, err := store.List()
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		if len(recs) != 2 {
			t.Fatalf("expected 2 records after reopen, got %d", len(recs))
		}
		// Sort order is by (cluster_id, agent_id) — cluster-1 first.
		if recs[0].ClusterID != "cluster-1" || recs[1].ClusterID != "cluster-2" {
			t.Errorf("sort order: %+v", recs)
		}
		if !recs[0].HasKubeProxy() {
			t.Errorf("cluster-1 should have kube-proxy capability")
		}
		if recs[1].HasKubeProxy() {
			t.Errorf("cluster-2 has metrics-only — HasKubeProxy should be false")
		}
		// Mark cluster-1 disconnected, verify it persists across the
		// next reopen (test below mimics what a deploy would do).
		if err := store.MarkDisconnected("cluster-1", "agent-a", time.Now().UTC()); err != nil {
			t.Fatalf("MarkDisconnected: %v", err)
		}
		recs, _ = store.List()
		for _, r := range recs {
			if r.AgentID == "agent-a" && r.Connected() {
				t.Errorf("agent-a still Connected after MarkDisconnected")
			}
		}
	}
}

// TestRegistry_SetStoreNil — disabling persistence after the fact
// (e.g. if main.go decides to run without auth). Subsequent
// Register/Unregister must not panic and the previously-written
// records stay where they were.
func TestRegistry_SetStoreNil(t *testing.T) {
	store := NewMemoryAgentStore()
	r := NewAgentRegistry()
	r.SetStore(store)

	a := NewAgent("c1", "agent-1", "node-a", nil, nil, nil)
	r.Register(a)

	r.SetStore(nil)
	a2 := NewAgent("c2", "agent-2", "node-b", nil, nil, nil)
	r.Register(a2)
	r.Unregister(a)

	recs, _ := store.List()
	// Only the first record should be in the store; the second
	// Register happened with store=nil so it wasn't persisted. The
	// Unregister of `a` ALSO happened with store=nil so it didn't
	// flip a's DisconnectedAt.
	if len(recs) != 1 {
		t.Errorf("expected 1 record, got %d", len(recs))
	}
	if !recs[0].Connected() {
		t.Errorf("a's record marked disconnected — should be untouched after SetStore(nil)")
	}
}

// connStore records which disconnect path the registry took.
type connStore struct {
	*MemoryAgentStore
	plain       int
	connections []time.Time
}

func (c *connStore) MarkDisconnected(clusterID, agentID string, at time.Time) error {
	c.plain++
	return c.MemoryAgentStore.MarkDisconnected(clusterID, agentID, at)
}

func (c *connStore) MarkConnectionDisconnected(_, _ string, connectedAt, _ time.Time) (bool, error) {
	c.connections = append(c.connections, connectedAt)
	return true, nil
}

// A shared store is asked to mark the leaving connection only, named by when
// it connected (the cross-replica race).
func TestRegistry_SharedStoreMarksOnlyTheLeavingConnection(t *testing.T) {
	store := &connStore{MemoryAgentStore: NewMemoryAgentStore()}
	r := NewAgentRegistry()
	r.SetStore(store)
	connected := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	a := &Agent{ClusterID: "c1", AgentID: "a1", Connected: connected}
	r.Register(a)
	r.Unregister(a)
	if store.plain != 0 || len(store.connections) != 1 || !store.connections[0].Equal(connected) {
		t.Fatalf("plain %d, connections %v", store.plain, store.connections)
	}
}
