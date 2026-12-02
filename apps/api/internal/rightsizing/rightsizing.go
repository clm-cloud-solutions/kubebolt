// Package rightsizing is the deterministic right-sizing engine: the rules the
// Capacity and Cost screens show, Kobi's get_right_sizing answers with and
// Kobi Plans write.
//
// It used to live in the browser (apps/web hooks/useRightSizing.ts). Two
// readers — the screens and the tool — must give the same answer, and two
// copies in two languages drift, so the rules live here once and the web asks
// GET /right-sizing.
//
// Deterministic on purpose, not model-driven: a constant rule set is
// predictable and does not change between runs.
//
// # What it measures
//
// Each container on its own, on the busiest pod of its workload: the P95 of
// the window and, for memory, its peak. A value per container and per pod is
// what a manifest sets, so every surface shows the value a person would write
// (finding #115). The engine used to measure the sum of every pod and
// container and divide it afterwards: a DaemonSet got the average of its
// pods, a near-limit pod hid inside the sum, and a pod with two containers
// could not be split at all.
//
// # The rules
//
// Per container, CPU and memory evaluated independently. The usage a rule
// reads is the P95 for CPU, which can be throttled, and the peak for memory,
// which cannot be taken back (P30).
//
//  1. NEAR-LIMIT  limit > 0 && usage ≥ 0.8 × limit              → critical
//     The new limit is usage × 1.5.
//  2. UNDER       request > 0 && usage > request, and the
//     new request is above it by the floor, or the usage is
//     25 % or more over the request                            → warning
//     The workload uses more than it reserves: the scheduler packs its
//     node on a number that is too small (P33). A raise is about the risk
//     of eviction, which a share measures: a pod at 1.9× a 64Mi request is
//     the first one evicted although raising it is 76Mi (P34).
//  3. OVER        request > 0 && usage < 0.5 × request, and the
//     new request is below it by the floor                     → warning
//     A step lowers it by half at most (P32); the next plan continues
//     once this one is verified.
//  4. NO-SPECS    no request and no limit, usage above the floor → info
//
// A new request is the CPU P95 × 1.2 or the memory peak × 1.15, rounded UP
// to 10m / 10Mi and never under 25m / 32Mi (P31). Rounding to the nearest
// used to eat the headroom: 1.2 × a P95 of 21Mi came out as 20Mi.
//
// The floors (50m CPU, 100Mi memory) are per pod: a cut smaller than that is
// not worth a step, nor is a raise, unless the usage is UnderShare of the
// request or more.
package rightsizing

import (
	"math"
	"sort"
	"strings"
)

const (
	// CPUAbsFloorMilli and MemAbsFloorBytes: the smallest change per pod a
	// request rule makes. Below it a percentage means nothing in absolute
	// terms.
	CPUAbsFloorMilli = 50
	MemAbsFloorBytes = 100 * 1024 * 1024

	// CPUMinMilli and MemMinBytes: no suggested request goes below them
	// (P31). 25m is VPA's minimum; 32Mi covers a small controller or a
	// process that sleeps most of the time.
	CPUMinMilli = 25
	MemMinBytes = 32 * 1024 * 1024

	// RequestHeadroom over the CPU P95 for a new request: enough that a
	// small spike is not throttled, not so much that the waste just moves.
	RequestHeadroom = 1.2
	// MemPeakHeadroom over the memory peak for a new request (P30): memory
	// cannot be taken back, so the request covers the most the container
	// used, with room above it.
	MemPeakHeadroom = 1.15
	// LimitHeadroom over the usage for a new limit.
	LimitHeadroom = 1.5
	// MaxCut is the share of a request a single change may take away (P32).
	MaxCut = 0.5

	// NearLimitShare and OverShare are the rules' thresholds.
	NearLimitShare = 0.8
	OverShare      = 0.5
	// UnderShare raises a request the usage exceeds by this much, however
	// small the raise (P34).
	UnderShare = 1.25

	// DefaultMinHistoryHours: below two days of history the P95 has not seen two
	// daily peaks, so a quiet snapshot reads as the steady state. The platform
	// may lower it (Settings › General, floor MinMinHistoryHours) so a trial
	// cluster shows recommendations on its first day; those carry LowConfidence.
	DefaultMinHistoryHours = 48
	// MinMinHistoryHours floors the setting: under half a day the P95 has not
	// seen a single daily peak.
	MinMinHistoryHours = 12
	// MaxMinHistoryHours: the history window is read over 7 days, so a minimum
	// above that would never be met.
	MaxMinHistoryHours = 7 * 24
)

// Severity of a recommendation.
type Severity string

const (
	Critical Severity = "critical"
	Warning  Severity = "warning"
	Info     Severity = "info"
)

// State of one resource.
type State string

const (
	NearLimit State = "near-limit"
	Under     State = "under"
	Over      State = "over"
	NoSpecs   State = "no-specs"
	OK        State = "ok"
)

// urgency orders the states: the most urgent one names a resource that has
// more than one change.
var urgency = map[State]int{NearLimit: 0, Under: 1, Over: 2, NoSpecs: 3, OK: 4}

// Usage is one container's usage on the busiest pod of its workload. CPU in
// millicores, memory in bytes. Peak is 0 when it was not read (CPU).
type Usage struct {
	P95  int64
	Peak int64
}

// ContainerSpec is one container's resources in a pod, as the pods have them
// (defaults and LimitRanges applied). CPU in millicores, memory in bytes; 0
// when unset.
type ContainerSpec struct {
	Name       string
	CPURequest int64
	CPULimit   int64
	MemRequest int64
	MemLimit   int64
}

// Workload is what the engine evaluates: its containers and how many pods it
// runs now.
type Workload struct {
	Namespace  string
	Kind       string
	Name       string
	Pods       int
	Containers []ContainerSpec
}

// Finding is one resource of one container in one pod, or of the whole pod
// in Recommendation.CPU / Mem. CPU in millicores, memory in bytes.
type Finding struct {
	Request int64 `json:"request"`
	Limit   int64 `json:"limit"`
	P95     int64 `json:"p95"`
	// Peak is the most the busiest pod used in the window. Read for memory
	// only; 0 for CPU.
	Peak  int64 `json:"peak,omitempty"`
	State State `json:"state"`
	// SuggestRequest is the new request (under, over, no-specs), 0 when the
	// request stays.
	SuggestRequest int64 `json:"suggestRequest,omitempty"`
	// SuggestLimit is the new limit (near-limit), 0 when the limit stays.
	SuggestLimit int64 `json:"suggestLimit,omitempty"`
	// Capped: the usage would allow a lower request, and the cut was held
	// to half the request (P32). A later plan can go further.
	Capped bool `json:"capped,omitempty"`
}

// ContainerRec is one container's findings.
type ContainerRec struct {
	Name string  `json:"name"`
	CPU  Finding `json:"cpu"`
	Mem  Finding `json:"mem"`
}

// Recommendation is one workload that needs a change.
type Recommendation struct {
	Namespace string   `json:"namespace"`
	Kind      string   `json:"kind"`
	Name      string   `json:"name"`
	Severity  Severity `json:"severity"`
	Reason    string   `json:"reason"`
	// Pods is how many pods the workload runs now. Every value is per pod:
	// a total is the value times Pods.
	Pods int `json:"pods"`
	// CPU and Mem are one pod's containers added up, with the most urgent
	// state among them.
	CPU Finding `json:"cpu"`
	Mem Finding `json:"mem"`
	// Containers are the pod's containers, each with its own findings.
	Containers []ContainerRec `json:"containers"`
	// ManagedBy names the cloud provider that reconciles the workload (aks,
	// eks, gke, addon-manager): nobody else can resize it, so its change is
	// not in the totals (P17, plans-12). Empty for everything else.
	ManagedBy string `json:"managedBy,omitempty"`
}

// Totals is what applying the recommendations would hand back and add, over
// every pod. A workload the provider manages is counted in Count and
// ProviderManaged, never in the amounts.
type Totals struct {
	Count int `json:"count"`
	// Reclaim: what lowering the over-provisioned requests hands back.
	ReclaimCPUMilli int64 `json:"reclaimCpuMilli"`
	ReclaimMemBytes int64 `json:"reclaimMemBytes"`
	// Add: what raising the requests under their usage reserves (P33).
	AddCPUMilli     int64 `json:"addCpuMilli"`
	AddMemBytes     int64 `json:"addMemBytes"`
	ProviderManaged int   `json:"providerManaged,omitempty"`
}

// Result is the whole answer.
type Result struct {
	Recs   []Recommendation `json:"recs"`
	Totals Totals           `json:"totals"`
	// WindowDays is how much history the P95 really spans; nil when unknown.
	WindowDays *float64 `json:"windowDays,omitempty"`
	// InsufficientHistory: the cluster does not yet have MinHistoryHours of usage
	// history (or has none at all), so right-sizing makes NO recommendations. A
	// P95 over too short a window is a quiet snapshot of a barely-run cluster, and
	// acting on it means resizing a workload on no real evidence (finding #74).
	// Consumers show a "collecting samples" state rather than a confident list.
	InsufficientHistory bool `json:"insufficientHistory"`
	// MinHistoryHours is the history this answer required — the platform setting,
	// DefaultMinHistoryHours unless lowered — so every surface says the same
	// number the gate used.
	MinHistoryHours int `json:"minHistoryHours"`
	// LowConfidence: recommendations made from under DefaultMinHistoryHours of
	// history, possible only when the platform lowered the minimum. The P95 has
	// not seen two daily peaks yet; say so next to the numbers.
	LowConfidence bool `json:"lowConfidence,omitempty"`
}

// Key identifies a workload in the usage indexes: namespace/kind/name.
func Key(namespace, kind, name string) string { return namespace + "/" + kind + "/" + name }

// ContainerKey identifies one container of a workload in the usage indexes.
func ContainerKey(namespace, kind, name, container string) string {
	return Key(namespace, kind, name) + "/" + container
}

// Evaluate applies the rules to every workload. cpu and mem are keyed by
// ContainerKey; a container with no sample has no entry. minHistoryHours is
// the platform's minimum history (0 = the default).
func Evaluate(workloads []Workload, cpu, mem map[string]Usage, windowDays *float64, minHistoryHours int) Result {
	minHistoryHours = ClampMinHistoryHours(minHistoryHours)
	// History gate (finding #74): right-sizing needs at least minHistoryHours of
	// usage history to say anything. Below that — or with no samples at all
	// (windowDays nil) — the P95 is a quiet snapshot of a cluster that has barely
	// run, and a recommendation built on it means shrinking a workload on no real
	// evidence. Make no recommendations; report that the data is still collecting.
	if windowDays == nil || *windowDays*24 < float64(minHistoryHours) {
		return Result{Recs: []Recommendation{}, WindowDays: windowDays, InsufficientHistory: true, MinHistoryHours: minHistoryHours}
	}
	lowConfidence := *windowDays*24 < DefaultMinHistoryHours
	recs := []Recommendation{}
	for _, w := range workloads {
		if w.Pods <= 0 || len(w.Containers) == 0 {
			continue
		}
		rec := Recommendation{Namespace: w.Namespace, Kind: w.Kind, Name: w.Name, Pods: w.Pods}
		for _, c := range w.Containers {
			k := ContainerKey(w.Namespace, w.Kind, w.Name, c.Name)
			// A container absent from the index has no sample at all (e.g. just
			// deployed into an otherwise-sampled cluster). That is not a measured
			// zero: an idle container genuinely using ~0 IS over-provisioned, but
			// one never sampled must not be (finding #74).
			cu, cpuHas := cpu[k]
			mu, memHas := mem[k]
			rec.Containers = append(rec.Containers, ContainerRec{
				Name: c.Name,
				CPU:  EvaluateCPU(c.CPURequest, c.CPULimit, cu, cpuHas),
				Mem:  EvaluateMemory(c.MemRequest, c.MemLimit, mu, memHas),
			})
		}
		rec.CPU = podFinding(rec.Containers, func(c ContainerRec) Finding { return c.CPU })
		rec.Mem = podFinding(rec.Containers, func(c ContainerRec) Finding { return c.Mem })
		sev, ok := CombinedSeverity(rec.CPU.State, rec.Mem.State)
		if !ok {
			continue
		}
		rec.Severity = sev
		rec.Reason = describeReason(rec.CPU, rec.Mem)
		recs = append(recs, rec)
	}
	order := map[Severity]int{Critical: 0, Warning: 1, Info: 2}
	sort.SliceStable(recs, func(i, j int) bool {
		if order[recs[i].Severity] != order[recs[j].Severity] {
			return order[recs[i].Severity] < order[recs[j].Severity]
		}
		if a, b := magnitude(recs[i]), magnitude(recs[j]); a != b {
			return a > b
		}
		return Key(recs[i].Namespace, recs[i].Kind, recs[i].Name) < Key(recs[j].Namespace, recs[j].Kind, recs[j].Name)
	})
	res := Result{Recs: recs, WindowDays: windowDays, MinHistoryHours: minHistoryHours, LowConfidence: lowConfidence}
	res.sumTotals()
	return res
}

// rules is how one resource reads its usage and sizes its values.
type rules struct {
	floor int64 // smallest change per pod a request rule makes
	min   int64 // no new request below it
	unit  int64 // values round up to a multiple of it
	// halfUnit rounds half a request: 1m or 1Mi, so 512Mi halves to 256Mi
	// and not to 260Mi.
	halfUnit int64
	usage    func(Usage) int64
	request  func(Usage) float64 // the new request before rounding
}

var (
	cpuRules = rules{
		floor: CPUAbsFloorMilli, min: CPUMinMilli, unit: 10, halfUnit: 1,
		usage:   func(u Usage) int64 { return u.P95 },
		request: func(u Usage) float64 { return float64(u.P95) * RequestHeadroom },
	}
	memRules = rules{
		floor: MemAbsFloorBytes, min: MemMinBytes, unit: 10 * 1024 * 1024, halfUnit: 1024 * 1024,
		usage:   memUsage,
		request: func(u Usage) float64 { return float64(memUsage(u)) * MemPeakHeadroom },
	}
)

// memUsage is the peak, or the P95 when the peak was not read.
func memUsage(u Usage) int64 {
	if u.Peak > 0 {
		return u.Peak
	}
	return u.P95
}

// EvaluateCPU applies the rules to one container's CPU (millicores).
func EvaluateCPU(request, limit int64, u Usage, hasData bool) Finding {
	return evaluate(cpuRules, request, limit, u, hasData)
}

// EvaluateMemory applies the rules to one container's memory (bytes).
func EvaluateMemory(request, limit int64, u Usage, hasData bool) Finding {
	return evaluate(memRules, request, limit, u, hasData)
}

// evaluate applies the rules to one resource of one container. hasData is
// false when the container has no sample at all: then nothing was measured
// and no rule fires (finding #74).
func evaluate(r rules, request, limit int64, u Usage, hasData bool) Finding {
	f := Finding{Request: request, Limit: limit, P95: u.P95, Peak: u.Peak, State: OK}
	if !hasData {
		return f
	}
	used := r.usage(u)
	target := max(r.min, roundUp(r.request(u), r.unit))

	// Near-limit is a share alone. It used to also require the usage to be
	// within the floor of the limit, which for any limit above 500m / 500Mi
	// meant 97 % or more before it fired.
	nearLimit := limit > 0 && float64(used) >= NearLimitShare*float64(limit)
	if nearLimit {
		f.SuggestLimit = roundUp(float64(used)*LimitHeadroom, r.unit)
	}
	switch {
	case request > 0 && used > request && (target-request > r.floor || float64(used) >= UnderShare*float64(request)):
		f.State = Under
		f.SuggestRequest = target
	case request > 0 && float64(used) < OverShare*float64(request) && request-target > r.floor:
		f.State = Over
		halved := roundUp(float64(request)*(1-MaxCut), r.halfUnit)
		f.SuggestRequest = max(target, halved)
		f.Capped = target < halved
	case request == 0 && limit == 0 && used > r.floor:
		f.State = NoSpecs
		f.SuggestRequest = target
	}
	if nearLimit {
		// Near-limit is the most urgent: it names the resource even when the
		// request moves too.
		f.State = NearLimit
	}
	return f
}

// podFinding adds up one resource over a pod's containers. Its suggestions
// are the pod's values after the change: a container that does not change
// counts with what it has.
func podFinding(cs []ContainerRec, of func(ContainerRec) Finding) Finding {
	out := Finding{State: OK}
	var changesRequest, changesLimit bool
	var suggestRequest, suggestLimit int64
	for _, c := range cs {
		f := of(c)
		out.Request += f.Request
		out.Limit += f.Limit
		out.P95 += f.P95
		out.Peak += f.Peak
		if urgency[f.State] < urgency[out.State] {
			out.State = f.State
		}
		out.Capped = out.Capped || f.Capped
		if f.SuggestRequest > 0 {
			changesRequest = true
			suggestRequest += f.SuggestRequest
		} else {
			suggestRequest += f.Request
		}
		if f.SuggestLimit > 0 {
			changesLimit = true
			suggestLimit += f.SuggestLimit
		} else {
			suggestLimit += f.Limit
		}
	}
	if changesRequest {
		out.SuggestRequest = suggestRequest
	}
	if changesLimit {
		out.SuggestLimit = suggestLimit
	}
	return out
}

// roundUp rounds v up to a multiple of unit. Up, never to the nearest: the
// headroom is the point of the suggestion.
func roundUp(v float64, unit int64) int64 {
	if v <= 0 {
		return 0
	}
	return int64(math.Ceil(v/float64(unit))) * unit
}

// MarkProviderManaged names, by Key, the workloads a cloud provider
// reconciles and takes their change out of the totals (P17).
func (r *Result) MarkProviderManaged(managedBy map[string]string) {
	for i := range r.Recs {
		rec := &r.Recs[i]
		rec.ManagedBy = managedBy[Key(rec.Namespace, rec.Kind, rec.Name)]
	}
	r.sumTotals()
}

func (r *Result) sumTotals() {
	r.Totals = Totals{Count: len(r.Recs)}
	for _, rec := range r.Recs {
		if rec.ManagedBy != "" {
			r.Totals.ProviderManaged++
			continue
		}
		pods := int64(rec.Pods)
		for _, c := range rec.Containers {
			cpuFreed, cpuAdded := RequestChange(c.CPU)
			memFreed, memAdded := RequestChange(c.Mem)
			r.Totals.ReclaimCPUMilli += cpuFreed * pods
			r.Totals.ReclaimMemBytes += memFreed * pods
			r.Totals.AddCPUMilli += cpuAdded * pods
			r.Totals.AddMemBytes += memAdded * pods
		}
	}
}

// RequestChange is what one finding's new request hands back (over) or adds
// (under), per pod. A request where there was none (no-specs) is in neither:
// it is a reservation the pod never had, not a change of one.
func RequestChange(f Finding) (freed, added int64) {
	switch f.State {
	case Over:
		return f.Request - f.SuggestRequest, 0
	case Under:
		return 0, f.SuggestRequest - f.Request
	case NearLimit:
		if f.Request > 0 && f.SuggestRequest > f.Request {
			return 0, f.SuggestRequest - f.Request
		}
	}
	return 0, 0
}

// ClampMinHistoryHours resolves the platform's minimum history: 0 (unset) is
// the default, anything else is held to [MinMinHistoryHours, MaxMinHistoryHours]
// — the settings validator refuses values outside it, this only guards a stored
// value from before the bounds.
func ClampMinHistoryHours(h int) int {
	switch {
	case h <= 0:
		return DefaultMinHistoryHours
	case h < MinMinHistoryHours:
		return MinMinHistoryHours
	case h > MaxMinHistoryHours:
		return MaxMinHistoryHours
	}
	return h
}

// CombinedSeverity is the workload's severity from its two resources; false
// when neither needs a change.
func CombinedSeverity(cpu, mem State) (Severity, bool) {
	switch {
	case cpu == NearLimit || mem == NearLimit:
		return Critical, true
	case cpu == Under || mem == Under || cpu == Over || mem == Over:
		return Warning, true
	case cpu == NoSpecs || mem == NoSpecs:
		return Info, true
	}
	return "", false
}

func describeReason(cpu, mem Finding) string {
	var parts []string
	for _, r := range []struct {
		name string
		f    Finding
	}{{"CPU", cpu}, {"Memory", mem}} {
		switch r.f.State {
		case NearLimit:
			parts = append(parts, r.name+" near limit")
			if r.f.SuggestRequest > r.f.Request && r.f.Request > 0 {
				parts = append(parts, r.name+" request below usage")
			}
		case Under:
			parts = append(parts, r.name+" request below usage")
		case Over:
			parts = append(parts, r.name+" over-provisioned")
		}
	}
	if len(parts) == 0 {
		var which []string
		if cpu.State == NoSpecs {
			which = append(which, "CPU")
		}
		if mem.State == NoSpecs {
			which = append(which, "memory")
		}
		if len(which) > 0 {
			parts = append(parts, "No "+strings.Join(which, " / ")+" specs defined")
		}
	}
	return strings.Join(parts, " · ")
}

// magnitude orders recommendations of the same severity by how much they
// move, over every pod: 1m of CPU weighs like 1Mi of memory. The ratio is
// arbitrary; only the order matters.
func magnitude(r Recommendation) float64 {
	var w float64
	for _, c := range r.Containers {
		cf, ca := RequestChange(c.CPU)
		mf, ma := RequestChange(c.Mem)
		w += float64(cf+ca) + float64(mf+ma)/(1024*1024)
	}
	return w * float64(r.Pods)
}
