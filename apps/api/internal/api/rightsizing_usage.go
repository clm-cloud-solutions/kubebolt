package api

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/rightsizing"
)

// Right-sizing reads two things. What the containers used over the last 7
// days comes from VictoriaMetrics: four queries over every pod's series, the
// costly part (about 2.75 s of VictoriaMetrics on an 800-pod cluster). What
// they request today comes from the informer caches, which costs nothing. The
// usage is kept apart and read again at most once an hour: over a 7-day
// window an hour moves it by 0.6 %. Every answer applies the rules to the
// workloads as they are now, so a step applied shows on the next read.
//
// A stale snapshot is served at once while one refresh runs in the
// background: no page waits on the queries except the very first read of a
// cluster, and readers who arrive together share that one read. A refresh
// that fails keeps the snapshot it had and is not tried again for a minute.
// The snapshot lives in this process: a restart reads it again (persisting
// it is later work).
const (
	rightSizingUsageTTL   = time.Hour
	rightSizingUsageRetry = time.Minute
	// rightSizingQueryTimeout bounds one refresh: it no longer runs inside a
	// page's request, so it does not need the dashboards' 15 s.
	rightSizingQueryTimeout = 2 * time.Minute
)

// usageSnapshot is one read of the usage queries.
type usageSnapshot struct {
	// at is the hour the queries were evaluated at: the 7 days end there.
	at         time.Time
	cpu, mem   map[string]rightsizing.Usage
	windowDays *float64
}

type usageEntry struct {
	snap     *usageSnapshot
	inflight chan struct{} // closed when the running read ends
	err      error         // the last read's error, kept while it is recent
	failedAt time.Time
}

// usageCache holds one snapshot per org and cluster.
type usageCache struct {
	mu      sync.Mutex
	ttl     time.Duration
	retry   time.Duration
	now     func() time.Time
	entries map[string]*usageEntry
}

func newUsageCache(ttl, retry time.Duration) *usageCache {
	return &usageCache{ttl: ttl, retry: retry, now: time.Now, entries: map[string]*usageEntry{}}
}

var rightSizingUsage = newUsageCache(rightSizingUsageTTL, rightSizingUsageRetry)

// get returns key's snapshot. A fresh one is returned as it is; a stale one
// too, while read starts in the background (one at a time, not again within
// retry of a failure). Without a snapshot the caller waits for the read, the
// one already running when there is one.
func (c *usageCache) get(key string, read func() (*usageSnapshot, error)) (*usageSnapshot, error) {
	c.mu.Lock()
	e := c.entries[key]
	if e == nil {
		e = &usageEntry{}
		c.entries[key] = e
	}
	now := c.now()
	if e.snap != nil {
		if now.Sub(e.snap.at) >= c.ttl && e.inflight == nil && (e.failedAt.IsZero() || now.Sub(e.failedAt) >= c.retry) {
			c.start(key, e, read)
		}
		snap := e.snap
		c.mu.Unlock()
		return snap, nil
	}
	if e.inflight == nil {
		if !e.failedAt.IsZero() && now.Sub(e.failedAt) < c.retry {
			err := e.err
			c.mu.Unlock()
			return nil, err
		}
		c.start(key, e, read)
	}
	done := e.inflight
	c.mu.Unlock()
	<-done
	c.mu.Lock()
	defer c.mu.Unlock()
	if e.snap != nil {
		return e.snap, nil
	}
	return nil, e.err
}

// start runs read in the background; c.mu is held.
func (c *usageCache) start(key string, e *usageEntry, read func() (*usageSnapshot, error)) {
	done := make(chan struct{})
	e.inflight = done
	go func() {
		snap, err := read()
		c.mu.Lock()
		if err != nil {
			e.err, e.failedAt = err, c.now()
			if e.snap != nil {
				slog.Warn("right-sizing usage refresh failed, keeping the previous snapshot", "key", key, "snapshot_at", e.snap.at, "error", err)
			}
		} else {
			e.snap, e.err, e.failedAt = snap, nil, time.Time{}
		}
		e.inflight = nil
		c.mu.Unlock()
		close(done)
	}()
}

// readUsage runs the usage queries at the last full hour, on a context of its
// own: the page that asked may be gone by the time they answer, and the
// answer still serves the next one.
func readUsage(ctx context.Context, scope func(string) string, now time.Time, minHours int) (*usageSnapshot, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), rightSizingQueryTimeout)
	defer cancel()
	at := now.UTC().Truncate(time.Hour)
	in, err := readRightSizingInputs(ctx, scope, at, minHours)
	if err != nil {
		return nil, err
	}
	return &usageSnapshot{
		at:         at,
		cpu:        usageIndex(in.cpu, nil, 1000), // cores → millicores
		mem:        usageIndex(in.mem, in.memPeak, 1),
		windowDays: in.windowDays,
	}, nil
}
