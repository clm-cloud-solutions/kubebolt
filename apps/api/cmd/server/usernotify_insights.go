package main

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/models"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

// Critical insights in the bell (insight_critical).
//
// Every new critical insight of a cluster reaches the whole team that owns it,
// viewers included (N9). It is informative and never raises the red counter.
// A muted insight still arrives: a critical one pierces the mute, as it does
// everywhere else (piercesMute).
//
// A burst is one notice. Past bellBurstThreshold criticals within
// bellBurstWindow, the rest of the run lands on one notice that counts them,
// keyed burst:<cluster>:<start>. The ones before the threshold already
// arrived on their own. A cluster quiet for a whole window starts fresh.

const (
	bellBurstThreshold = 5
	bellBurstWindow    = 60 * time.Second
)

// burstRun is one cluster's recent criticals.
type burstRun struct {
	times []time.Time // within the window, oldest first
	start time.Time   // first critical of the current burst; zero = no burst
	count int         // criticals in the current burst
	last  time.Time
}

// criticalBursts decides, per (org, cluster), whether a new critical goes out
// alone or onto its burst's notice. In memory, per process: a burst split
// across two replicas becomes two notices, which is acceptable.
type criticalBursts struct {
	mu   sync.Mutex
	runs map[string]*burstRun
	now  func() time.Time
}

func newCriticalBursts() *criticalBursts {
	return &criticalBursts{runs: map[string]*burstRun{}, now: time.Now}
}

// record counts one critical and answers whether it goes out alone, or else
// the burst it belongs to (its start and how many it holds so far).
func (b *criticalBursts) record(key string, threshold int, window time.Duration) (alone bool, start time.Time, count int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	r := b.runs[key]
	if r == nil {
		r = &burstRun{}
		b.runs[key] = r
	}
	// A burst ends when the cluster stays quiet for a whole window.
	if !r.start.IsZero() && now.Sub(r.last) > window {
		r.start, r.count = time.Time{}, 0
	}
	cut := now.Add(-window)
	kept := r.times[:0]
	for _, t := range r.times {
		if t.After(cut) {
			kept = append(kept, t)
		}
	}
	r.times = append(kept, now)
	r.last = now
	switch {
	case !r.start.IsZero():
		r.count++
	case len(r.times) >= threshold:
		r.start, r.count = r.times[0], len(r.times)
	default:
		return true, time.Time{}, 0
	}
	return false, r.start, r.count
}

// bellInsights is the producer the insight hook calls.
type bellInsights struct {
	notifier *usernotify.Notifier
	bursts   *criticalBursts
	// queue carries the writes to one worker, off the engine's goroutine and
	// in order: a burst's count must not go back from 7 to 6.
	queue chan bellInsightJob
}

type bellInsightJob struct {
	org string
	id  string
	msg usernotify.Message
}

// bellInsightQueue bounds the writes waiting; past it a notice is dropped
// (and logged) rather than stalling the insight engine.
const bellInsightQueue = 512

func newBellInsights(n *usernotify.Notifier) *bellInsights {
	if n == nil {
		return nil
	}
	b := &bellInsights{
		notifier: n,
		bursts:   newCriticalBursts(),
		queue:    make(chan bellInsightJob, bellInsightQueue),
	}
	go b.run()
	return b
}

func (b *bellInsights) run() {
	for j := range b.queue {
		if _, err := b.notifier.Notify(context.Background(), j.org, usernotify.Recipients{ClusterTeam: true}, j.msg); err != nil {
			slog.Warn("bell: critical insight notice failed",
				slog.String("org", j.org), slog.String("insight", j.id), slog.String("error", err.Error()))
		}
	}
}

// criticalMessage is the notice one critical insight, or its burst, makes.
func criticalMessage(in models.Insight, clusterName string, alone bool, start time.Time, count int) usernotify.Message {
	cluster := in.ClusterID
	if alone {
		body := strings.TrimSpace(in.Message)
		if len(body) > 240 {
			body = body[:237] + "…"
		}
		if in.Namespace != "" {
			body = "Namespace " + in.Namespace + ". " + body
		}
		return usernotify.Message{
			Kind: usernotify.KindInsightCritical, DedupeKey: "episode:" + in.ID,
			ClusterID: cluster, ClusterName: clusterName,
			Title: "Critical: " + in.Title, Body: body,
			Link: "/insights/episodes/" + in.ID,
		}
	}
	where := clusterName
	if where == "" {
		where = "a cluster"
	}
	return usernotify.Message{
		Kind:      usernotify.KindInsightCritical,
		DedupeKey: fmt.Sprintf("burst:%s:%d", cluster, start.Unix()),
		ClusterID: cluster, ClusterName: clusterName,
		Title: fmt.Sprintf("%d critical insights on %s", count, where),
		Body:  "Opened in a burst. The first ones also arrived on their own; the Insights page has every one.",
		Link:  "/insights",
	}
}

// resolvedMessage updates the notice of a critical insight that resolved
// (N5: the same episode updates its notice). UpdateOnly: a critical that went
// into a burst, or that someone had turned off, gets no new notice for it.
// It stays read or unread as it was: good news never raises the counter.
func resolvedMessage(in models.Insight, clusterName string) usernotify.Message {
	body := "Resolved"
	if in.ResolvedAt != nil && !in.FirstSeen.IsZero() && in.ResolvedAt.After(in.FirstSeen) {
		body += " after " + durationWords(in.ResolvedAt.Sub(in.FirstSeen))
	}
	body += "."
	if in.Namespace != "" {
		body = "Namespace " + in.Namespace + ". " + body
	}
	return usernotify.Message{
		Kind: usernotify.KindInsightCritical, DedupeKey: "episode:" + in.ID,
		ClusterID: in.ClusterID, ClusterName: clusterName,
		Title: "Resolved: " + in.Title, Body: body,
		Link:       "/insights/episodes/" + in.ID,
		Data:       map[string]any{"resolved": true}, // the web draws it as resolved
		UpdateOnly: true,
	}
}

// onResolvedInsight is wired into the resolved-insight hook. Through the same
// queue as the openings, so a resolution never overtakes its opening.
func (b *bellInsights) onResolvedInsight(clusterName string, in models.Insight) {
	if b == nil || in.Severity != "critical" || in.ID == "" {
		return
	}
	// The key the bell's requests read, not the engine's org id: they
	// differ on a single-org install.
	org := auth.RequestTenantKey(in.TenantID)
	select {
	case b.queue <- bellInsightJob{org: org, id: in.ID, msg: resolvedMessage(in, clusterName)}:
	default:
		slog.Warn("bell: resolved critical dropped, the queue is full",
			slog.String("org", org), slog.String("insight", in.ID))
	}
}

// onNewInsight is wired into the insight hook next to the alert router. Only
// critical insights; the write runs off the engine's goroutine.
func (b *bellInsights) onNewInsight(clusterName string, in models.Insight) {
	if b == nil || in.Severity != "critical" || in.ID == "" {
		return
	}
	// The key the bell's requests read, not the engine's org id: they
	// differ on a single-org install.
	org := auth.RequestTenantKey(in.TenantID)
	alone, start, count := b.bursts.record(org+"|"+in.ClusterID, bellBurstThreshold, bellBurstWindow)
	select {
	case b.queue <- bellInsightJob{org: org, id: in.ID, msg: criticalMessage(in, clusterName, alone, start, count)}:
	default:
		slog.Warn("bell: critical insight dropped, the queue is full",
			slog.String("org", org), slog.String("insight", in.ID))
	}
}
