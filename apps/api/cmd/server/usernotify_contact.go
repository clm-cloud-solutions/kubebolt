package main

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/kubebolt/kubebolt/apps/api/internal/agent/channel"
	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

// Cluster contact in the bell (cluster_lost / cluster_back).
//
// A cluster has lost contact when none of its agents is alive, according to
// the agent records every replica shares (the agents table in EE), never one
// replica's memory: AgentRegistry.LostSince only sees its own agents. A
// record is alive while it is connected and, on a shared store, its
// replica's liveness heartbeat keeps refreshing it. A connected record nobody
// refreshed for staleAfter belongs to a replica that died with the agent
// attached.
//
// - Lost: no agent alive for contactGrace (N7, 5 min), so that redeploys and
//   reconnects (the agent backs off at most 60 s) say nothing. The whole team
//   that owns the cluster is told. The key is contact:<cluster>:<since>,
//   where since is when its last agent left as the records say. The notice
//   is written CreateOnly, so every pass can repeat it without touching it.
// - Back: an alive agent again. The open loss is found among the org's
//   cluster_lost notices (Store.Keys), so this survives restarts and a new
//   leader. The same notice becomes cluster_back, informative and still read
//   if it was read.
// - KubeBolt's own outage (N12): when contactOutageOrgs organizations or
//   more lost contact within contactOutageSpan of each other, the side that
//   failed is ours. The bell says nothing about those losses and the log
//   says why; the platform's own alerts tell us.
//
// It runs on one replica (a lease in EE) once a minute, and stays quiet for
// contactBootGrace after the process starts, while agents reconnect.

const (
	contactGrace      = 5 * time.Minute
	contactBootGrace  = 5 * time.Minute
	contactPass       = time.Minute
	contactOutageOrgs = 3
	contactOutageSpan = 5 * time.Minute
)

// clusterContact is one (org, cluster) as the records show it.
type clusterContact struct {
	org, cluster, name string
	alive              bool
	since              time.Time // when its last agent stopped being alive
}

// contactStates folds the agent records into one state per (org, cluster).
// staleAfter 0 means the records are authoritative (one process owns them).
func contactStates(recs []channel.AgentRecord, now time.Time, staleAfter time.Duration) []clusterContact {
	type acc struct {
		clusterContact
		nameAt time.Time
	}
	by := map[string]*acc{}
	for _, r := range recs {
		// The key the bell's requests read, not the record's org id: they
		// differ on a single-org install.
		org := auth.RequestTenantKey(r.TenantID)
		key := org + "|" + r.ClusterID
		a := by[key]
		if a == nil {
			a = &acc{clusterContact: clusterContact{org: org, cluster: r.ClusterID}}
			by[key] = a
		}
		if r.DisplayName != "" && r.LastSeen.After(a.nameAt) {
			a.name, a.nameAt = r.DisplayName, r.LastSeen
		}
		switch {
		case r.Connected() && (staleAfter <= 0 || now.Sub(r.LastSeen) <= staleAfter):
			a.alive = true
		case r.Connected():
			if r.LastSeen.After(a.since) {
				a.since = r.LastSeen // its replica stopped refreshing it
			}
		default:
			if r.DisconnectedAt.After(a.since) {
				a.since = r.DisconnectedAt
			}
		}
	}
	out := make([]clusterContact, 0, len(by))
	for _, a := range by {
		c := a.clusterContact
		if c.alive {
			c.since = time.Time{}
		}
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].org != out[j].org {
			return out[i].org < out[j].org
		}
		return out[i].cluster < out[j].cluster
	})
	return out
}

// outageLosses marks the losses that look like KubeBolt's own outage:
// contactOutageOrgs organizations or more lost contact within
// contactOutageSpan of each other.
func outageLosses(lost []clusterContact) map[string]bool {
	out := map[string]bool{}
	for _, c := range lost {
		orgs := map[string]bool{}
		for _, o := range lost {
			d := o.since.Sub(c.since)
			if d < 0 {
				d = -d
			}
			if d <= contactOutageSpan {
				orgs[o.org] = true
			}
		}
		if len(orgs) >= contactOutageOrgs {
			out[c.org+"|"+c.cluster] = true
		}
	}
	return out
}

func contactKey(cluster string, since time.Time) string {
	return "contact:" + cluster + ":" + strconv.FormatInt(since.Unix(), 10)
}

// sinceOfKey reads the loss time back from a contact key.
func sinceOfKey(key string) (string, time.Time, bool) {
	rest, ok := strings.CutPrefix(key, "contact:")
	if !ok {
		return "", time.Time{}, false
	}
	i := strings.LastIndex(rest, ":")
	if i <= 0 {
		return "", time.Time{}, false
	}
	sec, err := strconv.ParseInt(rest[i+1:], 10, 64)
	if err != nil {
		return "", time.Time{}, false
	}
	return rest[:i], time.Unix(sec, 0).UTC(), true
}

func durationWords(d time.Duration) string {
	switch {
	case d < 2*time.Minute:
		return "a minute"
	case d < time.Hour:
		return fmt.Sprintf("%d minutes", int(d/time.Minute))
	case d < 2*time.Hour:
		return "an hour"
	case d < 48*time.Hour:
		return fmt.Sprintf("%d hours", int(d/time.Hour))
	}
	return fmt.Sprintf("%d days", int(d/(24*time.Hour)))
}

// contactDetector runs the passes.
type contactDetector struct {
	agents      channel.AgentStore
	notices     usernotify.Store
	notifier    *usernotify.Notifier
	staleAfter  time.Duration
	clusterName func(org, cluster string) string // the org's name for it, "" if none
	isLeader    func() bool
	now         func() time.Time
	started     time.Time
	log         *slog.Logger
	// backed holds the losses this process already reported back. A copy
	// of a loss can stay cluster_lost for someone who left the team, and
	// Keys keeps listing it; without this the others' notice would be
	// rewritten, and moved to the top, every pass.
	backed map[string]bool
}

func newContactDetector(agents channel.AgentStore, notices usernotify.Store, n *usernotify.Notifier,
	clusterName func(org, cluster string) string, isLeader func() bool) *contactDetector {
	if agents == nil || notices == nil || n == nil {
		return nil
	}
	d := &contactDetector{
		agents: agents, notices: notices, notifier: n,
		clusterName: clusterName, isLeader: isLeader,
		now: time.Now, log: slog.Default(), backed: map[string]bool{},
	}
	// A shared store is refreshed by every replica's heartbeat; missing three
	// beats means that replica is gone. A store one process owns is the
	// truth as it is (it marks every record disconnected at boot).
	if _, ok := agents.(channel.LivenessStore); ok {
		d.staleAfter = 3 * channel.LivenessHeartbeat
	}
	d.started = d.now()
	return d
}

func (d *contactDetector) run(ctx context.Context) {
	if d == nil {
		return
	}
	t := time.NewTicker(contactPass)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			d.pass(ctx)
		}
	}
}

func (d *contactDetector) name(c clusterContact) string {
	if d.clusterName != nil {
		if n := d.clusterName(c.org, c.cluster); n != "" {
			return n
		}
	}
	if c.name != "" {
		return c.name
	}
	if len(c.cluster) > 8 {
		return c.cluster[:8]
	}
	return c.cluster
}

func (d *contactDetector) pass(ctx context.Context) {
	now := d.now()
	if (d.isLeader != nil && !d.isLeader()) || now.Sub(d.started) < contactBootGrace {
		return
	}
	recs, err := d.agents.List()
	if err != nil {
		d.log.Warn("bell: contact pass could not list agents", slog.String("error", err.Error()))
		return
	}
	states := contactStates(recs, now, d.staleAfter)
	var lost []clusterContact
	for _, c := range states {
		if !c.alive && !c.since.IsZero() {
			lost = append(lost, c)
		}
	}
	outage := outageLosses(lost)
	if len(outage) > 0 {
		d.log.Warn("bell: contact lost across organizations at once — treated as a KubeBolt outage, the bell stays quiet about it",
			slog.Int("clusters", len(outage)))
	}

	open := map[string]map[string][]string{} // org → cluster → open loss keys
	openOf := func(org string) map[string][]string {
		if m, ok := open[org]; ok {
			return m
		}
		m := map[string][]string{}
		keys, err := d.notices.Keys(ctx, org, usernotify.KindClusterLost)
		if err != nil {
			d.log.Warn("bell: contact pass could not read open losses", slog.String("org", org), slog.String("error", err.Error()))
		}
		for _, k := range keys {
			if cluster, _, ok := sinceOfKey(k); ok {
				m[cluster] = append(m[cluster], k)
			}
		}
		open[org] = m
		return m
	}

	for _, c := range states {
		name := d.name(c)
		switch {
		case c.alive:
			for _, key := range openOf(c.org)[c.cluster] {
				if d.backed[c.org+"|"+key] {
					continue
				}
				d.backed[c.org+"|"+key] = true
				_, since, _ := sinceOfKey(key)
				d.notify(ctx, c, usernotify.Message{
					Kind: usernotify.KindClusterBack, DedupeKey: key,
					ClusterID: c.cluster, ClusterName: name,
					Title: name + " is back in contact",
					Body:  "An agent reconnected after " + durationWords(now.Sub(since)) + " without contact.",
					Link:  "/clusters",
				})
			}
		case now.Sub(c.since) >= contactGrace && !outage[c.org+"|"+c.cluster]:
			key := contactKey(c.cluster, c.since)
			// An older loss still open came back while nobody watched.
			for _, old := range openOf(c.org)[c.cluster] {
				if old == key || d.backed[c.org+"|"+old] {
					continue
				}
				d.backed[c.org+"|"+old] = true
				d.notify(ctx, c, usernotify.Message{
					Kind: usernotify.KindClusterBack, DedupeKey: old,
					ClusterID: c.cluster, ClusterName: name,
					Title: name + " was back in contact",
					Body:  "An agent reconnected, then contact was lost again.",
					Link:  "/clusters",
				})
			}
			d.notify(ctx, c, usernotify.Message{
				Kind: usernotify.KindClusterLost, DedupeKey: key,
				ClusterID: c.cluster, ClusterName: name,
				Title: name + " lost contact",
				Body: "No agent has been connected for over " + durationWords(contactGrace) +
					". Its pages show the last state KubeBolt saw.",
				Link:       "/clusters",
				CreateOnly: true,
			})
		}
	}
}

func (d *contactDetector) notify(ctx context.Context, c clusterContact, msg usernotify.Message) {
	if _, err := d.notifier.Notify(ctx, c.org, usernotify.Recipients{ClusterTeam: true}, msg); err != nil {
		d.log.Warn("bell: contact notice failed",
			slog.String("org", c.org), slog.String("cluster", c.cluster), slog.String("kind", string(msg.Kind)), slog.String("error", err.Error()))
	}
}
