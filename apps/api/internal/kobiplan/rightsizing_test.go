package kobiplan

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubebolt/kubebolt/apps/api/internal/costmodel"
	"github.com/kubebolt/kubebolt/apps/api/internal/rightsizing"
)

const mi = 1024 * 1024

func specOf(containers ...corev1.Container) corev1.PodSpec {
	return corev1.PodSpec{Containers: containers}
}

func container(name, cpuReq, memReq, cpuLim, memLim string) corev1.Container {
	c := corev1.Container{Name: name, Image: name + ":1"}
	c.Resources.Requests = corev1.ResourceList{}
	c.Resources.Limits = corev1.ResourceList{}
	if cpuReq != "" {
		c.Resources.Requests[corev1.ResourceCPU] = resource.MustParse(cpuReq)
	}
	if memReq != "" {
		c.Resources.Requests[corev1.ResourceMemory] = resource.MustParse(memReq)
	}
	if cpuLim != "" {
		c.Resources.Limits[corev1.ResourceCPU] = resource.MustParse(cpuLim)
	}
	if memLim != "" {
		c.Resources.Limits[corev1.ResourceMemory] = resource.MustParse(memLim)
	}
	return c
}

// Findings are per container and per pod, as the engine gives them
// (finding #115).
func over(request, p95, suggest int64) rightsizing.Finding {
	return rightsizing.Finding{Request: request, P95: p95, State: rightsizing.Over, SuggestRequest: suggest}
}

func ok(request, limit int64) rightsizing.Finding {
	return rightsizing.Finding{Request: request, Limit: limit, State: rightsizing.OK}
}

func cr(name string, cpu, mem rightsizing.Finding) rightsizing.ContainerRec {
	return rightsizing.ContainerRec{Name: name, CPU: cpu, Mem: mem}
}

// rec is a recommendation; its pod-level findings are the first container
// that changes, which is all the builder reads them for.
func rec(ns, kind, name string, pods int, cs ...rightsizing.ContainerRec) rightsizing.Recommendation {
	r := rightsizing.Recommendation{Namespace: ns, Kind: kind, Name: name, Pods: pods, Containers: cs,
		CPU: cs[0].CPU, Mem: cs[0].Mem}
	for _, c := range cs {
		if c.CPU.State != rightsizing.OK {
			r.CPU = c.CPU
		}
		if c.Mem.State != rightsizing.OK {
			r.Mem = c.Mem
		}
	}
	return r
}

func facts(typ, ns, name string, pods int, spec corev1.PodSpec) WorkloadFacts {
	return WorkloadFacts{Type: typ, Namespace: ns, Name: name, Generation: 7, Template: spec, Pods: pods}
}

// fixture is a cluster with one of everything the builder decides on.
func fixture() RightsizingInput {
	window := 6.94
	yes := true
	recs := []rightsizing.Recommendation{
		// 3 pods at 500m/1Gi each; the engine says 120m and 300Mi per pod.
		rec("payments", "Deployment", "api", 3, cr("api", over(500, 100, 120), over(1024*mi, 250*mi, 300*mi))),
		rec("payments", "Deployment", "worker", 2,
			cr("worker", rightsizing.Finding{Request: 200, Limit: 400, P95: 390, State: rightsizing.NearLimit, SuggestLimit: 590}, ok(0, 0))),
		// Near its memory limit and using more than it asks: both move.
		rec("payments", "Deployment", "login", 2,
			cr("login", ok(100, 0), rightsizing.Finding{Request: 256 * mi, Limit: 768 * mi, P95: 669 * mi, Peak: 670 * mi,
				State: rightsizing.NearLimit, SuggestRequest: 780 * mi, SuggestLimit: 1010 * mi})),
		rec("kube-system", "DaemonSet", "azure-cns", 4, cr("cns", over(100, 5, 50), ok(0, 0))),
		rec("shop", "Deployment", "web", 2, cr("web", over(500, 50, 250), ok(0, 0))),
		// Two containers: each gets its own value.
		rec("shop", "Deployment", "sidecar", 2, cr("app", over(250, 10, 125), ok(0, 0)), cr("proxy", ok(250, 0), ok(0, 0))),
		// Using more memory than it asks.
		rec("shop", "Deployment", "starved", 2,
			cr("app", ok(100, 0), rightsizing.Finding{Request: 256 * mi, Limit: 1024 * mi, P95: 600 * mi, Peak: 669 * mi,
				State: rightsizing.Under, SuggestRequest: 780 * mi})),
		rec("shop", "StatefulSet", "db", 1, cr("db", rightsizing.Finding{Request: 2000, P95: 200, State: rightsizing.Over, SuggestRequest: 1000, Capped: true}, ok(0, 0))),
		rec("other", "Deployment", "nospec", 1, cr("x", rightsizing.Finding{P95: 300, State: rightsizing.NoSpecs, SuggestRequest: 360}, ok(0, 0))),
		rec("ops", "Deployment", "managed", 2, cr("m", over(500, 50, 250), ok(0, 0))),
		rec("ops", "Deployment", "limitrange", 2, cr("l", over(500, 50, 250), ok(0, 0))),
	}
	ws := map[string]WorkloadFacts{}
	add := func(kind string, f WorkloadFacts) { ws[rightsizing.Key(f.Namespace, kind, f.Name)] = f }
	api := facts("deployments", "payments", "api", 3, specOf(container("api", "500m", "1Gi", "1", "2Gi")))
	api.Object.Labels = map[string]string{"app.kubernetes.io/managed-by": "Helm"}
	api.Object.Annotations = map[string]string{"meta.helm.sh/release-name": "payments"}
	add("Deployment", api)
	add("Deployment", facts("deployments", "payments", "worker", 2, specOf(container("worker", "200m", "", "400m", ""))))
	add("Deployment", facts("deployments", "payments", "login", 2, specOf(container("login", "100m", "256Mi", "", "768Mi"))))
	cns := facts("daemonsets", "kube-system", "azure-cns", 4, specOf(container("cns", "100m", "", "", "")))
	cns.Object.Labels = map[string]string{"kubernetes.azure.com/managedby": "aks"}
	add("DaemonSet", cns)
	web := facts("deployments", "shop", "web", 2, specOf(container("web", "500m", "", "", "")))
	web.HPA = "web"
	add("Deployment", web)
	add("Deployment", facts("deployments", "shop", "sidecar", 2,
		specOf(container("app", "250m", "", "", ""), container("proxy", "250m", "", "", ""))))
	add("Deployment", facts("deployments", "shop", "starved", 2, specOf(container("app", "100m", "256Mi", "", "1Gi"))))
	add("StatefulSet", facts("statefulsets", "shop", "db", 1, specOf(container("db", "2", "", "", ""))))
	add("Deployment", facts("deployments", "other", "nospec", 1, specOf(container("x", "", "", "", ""))))
	managed := facts("deployments", "ops", "managed", 2, specOf(container("m", "500m", "", "", "")))
	managed.Object.OwnerRefs = []metav1.OwnerReference{{Kind: "Grafana", Name: "main", Controller: &yes}}
	add("Deployment", managed)
	// The pods got their request from a LimitRange: the spec has none.
	add("Deployment", facts("deployments", "ops", "limitrange", 2, specOf(container("l", "", "", "", ""))))

	return RightsizingInput{
		ID: "pln_test", OrgID: "org-1", ClusterID: "c-uid", Title: "Right-sizing",
		Source:     Source{Initiator: InitiatorChat, UserID: "u-1", ConversationID: "conv-1"},
		Result:     rightsizing.Result{Recs: recs, WindowDays: &window, MinHistoryHours: 48},
		ComputedAt: t0.Add(-time.Minute),
		Workloads:  ws,
		Pricing: Pricing{Rates: costmodel.NodeRates{CPUCoreHourly: 0.03, RAMGiBHourly: 0.004},
			Factor: 1, Currency: "usd", Source: "opencost"},
		Now: t0,
	}
}

func stepByName(p Plan, name string) *Step {
	for i := range p.Steps {
		if p.Steps[i].Target.Name == name {
			return &p.Steps[i]
		}
	}
	return nil
}

func TestBuildRightsizing_StepsExclusionsAndOrder(t *testing.T) {
	p, err := BuildRightsizing(fixture())
	if err != nil {
		t.Fatal(err)
	}
	var order []string
	for _, s := range p.Steps {
		order = append(order, s.ID+":"+s.Target.Name)
	}
	// Near-limit first; then by risk: sidecar low, api medium (lowers a
	// memory request), starved medium (raises one), db high (a StatefulSet
	// with one pod).
	want := []string{"s1:worker", "s2:login", "s3:sidecar", "s4:api", "s5:starved", "s6:db"}
	if len(order) != len(want) {
		t.Fatalf("steps = %v, want %v", order, want)
	}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("steps = %v, want %v", order, want)
		}
	}

	excluded := map[string]ExclusionReason{}
	for _, e := range p.Excluded {
		excluded[e.Target.Name] = e.Reason
	}
	wantExcl := map[string]ExclusionReason{
		"azure-cns":  ReasonProviderManaged,
		"web":        ReasonHPATarget,
		"nospec":     ReasonNoEngineValue,
		"managed":    ReasonOperatorManaged,
		"limitrange": ReasonNoEngineValue,
	}
	if len(excluded) != len(wantExcl) {
		t.Fatalf("excluded = %v, want %v", excluded, wantExcl)
	}
	for name, reason := range wantExcl {
		if excluded[name] != reason {
			t.Errorf("%s excluded as %q, want %q", name, excluded[name], reason)
		}
	}
	for _, e := range p.Excluded {
		if e.Target.Name == "azure-cns" && (e.Target.Owner == nil || e.Target.Owner.Ref != "aks" || e.Detail != "kubernetes.azure.com/managedby") {
			t.Errorf("azure-cns exclusion = %+v, want the aks owner and its marker", e)
		}
	}
	if p.Status != StatusDraft || p.Version != 1 || !p.ExpiresAt.Equal(t0.Add(7*24*time.Hour)) {
		t.Errorf("status %s version %d expires %v", p.Status, p.Version, p.ExpiresAt)
	}
	if p.Engine.WindowDays != 6.9 || p.Engine.Percentile != 0.95 || p.Engine.MinHistoryHours != 48 {
		t.Errorf("engine = %+v", p.Engine)
	}
}

func TestBuildRightsizing_TheSpecExampleStep(t *testing.T) {
	p, err := BuildRightsizing(fixture())
	if err != nil {
		t.Fatal(err)
	}
	s := stepByName(p, "api")
	if got := string(s.Params); got != `{"containers":[{"container":"api","requests":{"cpu":"120m","memory":"300Mi"}}]}` {
		t.Errorf("params = %s", got)
	}
	if got := string(s.Rollback.Params); got != `{"containers":[{"container":"api","requests":{"cpu":"500m","memory":"1Gi"}}]}` {
		t.Errorf("rollback = %s", got)
	}
	if got := string(s.Before); got != `{"containers":[{"container":"api","requests":{"cpu":"500m","memory":"1Gi"},"limits":{"cpu":"1","memory":"2Gi"}}]}` {
		t.Errorf("before = %s", got)
	}
	if s.Impact.Estimated.CPUMilli != 1140 || s.Impact.Estimated.MemBytes != 2277507072 {
		t.Errorf("savings = %+v, want 1140m and 2172Mi", s.Impact.Estimated)
	}
	if s.Target.Owner == nil || s.Target.Owner.Kind != OwnerHelm || s.Target.Owner.Ref != "payments" {
		t.Errorf("owner = %+v, want helm payments", s.Target.Owner)
	}
	if s.Risk != RiskMedium || len(s.RiskReasons) != 1 || s.RiskReasons[0] != RiskReasonLowersMemory {
		t.Errorf("risk = %s %v", s.Risk, s.RiskReasons)
	}
	if s.Precondition.SpecHash != SpecHash(fixture().Workloads["payments/Deployment/api"].Template) || s.Precondition.Generation != 7 {
		t.Errorf("precondition = %+v", s.Precondition)
	}
	if s.Provenance != "rightsizing · 7 d, busiest pod · CPU request P95 ×1.2 · memory request peak ×1.15 · 3 pods" {
		t.Errorf("provenance = %q", s.Provenance)
	}
	var ev map[string]any
	if err := json.Unmarshal(s.Evidence, &ev); err != nil || ev["pods"] != float64(3) {
		t.Errorf("evidence = %s", s.Evidence)
	}
	if cs, _ := ev["containers"].([]any); len(cs) != 1 {
		t.Errorf("evidence containers = %v", ev["containers"])
	}
	if s.Impact.Adds != nil {
		t.Errorf("a step that only lowers adds %+v", s.Impact.Adds)
	}
}

func TestBuildRightsizing_ALimitRaisedSavesNothing(t *testing.T) {
	p, _ := BuildRightsizing(fixture())
	s := stepByName(p, "worker")
	// The engine's 590m per pod; today 400m.
	if got := string(s.Params); got != `{"containers":[{"container":"worker","limits":{"cpu":"590m"}}]}` {
		t.Errorf("params = %s", got)
	}
	if s.Impact.Estimated.CPUMilli != 0 || s.Impact.Estimated.MemBytes != 0 {
		t.Errorf("a raised limit saves %+v", s.Impact.Estimated)
	}
	if s.Impact.Estimated.Money == nil || s.Impact.Estimated.Money.Monthly != 0 {
		t.Errorf("money = %+v, want 0", s.Impact.Estimated.Money)
	}
}

func TestBuildRightsizing_Money(t *testing.T) {
	p, _ := BuildRightsizing(fixture())
	rates := costmodel.NodeRates{CPUCoreHourly: 0.03, RAMGiBHourly: 0.004}
	var sum float64
	for _, s := range p.Steps {
		want := costmodel.Round2(costmodel.MonthlySavings(s.Impact.Estimated.CPUMilli, s.Impact.Estimated.MemBytes, rates))
		if s.Impact.Estimated.Money.Monthly != want || s.Impact.Estimated.Money.Currency != "usd" {
			t.Errorf("%s money = %+v, want %v usd", s.ID, s.Impact.Estimated.Money, want)
		}
		sum += want
	}
	// The total is the sum of what the steps show, to the cent.
	if p.Impact.Estimated.Money == nil || p.Impact.Estimated.Money.Monthly != costmodel.Round2(sum) {
		t.Errorf("plan money = %+v, want the steps' sum %v", p.Impact.Estimated.Money, costmodel.Round2(sum))
	}
	// api 1140m, sidecar (250 − 125) × 2, db 2000 − 1000.
	if p.Impact.Estimated.CPUMilli != 1140+250+1000 || p.Impact.Estimated.MemBytes != 2277507072 {
		t.Errorf("plan units = %+v", p.Impact.Estimated)
	}
	// What the raised requests add, apart: (780 − 256)Mi × 2 for starved and
	// for login. Never netted against what is freed.
	if p.Impact.Adds == nil || p.Impact.Adds.MemBytes != 2*2*524*mi || p.Impact.Adds.CPUMilli != 0 {
		t.Fatalf("plan adds = %+v", p.Impact.Adds)
	}
	var adds float64
	for _, s := range p.Steps {
		if s.Impact.Adds != nil {
			adds += s.Impact.Adds.Money.Monthly
		}
	}
	if p.Impact.Adds.Money == nil || p.Impact.Adds.Money.Monthly != costmodel.Round2(adds) || adds <= 0 {
		t.Errorf("adds money = %+v, want the steps' sum %v", p.Impact.Adds.Money, adds)
	}

	in := fixture()
	in.Pricing.Factor = 0.9
	in.Pricing.Currency = "eur"
	converted, _ := BuildRightsizing(in)
	var convertedSum float64
	for _, s := range converted.Steps {
		convertedSum += s.Impact.Estimated.Money.Monthly
	}
	if got, want := converted.Impact.Estimated.Money.Monthly, costmodel.Round2(convertedSum); math.Abs(got-want) > 0.001 || converted.Impact.Estimated.Money.Currency != "eur" {
		t.Errorf("converted = %+v, want %v eur", converted.Impact.Estimated.Money, want)
	}
}

func TestBuildRightsizing_NoPricesNoMoney(t *testing.T) {
	in := fixture()
	in.Pricing = Pricing{}
	p, err := BuildRightsizing(in)
	if err != nil {
		t.Fatal(err)
	}
	if p.Impact.Estimated.Money != nil || p.Impact.Estimated.MoneyUnavailable != MoneyNoCostData {
		t.Errorf("impact = %+v, want no money and no_cost_data", p.Impact.Estimated)
	}
	for _, s := range p.Steps {
		if s.Impact.Estimated.Money != nil {
			t.Errorf("%s has money without prices", s.ID)
		}
	}
}

func TestBuildRightsizing_Scope(t *testing.T) {
	in := fixture()
	in.Scope = Scope{Namespaces: []string{"payments"}}
	p, _ := BuildRightsizing(in)
	if len(p.Steps) != 3 || len(p.Excluded) != 0 {
		t.Fatalf("payments only: %d steps, %d excluded", len(p.Steps), len(p.Excluded))
	}

	in.Scope = Scope{Workloads: []string{"shop/statefulsets/db", "ops/limitrange"}}
	p, _ = BuildRightsizing(in)
	if len(p.Steps) != 1 || p.Steps[0].Target.Name != "db" || len(p.Excluded) != 1 || p.Excluded[0].Target.Name != "limitrange" {
		t.Fatalf("two workloads: steps %+v excluded %+v", p.Steps, p.Excluded)
	}
}

// A workload with a pending step in another live plan is left out, naming
// that plan: changed there, its saving is not counted twice (plans-06).
func TestBuildRightsizing_AWorkloadPlannedElsewhereIsLeftOut(t *testing.T) {
	in := fixture()
	in.Scope = Scope{Namespaces: []string{"payments"}}
	in.Planned = map[string]string{TargetKey("deployments", "payments", "api"): "Plan de ahorro - payments"}
	p, err := BuildRightsizing(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Steps) != 2 || p.Steps[0].Target.Name != "worker" || p.Steps[0].Order != 1 {
		t.Fatalf("steps = %+v", p.Steps)
	}
	if len(p.Excluded) != 1 || p.Excluded[0].Reason != ReasonInLivePlan || p.Excluded[0].Target.Name != "api" ||
		!strings.Contains(p.Excluded[0].Detail, "Plan de ahorro - payments") {
		t.Fatalf("excluded = %+v", p.Excluded)
	}
	// The total is what is left: worker and login free nothing.
	if p.Impact.Estimated.CPUMilli != 0 || p.Impact.Estimated.MemBytes != 0 {
		t.Fatalf("total = %+v", p.Impact.Estimated)
	}
	// An exclusion the engine makes anyway keeps its own reason.
	in.Scope = Scope{}
	in.Planned = map[string]string{TargetKey("daemonsets", "kube-system", "azure-cns"): "Otro"}
	p, _ = BuildRightsizing(in)
	for _, x := range p.Excluded {
		if x.Target.Name == "azure-cns" && x.Reason != ReasonProviderManaged {
			t.Fatalf("azure-cns = %+v", x)
		}
	}
}

func TestSameScope(t *testing.T) {
	if !SameScope(Scope{}, Scope{Namespaces: []string{}, Workloads: nil}) {
		t.Fatal("the whole cluster twice")
	}
	if !SameScope(Scope{Namespaces: []string{"b", "a"}}, Scope{Namespaces: []string{"a", "b"}}) {
		t.Fatal("the same namespaces in another order")
	}
	if SameScope(Scope{Namespaces: []string{"a"}}, Scope{}) || SameScope(Scope{Namespaces: []string{"a"}}, Scope{Workloads: []string{"a"}}) {
		t.Fatal("different scopes compared equal")
	}
}

// A workload behind an admission webhook that fails closed is high risk,
// and the step keeps the webhook in its evidence (plans-13); one that fails
// open is not.
func TestBuildRightsizing_AdmissionWebhookIsHighRisk(t *testing.T) {
	in := fixture()
	in.Scope = Scope{Workloads: []string{"payments/worker"}}
	w := in.Workloads[rightsizing.Key("payments", "Deployment", "worker")]
	w.Webhooks = []WebhookFacts{
		{Name: "validate.payments.io", FailurePolicy: "Fail", TimeoutSeconds: 10},
		{Name: "validate.payments.io", FailurePolicy: "Fail", TimeoutSeconds: 10}, // registered twice
		{Name: "audit.payments.io", FailurePolicy: "Ignore", TimeoutSeconds: 5},
	}
	in.Workloads[rightsizing.Key("payments", "Deployment", "worker")] = w
	p, _ := BuildRightsizing(in)
	s := stepByName(p, "worker")
	if s == nil || s.Risk != RiskHigh || !contains(s.RiskReasons, RiskReasonAdmissionWebhook) {
		t.Fatalf("step = %+v", s)
	}
	if !strings.Contains(string(s.Evidence), `"webhooks":[{"name":"validate.payments.io","failurePolicy":"Fail","timeoutSeconds":10}]`) {
		t.Fatalf("evidence = %s", s.Evidence)
	}

	w.Webhooks = []WebhookFacts{{Name: "audit.payments.io", FailurePolicy: "Ignore", TimeoutSeconds: 5}}
	in.Workloads[rightsizing.Key("payments", "Deployment", "worker")] = w
	p, _ = BuildRightsizing(in)
	if s := stepByName(p, "worker"); contains(s.RiskReasons, RiskReasonAdmissionWebhook) {
		t.Fatalf("a webhook that fails open raised the risk: %v", s.RiskReasons)
	}
}

func TestBuildRightsizing_LowConfidenceIsHighRisk(t *testing.T) {
	in := fixture()
	in.Result.LowConfidence = true
	p, _ := BuildRightsizing(in)
	for _, s := range p.Steps {
		if s.Risk != RiskHigh {
			t.Errorf("%s risk %s with low confidence", s.Target.Name, s.Risk)
		}
	}
	if !p.Engine.LowConfidence {
		t.Error("the engine's low confidence is not on the plan")
	}
}

func TestBuildRightsizing_InsufficientHistoryBuildsNothing(t *testing.T) {
	in := fixture()
	in.Result = rightsizing.Result{InsufficientHistory: true, MinHistoryHours: 48}
	if _, err := BuildRightsizing(in); !errors.Is(err, ErrInsufficientHistory) {
		t.Fatalf("err = %v, want ErrInsufficientHistory", err)
	}
}

// A native sidecar runs beside the container and is measured on its own:
// it gets its own value, written as an init container.
func TestBuildRightsizing_ANativeSidecarIsAContainer(t *testing.T) {
	in := fixture()
	in.Scope = Scope{Workloads: []string{"payments/api"}}
	always := corev1.ContainerRestartPolicyAlways
	w := in.Workloads["payments/Deployment/api"]
	mesh := container("mesh", "200m", "", "", "")
	mesh.RestartPolicy = &always
	w.Template.InitContainers = []corev1.Container{mesh}
	in.Workloads["payments/Deployment/api"] = w
	r := in.Result.Recs[0]
	r.Containers = append(r.Containers, cr("mesh", over(200, 10, 100), ok(0, 0)))
	in.Result.Recs[0] = r
	p, _ := BuildRightsizing(in)
	s := stepByName(p, "api")
	if s == nil {
		t.Fatal("no step")
	}
	want := `{"containers":[{"container":"api","requests":{"cpu":"120m","memory":"300Mi"}},{"container":"mesh","initContainer":true,"requests":{"cpu":"100m"}}]}`
	if got := string(s.Params); got != want {
		t.Errorf("params = %s", got)
	}
}

// A request under the workload's usage goes up (P33). What it reserves is
// what the step adds, never a negative saving.
func TestBuildRightsizing_RaisesARequestUnderItsUsage(t *testing.T) {
	p, err := BuildRightsizing(fixture())
	if err != nil {
		t.Fatal(err)
	}
	s := stepByName(p, "starved")
	if got := string(s.Params); got != `{"containers":[{"container":"app","requests":{"memory":"780Mi"}}]}` {
		t.Errorf("params = %s", got)
	}
	if got := string(s.Rollback.Params); got != `{"containers":[{"container":"app","requests":{"memory":"256Mi"}}]}` {
		t.Errorf("rollback = %s", got)
	}
	if s.Impact.Estimated.CPUMilli != 0 || s.Impact.Estimated.MemBytes != 0 {
		t.Errorf("a raise frees %+v", s.Impact.Estimated)
	}
	if s.Impact.Adds == nil || s.Impact.Adds.MemBytes != 2*524*mi {
		t.Errorf("adds = %+v, want 1048Mi", s.Impact.Adds)
	}
	if s.Risk != RiskMedium || !contains(s.RiskReasons, RiskReasonRaisesRequest) {
		t.Errorf("risk = %s %v", s.Risk, s.RiskReasons)
	}
	if err := p.Validate(); err != nil {
		t.Fatal(err)
	}
}

// Near its limit and under its usage: the limit rises first, then the
// request, in one step.
func TestBuildRightsizing_NearLimitAndUnder(t *testing.T) {
	p, _ := BuildRightsizing(fixture())
	s := stepByName(p, "login")
	want := `{"containers":[{"container":"login","requests":{"memory":"780Mi"},"limits":{"memory":"1010Mi"}}]}`
	if got := string(s.Params); got != want {
		t.Errorf("params = %s", got)
	}
}

// A request never goes above the limit the pod will have. When the limit
// comes from a LimitRange the spec cannot raise it, so the request stays.
func TestBuildRightsizing_ARequestNeverAboveTheLimit(t *testing.T) {
	in := fixture()
	in.Scope = Scope{Workloads: []string{"shop/starved"}}
	w := in.Workloads["shop/Deployment/starved"]
	w.Template = specOf(container("app", "100m", "256Mi", "", ""))
	in.Workloads["shop/Deployment/starved"] = w
	r := in.Result.Recs[6]
	r.Containers[0].Mem.Limit = 512 * mi // the LimitRange's
	in.Result.Recs[6] = r
	p, _ := BuildRightsizing(in)
	if len(p.Steps) != 0 || len(p.Excluded) != 1 || p.Excluded[0].Reason != ReasonNoEngineValue {
		t.Fatalf("steps %+v excluded %+v", p.Steps, p.Excluded)
	}
}

func TestBuildRightsizing_IsStable(t *testing.T) {
	a, _ := BuildRightsizing(fixture())
	b, _ := BuildRightsizing(fixture())
	if a.ContentHash != b.ContentHash {
		t.Fatal("the same input gave two content hashes")
	}
}

// Everything excluded is a plan with no steps, built without an error: the
// caller stores nothing and says why.
func TestBuildRightsizing_AllExcluded(t *testing.T) {
	in := fixture()
	in.Scope = Scope{Namespaces: []string{"kube-system", "other", "ops"}}
	p, err := BuildRightsizing(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Steps) != 0 || len(p.Excluded) != 4 {
		t.Fatalf("%d steps, %d excluded; want 0 and 4", len(p.Steps), len(p.Excluded))
	}
	if p.Impact.Estimated.Money == nil || p.Impact.Estimated.Money.Monthly != 0 {
		t.Errorf("money = %+v", p.Impact.Estimated.Money)
	}
}

// kyverno on kind-kubebolt-dev, 25-nov: four single-pod controllers freeing
// 90, 90, 80 and 70m at OpenCost's default rates in euros. Rounded apart, the
// steps showed 1.90 + 1.90 + 1.69 + 1.48 = 6.97 and the plan 6.96.
func TestBuildRightsizing_TheTotalIsTheStepsSum(t *testing.T) {
	in := fixture()
	in.Result.Recs = nil
	in.Workloads = map[string]WorkloadFacts{}
	for i, suggest := range []int64{10, 10, 20, 30} {
		name := []string{"cleanup", "background", "admission", "reports"}[i]
		in.Result.Recs = append(in.Result.Recs, rec("kyverno", "Deployment", name, 1, cr("c", over(100, suggest-2, suggest), ok(0, 0))))
		in.Workloads[rightsizing.Key("kyverno", "Deployment", name)] = facts("deployments", "kyverno", name, 1,
			specOf(container("c", "100m", "", "", "")))
	}
	in.Pricing = Pricing{Rates: costmodel.NodeRates{CPUCoreHourly: 0.031611, RAMGiBHourly: 0.004237},
		Factor: 1 / 1.0935, Currency: "eur", Source: "opencost"}
	p, err := BuildRightsizing(in)
	if err != nil {
		t.Fatal(err)
	}
	var steps float64
	for _, s := range p.Steps {
		steps += s.Impact.Estimated.Money.Monthly
	}
	if got := p.Impact.Estimated.Money.Monthly; got != costmodel.Round2(steps) || got != 6.97 {
		t.Fatalf("plan %v, steps sum %v; want both 6.97", got, steps)
	}
}

// A workload with no request or limit is not a step, but the engine does have
// a first value for it, and the exclusion says it (finding #115): the panel
// shows «none → 80m», the plan must not say there is no value.
func TestNoValueDetail_GivesTheFirstRequest(t *testing.T) {
	const mi = 1024 * 1024
	cpu := rightsizing.Finding{State: rightsizing.NoSpecs, P95: 61, SuggestRequest: 80}
	mem := rightsizing.Finding{State: rightsizing.NoSpecs, P95: 832 * mi, Peak: 942 * mi, SuggestRequest: 1090 * mi}
	one := rightsizing.Recommendation{CPU: cpu, Mem: mem, Containers: []rightsizing.ContainerRec{{Name: "prometheus", CPU: cpu, Mem: mem}}}
	got := noValueDetail(one)
	want := "no requests or limits are set: the engine suggests CPU 80m, memory 1090Mi per pod, but a plan does not add a first value, since there is nothing to roll back to; set it yourself"
	if got != want {
		t.Fatalf("detail:\n got %q\nwant %q", got, want)
	}

	two := one
	two.Containers = []rightsizing.ContainerRec{
		{Name: "prometheus", CPU: cpu, Mem: mem},
		{Name: "reloader", CPU: rightsizing.Finding{State: rightsizing.OK}, Mem: rightsizing.Finding{State: rightsizing.NoSpecs, SuggestRequest: 32 * mi}},
	}
	if got := firstRequests(two); got != "prometheus: CPU 80m, memory 1090Mi; reloader: memory 32Mi" {
		t.Fatalf("first requests per container: %q", got)
	}
}
