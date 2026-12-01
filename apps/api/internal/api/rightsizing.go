package api

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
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

// withHistory keeps one pod's measure only when the pod has at least the
// minimum history inside the 7 days: the hours its series has samples. A pod
// that has just started measures its start-up: its CPU P95 over a few samples
// is the start-up burst (an OpenCost pod an hour old read 98m, then 8m), and
// as the busiest pod it set the whole workload's value. The minimum is the
// cluster's own (Settings › General): no third span next to the 7 days. A
// workload none of whose pods has it yet gets no recommendation, as a
// cluster without the history gets none.
func withHistory(measure, metric, matcher string, minHours int) string {
	return fmt.Sprintf(`(%s and count_over_time(%s{%s}[7d:1h]) >= %d)`, measure, metric, matcher, minHours)
}

func rightSizingCPUQuery(minHours int) string {
	return rightSizingContainerQuery(func(m string) string {
		return withHistory(`quantile_over_time(0.95, rate(container_cpu_usage_seconds_total{`+m+`}[5m])[7d:5m])`, "container_cpu_usage_seconds_total", m, minHours)
	})
}

func rightSizingMemQuery(minHours int) string {
	return rightSizingContainerQuery(func(m string) string {
		return withHistory(`quantile_over_time(0.95, container_memory_working_set_bytes{`+m+`}[7d])`, "container_memory_working_set_bytes", m, minHours)
	})
}

// rightSizingMemPeakQuery: the memory peak sizes a memory request (P30):
// memory cannot be taken back, so a request under the peak invites an
// eviction.
func rightSizingMemPeakQuery(minHours int) string {
	return rightSizingContainerQuery(func(m string) string {
		return withHistory(`max_over_time(container_memory_working_set_bytes{`+m+`}[7d])`, "container_memory_working_set_bytes", m, minHours)
	})
}

// How many hours of usage history the P95 really spans (1h buckets over 7d).
var rightSizingWindowQuery = `count_over_time((count(container_cpu_usage_seconds_total))[7d:1h])`

// computeRightSizing applies the rules to the connector's workloads as they
// are now, with the usage of the caller's org and the request's cluster
// (rightsizing_usage.go: read at most once an hour, never inside a page's
// request once a cluster has been read).
func (h *handlers) computeRightSizing(ctx context.Context, conn *cluster.Connector) (rightsizing.Result, error) {
	res, _, err := h.computeRightSizingAt(ctx, conn)
	return res, err
}

// computeRightSizingAt is computeRightSizing with the hour its usage was read
// at (a plan's engine.computedAt).
func (h *handlers) computeRightSizingAt(ctx context.Context, conn *cluster.Connector) (rightsizing.Result, time.Time, error) {
	uid := h.activeClusterUID(ctx)
	tenant := metricsTenantPinCtx(ctx)
	scope := func(q string) string { return scopeQueryByTenant(scopeQueryByCluster(q, uid), tenant) }
	// The minimum history decides which pods count (withHistory): it is part
	// of the key, so a changed setting reads again at once.
	minHours := h.rightSizingMinHistoryHours(ctx)
	usage, err := rightSizingUsage.get(tenant+"|"+uid+"|"+strconv.Itoa(minHours), func() (*usageSnapshot, error) {
		return readUsage(ctx, scope, time.Now(), minHours)
	})
	if err != nil {
		return rightsizing.Result{}, time.Time{}, err
	}
	res := rightsizing.Evaluate(rightSizingWorkloads(conn), usage.cpu, usage.mem, usage.windowDays, minHours)
	res.MarkProviderManaged(providerManagedWorkloads(conn))
	return res, usage.at, nil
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
func readRightSizingInputs(ctx context.Context, scope func(string) string, at time.Time, minHours int) (rightSizingInputs, error) {
	var in rightSizingInputs
	var err error
	query := func(q string) ([]vmRow, error) { return runInstantQueryWith(ctx, rightSizingHTTPClient, scope(q), at) }
	if in.cpu, err = query(rightSizingCPUQuery(minHours)); err != nil {
		return rightSizingInputs{}, err
	}
	if in.mem, err = query(rightSizingMemQuery(minHours)); err != nil {
		return rightSizingInputs{}, err
	}
	if in.memPeak, err = query(rightSizingMemPeakQuery(minHours)); err != nil {
		return rightSizingInputs{}, err
	}
	rows, err := query(rightSizingWindowQuery)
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
			out[k] = rightsizing.Usage{P95: measuredUp(r.Value * scale)}
		}
	}
	for _, r := range peak {
		k := key(r)
		if u, ok := out[k]; ok {
			u.Peak = measuredUp(r.Value * scale)
			out[k] = u
		}
	}
	return out
}

// measuredUp turns a measured usage into whole units, rounded up: rounded to
// the nearest it read 100.226m as 100m, and the new request (×1.2, 120m) came
// out under the P95's own 120.27m. The slack absorbs float noise (0.123 cores
// is 123.00000000000001m, still 123).
func measuredUp(v float64) int64 {
	return int64(math.Ceil(v - 1e-6))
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
