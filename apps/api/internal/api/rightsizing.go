package api

import (
	"context"
	"errors"
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubebolt/kubebolt/apps/api/internal/cluster"
	"github.com/kubebolt/kubebolt/apps/api/internal/copilot"
	"github.com/kubebolt/kubebolt/apps/api/internal/kobiplan"
	"github.com/kubebolt/kubebolt/apps/api/internal/rightsizing"
)

// GET /right-sizing — the recommendations the Capacity and Cost screens show,
// and the same function behind Kobi's get_right_sizing. See the rightsizing
// package for the rules.

// Usage per container, on the busiest pod of its workload (finding #115):
// each pod's own P95 — and, for memory, its peak — over 7 days, then the
// highest among the workload's pods. A per-pod value is what a manifest sets;
// the engine used to measure the sum of every pod and divide it afterwards.
// The label_replace pair collapses ReplicaSet → Deployment the way
// TopWorkloadsCpu does, after the per-pod reduction so it never merges two
// pods' samples.
func rightSizingContainerQuery(perSeries func(matcher string) string) string {
	return `max by (namespace, workload_kind, workload_name, container) (` +
		`label_replace(label_replace(` + perSeries(`workload_kind="ReplicaSet",workload_name!="",container!=""`) + `, ` +
		`"workload_name", "$1", "workload_name", "^(.+)-[a-z0-9]{6,12}$"), ` +
		`"workload_kind", "Deployment", "workload_kind", "ReplicaSet") ` +
		`or ` + perSeries(`workload_kind=~"StatefulSet|DaemonSet",workload_name!="",container!=""`) +
		`)`
}

var (
	rightSizingCPUQuery = rightSizingContainerQuery(func(m string) string {
		return `quantile_over_time(0.95, rate(container_cpu_usage_seconds_total{` + m + `}[5m])[7d:5m])`
	})
	rightSizingMemQuery = rightSizingContainerQuery(func(m string) string {
		return `quantile_over_time(0.95, container_memory_working_set_bytes{` + m + `}[7d])`
	})
	// The memory peak sizes a memory request (P30): memory cannot be taken
	// back, so a request under the peak invites an eviction.
	rightSizingMemPeakQuery = rightSizingContainerQuery(func(m string) string {
		return `max_over_time(container_memory_working_set_bytes{` + m + `}[7d])`
	})
	// How many hours of usage history the P95 really spans (1h buckets over 7d).
	rightSizingWindowQuery = `count_over_time((count(container_cpu_usage_seconds_total))[7d:1h])`
)

// The P95 queries are 7-day subqueries — heavy. The answer does not move
// minute to minute, so one computation per (org, cluster) serves every reader
// for rightSizingTTL: the screens poll and the tool may be called repeatedly.
const rightSizingTTL = 5 * time.Minute

type rightSizingEntry struct {
	at  time.Time
	res rightsizing.Result
}

var rightSizingCache sync.Map // "tenant|clusterUID" → rightSizingEntry

// computeRightSizing runs the three queries confined to the caller's org and
// the request's cluster and applies the rules to the connector's workloads.
func (h *handlers) computeRightSizing(ctx context.Context, conn *cluster.Connector) (rightsizing.Result, error) {
	res, _, err := h.computeRightSizingAt(ctx, conn)
	return res, err
}

// computeRightSizingAt is computeRightSizing with the moment the answer was
// computed, which a cached answer predates (a plan's engine.computedAt).
func (h *handlers) computeRightSizingAt(ctx context.Context, conn *cluster.Connector) (rightsizing.Result, time.Time, error) {
	uid := h.activeClusterUID(ctx)
	tenant := metricsTenantPinCtx(ctx)
	minHours := h.rightSizingMinHistoryHours(ctx)
	// The minimum is part of the key: a platform admin lowering it sees the
	// change on the next read, not after the cached answer expires.
	key := tenant + "|" + uid + "|" + strconv.Itoa(minHours)
	if v, ok := rightSizingCache.Load(key); ok {
		if e := v.(rightSizingEntry); time.Since(e.at) < rightSizingTTL {
			return e.res, e.at, nil
		}
	}
	scope := func(q string) string { return scopeQueryByTenant(scopeQueryByCluster(q, uid), tenant) }

	in, err := readRightSizingInputs(ctx, scope)
	if err != nil {
		return rightsizing.Result{}, time.Time{}, err
	}
	res := rightsizing.Evaluate(rightSizingWorkloads(conn),
		usageIndex(in.cpu, nil, 1000), // cores → millicores
		usageIndex(in.mem, in.memPeak, 1), in.windowDays, minHours)
	res.MarkProviderManaged(providerManagedWorkloads(conn))
	at := time.Now().UTC()
	rightSizingCache.Store(key, rightSizingEntry{at: at, res: res})
	return res, at, nil
}

// providerManagedWorkloads names, by the engine's key, the workloads a cloud
// provider reconciles: the provider markers a plan excludes as
// provider_managed (kobiplan.DetectOwner), read from the caches' labels and
// annotations (P17, plans-12). The plan also reads EKS's field manager with
// a GET per candidate; the view does without, the EKS label covers its
// add-ons.
func providerManagedWorkloads(conn *cluster.Connector) map[string]string {
	out := map[string]string{}
	add := func(kind string, m metav1.ObjectMeta) {
		if owner, _ := kobiplan.DetectOwner(kobiplan.ObjectFacts{Labels: m.Labels, Annotations: m.Annotations}); owner.Kind == kobiplan.OwnerProvider {
			out[rightsizing.Key(m.Namespace, kind, m.Name)] = owner.Ref
		}
	}
	for _, d := range conn.GetDeployments() {
		add("Deployment", d.ObjectMeta)
	}
	for _, s := range conn.GetStatefulSets() {
		add("StatefulSet", s.ObjectMeta)
	}
	for _, d := range conn.GetDaemonSets() {
		add("DaemonSet", d.ObjectMeta)
	}
	return out
}

// rightSizingMinHistoryHours is the platform's minimum usage history for
// right-sizing (Settings › General), the default when no setting is stored or
// persistence is off.
func (h *handlers) rightSizingMinHistoryHours(ctx context.Context) int {
	if h.settingsRuntime == nil {
		return rightsizing.DefaultMinHistoryHours
	}
	return rightsizing.ClampMinHistoryHours(h.settingsRuntime.General(ctx).RightSizingMinHistoryHours)
}

type rightSizingInputs struct {
	cpu, mem, memPeak []vmRow
	windowDays        *float64 // nil = the store holds no usage history for this cluster
}

// readRightSizingInputs runs the four queries. A failed read of ANY of them is
// an error — including the history window: read as "no history", a timeout on
// that one query made the gate answer "still collecting" (no recommendations)
// over a cluster with weeks of data, and the cache kept that answer for the
// whole TTL. Only an empty answer means there is no history.
func readRightSizingInputs(ctx context.Context, scope func(string) string) (rightSizingInputs, error) {
	var in rightSizingInputs
	var err error
	if in.cpu, err = runInstantQuery(ctx, scope(rightSizingCPUQuery)); err != nil {
		return rightSizingInputs{}, err
	}
	if in.mem, err = runInstantQuery(ctx, scope(rightSizingMemQuery)); err != nil {
		return rightSizingInputs{}, err
	}
	if in.memPeak, err = runInstantQuery(ctx, scope(rightSizingMemPeakQuery)); err != nil {
		return rightSizingInputs{}, err
	}
	rows, err := runInstantQuery(ctx, scope(rightSizingWindowQuery))
	if err != nil {
		return rightSizingInputs{}, err
	}
	if len(rows) > 0 {
		d := rows[0].Value / 24
		in.windowDays = &d
	}
	return in, nil
}

// usageIndex keys each container's usage by rightsizing.ContainerKey: the P95
// from p95, the peak from peak (nil when not read). scale turns the store's
// unit into the engine's.
func usageIndex(p95, peak []vmRow, scale float64) map[string]rightsizing.Usage {
	key := func(r vmRow) string {
		ns, kind, name, c := r.Labels["namespace"], r.Labels["workload_kind"], r.Labels["workload_name"], r.Labels["container"]
		if ns == "" || kind == "" || name == "" || c == "" || math.IsNaN(r.Value) {
			return ""
		}
		return rightsizing.ContainerKey(ns, kind, name, c)
	}
	out := make(map[string]rightsizing.Usage, len(p95))
	for _, r := range p95 {
		if k := key(r); k != "" {
			out[k] = rightsizing.Usage{P95: int64(r.Value*scale + 0.5)}
		}
	}
	for _, r := range peak {
		k := key(r)
		if u, ok := out[k]; ok {
			u.Peak = int64(r.Value*scale + 0.5)
			out[k] = u
		}
	}
	return out
}

// rightSizingWorkloads is every Deployment, StatefulSet and DaemonSet with
// its pods now and its containers' resources as the pods have them: the API
// server's defaults and a LimitRange's values applied, which the pod template
// does not show. Read from the newest pod. A native sidecar (an init
// container that keeps running) is a container: its usage is measured too.
func rightSizingWorkloads(conn *cluster.Connector) []rightsizing.Workload {
	pods := map[string]*corev1.Pod{}
	for _, p := range conn.GetPods() {
		pods[p.Namespace+"/"+p.Name] = p
	}
	var out []rightsizing.Workload
	for _, nsw := range conn.NamespaceWorkloads() {
		for _, ws := range nsw.Workloads {
			var newest *corev1.Pod
			for _, ps := range ws.Pods {
				p := pods[ws.Namespace+"/"+ps.Name]
				if p != nil && (newest == nil || p.CreationTimestamp.After(newest.CreationTimestamp.Time)) {
					newest = p
				}
			}
			if newest == nil {
				continue
			}
			w := rightsizing.Workload{Namespace: ws.Namespace, Kind: ws.Kind, Name: ws.Name, Pods: len(ws.Pods)}
			add := func(c corev1.Container) {
				w.Containers = append(w.Containers, rightsizing.ContainerSpec{
					Name:       c.Name,
					CPURequest: c.Resources.Requests.Cpu().MilliValue(),
					CPULimit:   c.Resources.Limits.Cpu().MilliValue(),
					MemRequest: c.Resources.Requests.Memory().Value(),
					MemLimit:   c.Resources.Limits.Memory().Value(),
				})
			}
			for _, c := range newest.Spec.InitContainers {
				if c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
					add(c)
				}
			}
			for _, c := range newest.Spec.Containers {
				add(c)
			}
			out = append(out, w)
		}
	}
	return out
}

func (h *handlers) handleRightSizing(w http.ResponseWriter, r *http.Request) {
	conn := h.manager.Connector(r.Context())
	if conn == nil {
		respondError(w, http.StatusServiceUnavailable, "cluster not connected")
		return
	}
	res, err := h.computeRightSizing(r.Context(), conn)
	if err != nil {
		respondError(w, http.StatusBadGateway, "metrics storage unreachable")
		return
	}
	respondJSON(w, http.StatusOK, res)
}

var errClusterNotConnected = errors.New("the cluster is not connected, so its workloads cannot be read")

func (h *handlers) rightSizingSourceFor() copilot.RightSizingSource {
	if h.manager == nil {
		return nil
	}
	return rightSizingSource{h: h}
}

// rightSizingSource is get_right_sizing's source: the same computation as
// the endpoint, on the tool call's context.
type rightSizingSource struct{ h *handlers }

func (s rightSizingSource) RightSizing(ctx context.Context) (rightsizing.Result, error) {
	conn := s.h.manager.Connector(ctx)
	if conn == nil {
		return rightsizing.Result{}, errClusterNotConnected
	}
	return s.h.computeRightSizing(ctx, conn)
}
