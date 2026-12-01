package kobiplan

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"

	"github.com/kubebolt/kubebolt/apps/api/internal/costmodel"
	"github.com/kubebolt/kubebolt/apps/api/internal/rightsizing"
)

// The right-sizing plan builder (plans-03): the engine's recommendations, the
// workloads as the cluster has them and the node prices go in; a plan comes
// out whose every number came from them. Pure: the caller reads the cluster,
// the metrics store and the exchange rate, this decides.

// PlanTTL is how long a plan nobody exported stays a draft (P5).
const PlanTTL = 7 * 24 * time.Hour

// Verification checks of a right-sizing step, run 24 h after it is applied.
var rightsizingChecks = []string{"rollout_complete", "no_oom_killed", "restarts_not_up", "p95_under_80pct_of_limit"}

// Risk reasons. Codes, so the screens can name them in any language.
const (
	RiskReasonStatefulSet   = "statefulset"
	RiskReasonLowConfidence = "low_confidence"
	RiskReasonImposed       = "imposed"
	RiskReasonLowersMemory  = "lowers_memory_request"
	RiskReasonSinglePod     = "single_pod"
	// RiskReasonAdmissionWebhook: it serves an admission webhook that fails
	// closed (failurePolicy Fail, plans-13): short of CPU under load it can
	// miss the timeout, and the API server then rejects what it guards.
	RiskReasonAdmissionWebhook = "admission_webhook"
	// RiskReasonQoSChange: the step takes the pod out of the Guaranteed QoS
	// class (plans-14); under memory pressure it is then killed among the
	// first. The evidence says the request that keeps the class.
	RiskReasonQoSChange = "qos_change"
	RiskReasonDaemonSet = "daemonset"
	// RiskReasonRaisesRequest: the step reserves more than the pod has now
	// (finding #115). The rollout's new pods may wait for a node with room.
	RiskReasonRaisesRequest = "raises_request"
)

// WorkloadFacts is one workload as the cluster has it now.
type WorkloadFacts struct {
	// Type is the resource type of the API paths: deployments, statefulsets
	// or daemonsets.
	Type       string
	Namespace  string
	Name       string
	Generation int64
	Template   corev1.PodSpec
	Object     ObjectFacts
	// Pods is the number of pods the workload runs now: a step's change is
	// per pod, and what it frees or adds is that times Pods.
	Pods int
	// HPA names the HorizontalPodAutoscaler that scales it, if any.
	HPA string
	// Webhooks are the admission webhooks its pods serve (plans-13): the
	// webhook's Service selects them.
	Webhooks []WebhookFacts
}

// WebhookFacts is one admission webhook a workload serves. FailurePolicy
// Fail means the API server rejects the requests the webhook guards when it
// does not answer within TimeoutSeconds.
type WebhookFacts struct {
	Name           string `json:"name"`
	FailurePolicy  string `json:"failurePolicy"`
	TimeoutSeconds int32  `json:"timeoutSeconds"`
}

// Pricing is how units become money.
type Pricing struct {
	// Rates are OpenCost's node prices; none means no money figure.
	Rates costmodel.NodeRates
	// Factor converts OpenCost's currency into Currency (1 when they are the
	// same or when no rate was found and the amount stays unconverted).
	Factor   float64
	Currency string
	Source   string
}

// RightsizingInput is everything a right-sizing plan is built from.
type RightsizingInput struct {
	ID        string
	OrgID     string
	ClusterID string
	Title     string
	Source    Source
	Scope     Scope
	Result    rightsizing.Result
	// ComputedAt is when the engine computed Result.
	ComputedAt time.Time
	// Workloads by rightsizing.Key(namespace, kind, name).
	Workloads map[string]WorkloadFacts
	Pricing   Pricing
	// Planned: workloads that already have a pending step in another live
	// plan, by TargetKey, with that plan's title. They are excluded.
	Planned map[string]string
	// Notes go into the plan as they are (e.g. money left unconverted).
	Notes []string
	Now   time.Time
}

// kindTypes maps the engine's workload kinds to resource types.
var kindTypes = map[string]string{
	"Deployment":  "deployments",
	"StatefulSet": "statefulsets",
	"DaemonSet":   "daemonsets",
}

// ErrInsufficientHistory: the engine has not seen enough history to
// recommend anything, so there is no plan to build (finding #74).
var ErrInsufficientHistory = fmt.Errorf("the cluster does not have enough usage history for right-sizing yet")

// BuildRightsizing builds the plan. It may have no steps: everything the
// engine flagged in scope can be excluded, and the caller then stores
// nothing and tells why.
func BuildRightsizing(in RightsizingInput) (Plan, error) {
	if in.Result.InsufficientHistory {
		return Plan{}, ErrInsufficientHistory
	}
	p := Plan{
		ID: in.ID, OrgID: in.OrgID, ClusterID: in.ClusterID, Title: in.Title,
		Kind:      KindRightsizing,
		Scope:     normalizeScope(in.Scope),
		Version:   1,
		Status:    StatusDraft,
		CreatedAt: in.Now,
		Source:    in.Source,
		ExpiresAt: in.Now.Add(PlanTTL),
		Exports:   []Export{},
		Engine: Engine{
			Name:            "rightsizing",
			Percentile:      0.95,
			MinHistoryHours: in.Result.MinHistoryHours,
			LowConfidence:   in.Result.LowConfidence,
			ComputedAt:      in.ComputedAt,
		},
		Steps:    []Step{},
		Excluded: []Exclusion{},
		Notes:    []Note{},
	}
	if in.Result.WindowDays != nil {
		p.Engine.WindowDays = math.Round(*in.Result.WindowDays*10) / 10
	}
	for _, text := range in.Notes {
		p.Notes = append(p.Notes, Note{Version: 1, At: in.Now, Text: text})
	}

	type candidate struct {
		step       Step
		nearLimit  bool
		engineRank int
	}
	var cands []candidate
	for rank, rec := range in.Result.Recs {
		if !InScope(p.Scope, rec.Namespace, rec.Kind, rec.Name) {
			continue
		}
		w, ok := in.Workloads[rightsizing.Key(rec.Namespace, rec.Kind, rec.Name)]
		if !ok {
			// The engine read the same cache moments ago; a workload gone
			// since has nothing to change.
			continue
		}
		step, nearLimit, excl := rightsizingStep(rec, w, in.Result.LowConfidence)
		if excl == nil {
			if title, ok := in.Planned[TargetKey(step.Target.Type, step.Target.Namespace, step.Target.Name)]; ok {
				excl = &Exclusion{Target: step.Target, Reason: ReasonInLivePlan, Detail: fmt.Sprintf("the live plan %q already has a pending step for it", title)}
			}
		}
		if excl != nil {
			p.Excluded = append(p.Excluded, *excl)
			continue
		}
		cands = append(cands, candidate{step: step, nearLimit: nearLimit, engineRank: rank})
	}

	// Near-limit first: it is the urgent signal. Then by risk, low first; the
	// engine's order (severity, then waste) breaks ties.
	riskOrder := map[RiskLevel]int{RiskLow: 0, RiskMedium: 1, RiskHigh: 2}
	sort.SliceStable(cands, func(i, j int) bool {
		a, b := cands[i], cands[j]
		if a.nearLimit != b.nearLimit {
			return a.nearLimit
		}
		if a.nearLimit {
			return a.engineRank < b.engineRank
		}
		if riskOrder[a.step.Risk] != riskOrder[b.step.Risk] {
			return riskOrder[a.step.Risk] < riskOrder[b.step.Risk]
		}
		return a.engineRank < b.engineRank
	})

	var money, addedMoney float64
	var added Savings
	price := func(cpu, mem int64) float64 {
		return costmodel.Round2(costmodel.MonthlySavings(cpu, mem, in.Pricing.Rates) * in.Pricing.Factor)
	}
	for i, c := range cands {
		s := c.step
		s.Order = i + 1
		s.ID = fmt.Sprintf("s%d", i+1)
		if in.Pricing.Rates.Available() {
			v := price(s.Impact.Estimated.CPUMilli, s.Impact.Estimated.MemBytes)
			// The total is the sum of the amounts the steps show, so the two
			// add up on screen (rounding the total apart drifted a cent).
			money += v
			s.Impact.Estimated.Money = &Money{Monthly: v, Currency: in.Pricing.Currency, Source: in.Pricing.Source}
			if s.Impact.Adds != nil {
				a := price(s.Impact.Adds.CPUMilli, s.Impact.Adds.MemBytes)
				addedMoney += a
				s.Impact.Adds.Money = &Money{Monthly: a, Currency: in.Pricing.Currency, Source: in.Pricing.Source}
			}
		}
		p.Impact.Estimated.CPUMilli += s.Impact.Estimated.CPUMilli
		p.Impact.Estimated.MemBytes += s.Impact.Estimated.MemBytes
		if s.Impact.Adds != nil {
			added.CPUMilli += s.Impact.Adds.CPUMilli
			added.MemBytes += s.Impact.Adds.MemBytes
		}
		p.Steps = append(p.Steps, s)
	}
	if in.Pricing.Rates.Available() {
		p.Impact.Estimated.Money = &Money{Monthly: costmodel.Round2(money), Currency: in.Pricing.Currency, Source: in.Pricing.Source}
		if added.CPUMilli > 0 || added.MemBytes > 0 {
			added.Money = &Money{Monthly: costmodel.Round2(addedMoney), Currency: in.Pricing.Currency, Source: in.Pricing.Source}
		}
	} else {
		p.Impact.Estimated.MoneyUnavailable = MoneyNoCostData
	}
	if added.CPUMilli > 0 || added.MemBytes > 0 {
		// What the raised requests reserve (P33): a plan says what it adds
		// as well as what it frees, never one netted against the other.
		p.Impact.Adds = &added
	}

	sort.SliceStable(p.Excluded, func(i, j int) bool {
		a, b := p.Excluded[i], p.Excluded[j]
		if a.Reason != b.Reason {
			return a.Reason < b.Reason
		}
		if a.Target.Namespace != b.Target.Namespace {
			return a.Target.Namespace < b.Target.Namespace
		}
		return a.Target.Name < b.Target.Name
	})
	p.ContentHash = ContentHash(p)
	return p, p.Validate()
}

// rightsizingStep turns one recommendation into a step, or says why not.
//
// Each container gets the engine's value for it, per pod (finding #115): the
// engine measures every container on the busiest pod, so a step writes what
// the engine says and nothing divides it. A request goes down (over) or up
// (under its usage), a limit goes up (near it).
func rightsizingStep(rec rightsizing.Recommendation, w WorkloadFacts, lowConfidence bool) (Step, bool, *Exclusion) {
	owner, marker := DetectOwner(w.Object)
	target := Target{Type: w.Type, Namespace: w.Namespace, Name: w.Name, Owner: &owner}
	exclude := func(reason ExclusionReason, detail string) (Step, bool, *Exclusion) {
		return Step{}, false, &Exclusion{Target: target, Reason: reason, Detail: detail}
	}
	switch owner.Kind {
	case OwnerProvider:
		return exclude(ReasonProviderManaged, marker)
	case OwnerOperator:
		return exclude(ReasonOperatorManaged, owner.Ref+" reconciles it; the change belongs in that resource")
	}
	if !actionable(rec.CPU) && !actionable(rec.Mem) {
		return exclude(ReasonNoEngineValue, noValueDetail(rec))
	}
	if w.HPA != "" {
		return exclude(ReasonHPATarget, "HorizontalPodAutoscaler "+w.HPA+" scales it on utilization, which a new request moves")
	}
	pods := int64(max(w.Pods, rec.Pods))

	var params, before, rollback []ContainerResources
	var freed, added Savings
	var nearLimit, lowersMemory, raisesRequest, capped bool
	var cpuNote, memNote, cpuLimitNote, memLimitNote bool
	spec := w.Template
	for _, cr := range rec.Containers {
		c, init, ok := templateContainer(w.Template, cr.Name)
		if !ok {
			continue
		}
		change := ContainerResources{Container: c.Name, InitContainer: init}
		back := ContainerResources{Container: c.Name, InitContainer: init}
		for _, r := range []struct {
			name corev1.ResourceName
			f    rightsizing.Finding
		}{{corev1.ResourceCPU, cr.CPU}, {corev1.ResourceMemory, cr.Mem}} {
			// The limit first: a raised request may need the raised limit.
			newLimit, hasLimit := quantityValue(c.Resources.Limits, r.name)
			if r.f.SuggestLimit > newLimit && hasLimit {
				setResource(&change.Limits, r.name, quantity(r.name, r.f.SuggestLimit))
				setResource(&back.Limits, r.name, quantityString(c.Resources.Limits, r.name))
				newLimit = r.f.SuggestLimit
				nearLimit = true
				if r.name == corev1.ResourceCPU {
					cpuLimitNote = true
				} else {
					memLimitNote = true
				}
			}
			now, hasRequest := quantityValue(c.Resources.Requests, r.name)
			if !hasRequest || r.f.SuggestRequest <= 0 || r.f.SuggestRequest == now {
				// No request in the spec: the pods get it from a LimitRange or
				// from the limit, and there is nothing to roll back to.
				continue
			}
			// The limit the pod will have: the spec's, raised or not, else the
			// one a LimitRange gives it. A request above it is refused.
			limitAfter := r.f.Limit
			if hasLimit {
				limitAfter = newLimit
			}
			if limitAfter > 0 && r.f.SuggestRequest > limitAfter {
				continue
			}
			setResource(&change.Requests, r.name, quantity(r.name, r.f.SuggestRequest))
			setResource(&back.Requests, r.name, quantityString(c.Resources.Requests, r.name))
			if r.f.Capped {
				capped = true
			}
			if r.name == corev1.ResourceCPU {
				cpuNote = true
			} else {
				memNote = true
			}
			delta := (r.f.SuggestRequest - now) * pods
			switch {
			case delta < 0 && r.name == corev1.ResourceCPU:
				freed.CPUMilli += -delta
			case delta < 0:
				freed.MemBytes += -delta
				lowersMemory = true
			case r.name == corev1.ResourceCPU:
				added.CPUMilli += delta
				raisesRequest = true
			default:
				added.MemBytes += delta
				raisesRequest = true
			}
		}
		if change.Requests == nil && change.Limits == nil {
			continue
		}
		params = append(params, change)
		rollback = append(rollback, back)
		before = append(before, ContainerResources{Container: c.Name, InitContainer: init,
			Requests: resourcesOf(c.Resources.Requests), Limits: resourcesOf(c.Resources.Limits)})
		spec = withChange(spec, change)
	}
	if len(params) == 0 {
		return exclude(ReasonNoEngineValue, "the values come from a LimitRange or already match, so the spec has nothing to change")
	}

	paramsJSON, _ := json.Marshal(SetResourcesParams{Containers: params})
	beforeJSON, _ := json.Marshal(SetResourcesParams{Containers: before})
	rollbackJSON, _ := json.Marshal(SetResourcesParams{Containers: rollback})
	ev := map[string]any{
		"cpu":        findingEvidence(rec.CPU),
		"mem":        findingEvidence(rec.Mem),
		"containers": containersEvidence(rec.Containers),
		"pods":       w.Pods,
	}
	if closed := failClosed(w.Webhooks); len(closed) > 0 {
		ev["webhooks"] = closed
	}
	qos := podQoSChange(w.Template, spec, params)
	if qos != nil {
		ev["qos"] = qos
	}
	evidence, _ := json.Marshal(ev)

	risk, reasons := rightsizingRisk(w, lowConfidence, lowersMemory, raisesRequest, qos != nil && qos.Before == QoSGuaranteed)
	var how []string
	if cpuNote {
		how = append(how, fmt.Sprintf("CPU request P95 ×%s", decimal(rightsizing.RequestHeadroom)))
	}
	if memNote {
		how = append(how, fmt.Sprintf("memory request peak ×%s", decimal(rightsizing.MemPeakHeadroom)))
	}
	if cpuLimitNote {
		how = append(how, fmt.Sprintf("CPU limit P95 ×%s", decimal(rightsizing.LimitHeadroom)))
	}
	if memLimitNote {
		how = append(how, fmt.Sprintf("memory limit peak ×%s", decimal(rightsizing.LimitHeadroom)))
	}
	if capped {
		how = append(how, "cut held to half")
	}
	podWords := fmt.Sprintf("%d pods", w.Pods)
	if w.Pods == 1 {
		podWords = "1 pod"
	}
	// The engine's window is 7 days, as the Capacity screen says; how much of
	// it a younger cluster has is engine.windowDays, and the plan keeps it there.
	provenance := fmt.Sprintf("rightsizing · 7 d, busiest pod · %s · %s", strings.Join(how, " · "), podWords)

	impact := Impact{Estimated: freed}
	if added.CPUMilli > 0 || added.MemBytes > 0 {
		impact.Adds = &added
	}
	return Step{
		Action:       ActionSetResources,
		Target:       target,
		Params:       paramsJSON,
		Before:       beforeJSON,
		Evidence:     evidence,
		Precondition: Precondition{SpecHash: SpecHash(w.Template), Generation: w.Generation},
		Verification: Verification{Window: "24h", Checks: append([]string(nil), rightsizingChecks...)},
		Rollback:     &Rollback{Action: ActionSetResources, Params: rollbackJSON},
		Risk:         risk,
		RiskReasons:  reasons,
		Impact:       impact,
		Provenance:   provenance,
		Status:       StepPending,
	}, nearLimit, nil
}

// templateContainer finds a container of the pod template by name: a regular
// container, or a native sidecar (an init container that keeps running).
func templateContainer(spec corev1.PodSpec, name string) (corev1.Container, bool, bool) {
	for _, c := range spec.Containers {
		if c.Name == name {
			return c, false, true
		}
	}
	for _, c := range spec.InitContainers {
		if c.Name == name && c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			return c, true, true
		}
	}
	return corev1.Container{}, false, false
}

// quantityValue reads a resource from a list in the engine's unit
// (millicores, bytes); false when the list does not set it.
func quantityValue(rl corev1.ResourceList, name corev1.ResourceName) (int64, bool) {
	q, ok := rl[name]
	if !ok {
		return 0, false
	}
	if name == corev1.ResourceCPU {
		return q.MilliValue(), true
	}
	return q.Value(), true
}

func quantityString(rl corev1.ResourceList, name corev1.ResourceName) string {
	q := rl[name]
	return q.String()
}

func setResource(r **Resources, name corev1.ResourceName, val string) {
	if *r == nil {
		*r = &Resources{}
	}
	if name == corev1.ResourceCPU {
		(*r).CPU = &val
	} else {
		(*r).Memory = &val
	}
}

// podQoSChange is what the step does to the pod's QoS class, with every
// container's change applied. With one container, the request that keeps the
// class (qosChange); with more, the classes alone.
func podQoSChange(before, after corev1.PodSpec, changes []ContainerResources) *QoSChange {
	if len(changes) == 1 {
		return qosChange(before, changes[0])
	}
	b, a := QoSClass(before), QoSClass(after)
	if b == a {
		return nil
	}
	return &QoSChange{Before: b, After: a}
}

func containersEvidence(cs []rightsizing.ContainerRec) []map[string]any {
	out := make([]map[string]any, 0, len(cs))
	for _, c := range cs {
		out = append(out, map[string]any{"name": c.Name, "cpu": findingEvidence(c.CPU), "mem": findingEvidence(c.Mem)})
	}
	return out
}

// rightsizingRisk applies the spec's fixed rules: high for a StatefulSet, an
// imposed value or low confidence; medium for a lower memory request, a
// raised request, a single pod or a DaemonSet; low otherwise. Every reason that applies is
// listed, not only the one that set the level.
func rightsizingRisk(w WorkloadFacts, lowConfidence, lowersMemory, raisesRequest, leavesGuaranteed bool) (RiskLevel, []string) {
	var high, medium []string
	if leavesGuaranteed {
		high = append(high, RiskReasonQoSChange)
	}
	if w.Type == "statefulsets" {
		high = append(high, RiskReasonStatefulSet)
	}
	if lowConfidence {
		high = append(high, RiskReasonLowConfidence)
	}
	if len(failClosed(w.Webhooks)) > 0 {
		high = append(high, RiskReasonAdmissionWebhook)
	}
	if lowersMemory {
		medium = append(medium, RiskReasonLowersMemory)
	}
	if raisesRequest {
		medium = append(medium, RiskReasonRaisesRequest)
	}
	if w.Pods == 1 {
		medium = append(medium, RiskReasonSinglePod)
	}
	if w.Type == "daemonsets" {
		medium = append(medium, RiskReasonDaemonSet)
	}
	reasons := append(append([]string{}, high...), medium...)
	switch {
	case len(high) > 0:
		return RiskHigh, reasons
	case len(medium) > 0:
		return RiskMedium, reasons
	}
	return RiskLow, reasons
}

// failClosed is the webhooks that fail closed, each name once: the ones the
// risk rests on (a configuration often registers the same webhook several
// times; one that fails open is no risk).
func failClosed(hooks []WebhookFacts) []WebhookFacts {
	var out []WebhookFacts
	seen := map[string]bool{}
	for _, h := range hooks {
		if h.FailurePolicy != "Fail" || seen[h.Name] {
			continue
		}
		seen[h.Name] = true
		out = append(out, h)
	}
	return out
}

// actionable: the finding has a value a step can write.
func actionable(f rightsizing.Finding) bool {
	return f.SuggestRequest > 0 && f.State != rightsizing.NoSpecs || f.SuggestLimit > 0
}

func findingEvidence(f rightsizing.Finding) map[string]any {
	out := map[string]any{"state": f.State, "request": f.Request, "limit": f.Limit, "p95": f.P95}
	if f.Peak > 0 {
		out["peak"] = f.Peak
	}
	if f.SuggestRequest > 0 {
		out["suggestRequest"] = f.SuggestRequest
	}
	if f.SuggestLimit > 0 {
		out["suggestLimit"] = f.SuggestLimit
	}
	if f.Capped {
		out["capped"] = true
	}
	return out
}

// noValueDetail says why a flagged workload is not a step. A container with no
// request or limit does have a value from the engine, a first request, and
// the detail gives it (finding #115): a plan does not write it, because a step
// needs a value to roll back to.
func noValueDetail(rec rightsizing.Recommendation) string {
	if rec.CPU.State == rightsizing.NoSpecs || rec.Mem.State == rightsizing.NoSpecs {
		if first := firstRequests(rec); first != "" {
			return "no requests or limits are set: the engine suggests " + first +
				" per pod, but a plan does not add a first value, since there is nothing to roll back to; set it yourself"
		}
		return "no requests or limits are set, and the engine has no first value for them"
	}
	return "the engine has no value to write for it"
}

// firstRequests: «CPU 80m, memory 1090Mi», container by container when the
// pod has several («prometheus: CPU 80m, memory 1090Mi; …»).
func firstRequests(rec rightsizing.Recommendation) string {
	var out []string
	for _, c := range rec.Containers {
		var vals []string
		if c.CPU.State == rightsizing.NoSpecs && c.CPU.SuggestRequest > 0 {
			vals = append(vals, "CPU "+quantity(corev1.ResourceCPU, c.CPU.SuggestRequest))
		}
		if c.Mem.State == rightsizing.NoSpecs && c.Mem.SuggestRequest > 0 {
			vals = append(vals, "memory "+quantity(corev1.ResourceMemory, c.Mem.SuggestRequest))
		}
		if len(vals) == 0 {
			continue
		}
		v := strings.Join(vals, ", ")
		if len(rec.Containers) > 1 {
			v = c.Name + ": " + v
		}
		out = append(out, v)
	}
	return strings.Join(out, "; ")
}

func resourcesOf(rl corev1.ResourceList) *Resources {
	var r Resources
	if q, ok := rl[corev1.ResourceCPU]; ok {
		s := q.String()
		r.CPU = &s
	}
	if q, ok := rl[corev1.ResourceMemory]; ok {
		s := q.String()
		r.Memory = &s
	}
	if r.CPU == nil && r.Memory == nil {
		return nil
	}
	return &r
}

// quantity writes millicores or bytes the way a person would.
func quantity(name corev1.ResourceName, v int64) string {
	if name == corev1.ResourceCPU {
		return resource.NewMilliQuantity(v, resource.DecimalSI).String()
	}
	return resource.NewQuantity(v, resource.BinarySI).String()
}

// decimal writes a factor with what it needs and no more: 1.2, 1.15, 2.
func decimal(v float64) string {
	return strconv.FormatFloat(v, 'f', -1, 64)
}

// TargetKey names a workload across plans: type/namespace/name.
func TargetKey(typ, namespace, name string) string { return typ + "/" + namespace + "/" + name }

// SameScope says whether two plans look at the same workloads: the same
// namespaces and the same workloads, in any order.
func SameScope(a, b Scope) bool {
	x, y := normalizeScope(a), normalizeScope(b)
	return slices.Equal(x.Namespaces, y.Namespaces) && slices.Equal(x.Workloads, y.Workloads)
}

// HasPendingStep says whether something in the plan is still to be done.
func (p Plan) HasPendingStep() bool {
	for _, s := range p.Steps {
		if s.Status == StepPending {
			return true
		}
	}
	return false
}

func normalizeScope(s Scope) Scope {
	out := Scope{Namespaces: append([]string{}, s.Namespaces...), Workloads: append([]string{}, s.Workloads...)}
	sort.Strings(out.Namespaces)
	sort.Strings(out.Workloads)
	return out
}

// InScope: an empty scope is the whole cluster. A workload is
// namespace/kind/name; the kind may be left out (namespace/name).
func InScope(s Scope, namespace, kind, name string) bool {
	if len(s.Namespaces) == 0 && len(s.Workloads) == 0 {
		return true
	}
	for _, ns := range s.Namespaces {
		if ns == namespace {
			return true
		}
	}
	for _, w := range s.Workloads {
		parts := strings.Split(w, "/")
		switch len(parts) {
		case 2:
			if parts[0] == namespace && parts[1] == name {
				return true
			}
		case 3:
			if parts[0] == namespace && kindMatches(parts[1], kind) && parts[2] == name {
				return true
			}
		}
	}
	return false
}

// kindMatches accepts the kind as the engine writes it (Deployment) or as a
// resource type (deployments, deployment), in any case.
func kindMatches(given, kind string) bool {
	g := strings.ToLower(given)
	k := strings.ToLower(kind)
	return g == k || g == k+"s"
}

// TypeForKind is the resource type of an engine workload kind, "" when the
// kind is not one right-sizing treats.
func TypeForKind(kind string) string { return kindTypes[kind] }
