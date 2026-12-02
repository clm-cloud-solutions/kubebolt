package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// clock is a usageCache clock the test moves by hand.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time      { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) add(d time.Duration) { c.mu.Lock(); c.t = c.t.Add(d); c.mu.Unlock() }

func testCache(c *clock) *usageCache {
	u := newUsageCache(time.Hour, time.Minute)
	u.now = c.now
	return u
}

// waitIdle waits until key has no read running.
func waitIdle(t *testing.T, u *usageCache, key string) {
	t.Helper()
	for i := 0; i < 200; i++ {
		u.mu.Lock()
		e := u.entries[key]
		idle := e == nil || e.inflight == nil
		u.mu.Unlock()
		if idle {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("the read never ended")
}

// The first read of a cluster is waited for, once for everyone who asks at
// the same time; within the hour nobody reads again.
func TestUsageCache_FirstReadIsSharedAndHeldForTheHour(t *testing.T) {
	c := &clock{t: time.Date(2026, 12, 1, 14, 37, 0, 0, time.UTC)}
	u := testCache(c)
	var reads atomic.Int32
	release := make(chan struct{})
	read := func() (*usageSnapshot, error) {
		reads.Add(1)
		<-release
		return &usageSnapshot{at: c.now().Truncate(time.Hour)}, nil
	}
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if snap, err := u.get("org|c1", read); err != nil || snap == nil {
				t.Errorf("get = %v, %v", snap, err)
			}
		}()
	}
	time.Sleep(20 * time.Millisecond)
	close(release)
	wg.Wait()
	if n := reads.Load(); n != 1 {
		t.Fatalf("five readers at once ran %d reads, want 1", n)
	}
	c.add(20 * time.Minute) // 14:57: the snapshot (14:00) is under an hour old
	if _, err := u.get("org|c1", read); err != nil || reads.Load() != 1 {
		t.Fatalf("a fresh snapshot was read again: %d reads, %v", reads.Load(), err)
	}
}

// A stale snapshot is answered at once while one refresh runs behind it.
func TestUsageCache_StaleIsServedWhileOneRefreshRuns(t *testing.T) {
	c := &clock{t: time.Date(2026, 12, 1, 14, 10, 0, 0, time.UTC)}
	u := testCache(c)
	old := &usageSnapshot{at: time.Date(2026, 12, 1, 14, 0, 0, 0, time.UTC)}
	if _, err := u.get("k", func() (*usageSnapshot, error) { return old, nil }); err != nil {
		t.Fatal(err)
	}
	c.add(time.Hour) // 15:10: stale
	var reads atomic.Int32
	release := make(chan struct{})
	fresh := &usageSnapshot{at: time.Date(2026, 12, 1, 15, 0, 0, 0, time.UTC)}
	read := func() (*usageSnapshot, error) { reads.Add(1); <-release; return fresh, nil }
	for i := 0; i < 3; i++ {
		got, err := u.get("k", read)
		if err != nil || got != old {
			t.Fatalf("a stale read must answer the old snapshot at once, got %v, %v", got, err)
		}
	}
	close(release)
	waitIdle(t, u, "k")
	if n := reads.Load(); n != 1 {
		t.Fatalf("three stale readers started %d refreshes, want 1", n)
	}
	if got, _ := u.get("k", read); got != fresh {
		t.Fatal("the refreshed snapshot is not served")
	}
}

// A refresh that fails keeps the snapshot and is not tried again within the
// retry; without any snapshot the error is answered, again without a read.
func TestUsageCache_FailuresKeepTheSnapshotAndWait(t *testing.T) {
	c := &clock{t: time.Date(2026, 12, 1, 14, 10, 0, 0, time.UTC)}
	u := testCache(c)
	var reads atomic.Int32
	boom := errors.New("vm down")
	fail := func() (*usageSnapshot, error) { reads.Add(1); return nil, boom }

	if _, err := u.get("empty", fail); !errors.Is(err, boom) {
		t.Fatalf("no snapshot and a failed read: %v", err)
	}
	if _, err := u.get("empty", fail); !errors.Is(err, boom) || reads.Load() != 1 {
		t.Fatalf("within the retry the error is answered without a read: %d reads, %v", reads.Load(), err)
	}
	c.add(2 * time.Minute)
	_, _ = u.get("empty", fail)
	if reads.Load() != 2 {
		t.Fatalf("past the retry it reads again: %d reads", reads.Load())
	}

	old := &usageSnapshot{at: time.Date(2026, 12, 1, 13, 0, 0, 0, time.UTC)}
	if _, err := u.get("held", func() (*usageSnapshot, error) { return old, nil }); err != nil {
		t.Fatal(err)
	}
	reads.Store(0)
	got, err := u.get("held", fail) // 14:12: stale, a refresh starts and fails
	waitIdle(t, u, "held")
	if err != nil || got != old {
		t.Fatalf("stale snapshot = %v, %v", got, err)
	}
	if got, err := u.get("held", fail); err != nil || got != old || reads.Load() != 1 {
		t.Fatalf("after a failed refresh the old snapshot stays, with no new read in the retry: %v, %v, %d reads", got, err, reads.Load())
	}
}

// The usage queries are evaluated at the last full hour, on the right-sizing
// client: every replica reads the same 7 days.
func TestReadUsage_EvaluatesAtTheLastFullHour(t *testing.T) {
	var mu sync.Mutex
	var times []string
	vm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		times = append(times, r.URL.Query().Get("time"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[]}}`))
	}))
	defer vm.Close()
	t.Setenv("KUBEBOLT_METRICS_STORAGE_URL", vm.URL)

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // the page that asked is gone: the read goes on
	snap, err := readUsage(ctx, identityScope, time.Date(2026, 12, 1, 14, 37, 12, 0, time.UTC), 48)
	if err != nil {
		t.Fatal(err)
	}
	hour := time.Date(2026, 12, 1, 14, 0, 0, 0, time.UTC)
	if !snap.at.Equal(hour) {
		t.Fatalf("snapshot at %v, want %v", snap.at, hour)
	}
	want := strconv.FormatInt(hour.Unix(), 10)
	if len(times) != 4 {
		t.Fatalf("%d queries, want 4", len(times))
	}
	for _, got := range times {
		if got != want {
			t.Fatalf("query evaluated at %q, want %q", got, want)
		}
	}
}
