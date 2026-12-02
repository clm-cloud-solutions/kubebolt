package rightsizing

import (
	"testing"
)

const mi = 1024 * 1024

func one(ns, kind, name string, pods int, c ContainerSpec) Workload {
	return Workload{Namespace: ns, Kind: kind, Name: name, Pods: pods, Containers: []ContainerSpec{c}}
}

func cpuOnly(name string, req, lim int64) ContainerSpec {
	return ContainerSpec{Name: name, CPURequest: req, CPULimit: lim}
}

// The rules, per container, for CPU (P95-based).
func TestEvaluateCPU_Rules(t *testing.T) {
	for _, tc := range []struct {
		name          string
		req, lim, p95 int64
		want          State
		wantReq       int64
		wantLim       int64
		capped        bool
	}{
		{"near limit", 100, 500, 460, NearLimit, 560, 690, false},
		// It used to need the usage within 50m of the limit as well.
		{"80 % of the limit is near it", 600, 500, 400, NearLimit, 0, 600, false},
		{"over, the cut held to half", 1000, 0, 100, Over, 500, 0, true},
		{"over, the usage allows less than half", 400, 0, 150, Over, 200, 0, true},
		{"over, the new request is above half", 1000, 0, 450, Over, 540, 0, false},
		{"over but the change is under the floor", 60, 0, 20, OK, 0, 0, false},
		{"over, the minimum keeps it above the floor", 70, 0, 1, OK, 0, 0, false},
		{"under its usage", 100, 0, 300, Under, 360, 0, false},
		{"under its usage by less than the floor", 100, 0, 120, OK, 0, 0, false},
		// P34: 10m asked, 26m used: the raise is 30m, under the floor, but
		// the usage is 2.6× the request.
		{"no specs with usage", 0, 0, 300, NoSpecs, 360, 0, false},
		{"no specs, idle", 0, 0, 5, OK, 0, 0, false},
		{"healthy", 500, 1000, 300, OK, 0, 0, false},
	} {
		f := EvaluateCPU(tc.req, tc.lim, Usage{P95: tc.p95}, true)
		if f.State != tc.want || f.SuggestRequest != tc.wantReq || f.SuggestLimit != tc.wantLim || f.Capped != tc.capped {
			t.Errorf("%s: state=%s request=%d limit=%d capped=%v, want %s %d %d %v",
				tc.name, f.State, f.SuggestRequest, f.SuggestLimit, f.Capped, tc.want, tc.wantReq, tc.wantLim, tc.capped)
		}
	}
}

// Memory reads the peak (P30), never sizes below it, and rounds up.
func TestEvaluateMemory_Rules(t *testing.T) {
	for _, tc := range []struct {
		name               string
		req, lim, p95, top int64
		want               State
		wantReq, wantLim   int64
		capped             bool
	}{
		// A database with request = limit = 512Mi and a 43.6Mi peak: the
		// engine used to suggest 40Mi, under the peak. Now the cut is half.
		{"over, held to half", 512 * mi, 512 * mi, 36 * mi, 44 * mi, Over, 256 * mi, 0, true},
		// Within half: the new request covers the peak + 15 %.
		{"over, the peak decides", 1024 * mi, 0, 300 * mi, 480 * mi, Over, 560 * mi, 0, false},
		// 128Mi asked, 1Mi used: the minimum (32Mi) leaves a change under
		// the floor, so it is left alone instead of going to 10Mi.
		{"idle under the floor", 128 * mi, 2048 * mi, 1 * mi, 1 * mi, OK, 0, 0, false},
		// The agent: 64Mi asked, P95 23Mi, peak 49Mi. Once 20Mi, under
		// every pod's own P95; now nothing to change.
		{"peak near the request", 64 * mi, 256 * mi, 23 * mi, 49 * mi, OK, 0, 0, false},
		// 256Mi asked, 669Mi used, limit 768Mi: near the limit AND under
		// its usage; both move.
		{"near limit and under", 256 * mi, 768 * mi, 669 * mi, 670 * mi, NearLimit, 780 * mi, 1010 * mi, false},
		{"under its usage", 512 * mi, 4096 * mi, 875 * mi, 1045 * mi, Under, 1210 * mi, 0, false},
		// P34: 64Mi asked, a 119Mi peak: raising it is 76Mi, under the
		// floor, but the pod uses 1.9× what it reserves.
		{"under by less than the floor, 25 % over its request", 64 * mi, 0, 90 * mi, 119 * mi, Under, 140 * mi, 0, false},
		// 70Mi asked, an 82Mi peak: 17 % over, a raise of 30Mi: left alone.
		{"a little over its request", 70 * mi, 0, 75 * mi, 82 * mi, OK, 0, 0, false},
		{"no peak read: the P95 stands in", 1024 * mi, 0, 100 * mi, 0, Over, 512 * mi, 0, true},
		{"no specs with usage", 0, 0, 1500 * mi, 1700 * mi, NoSpecs, 1960 * mi, 0, false},
	} {
		f := EvaluateMemory(tc.req, tc.lim, Usage{P95: tc.p95, Peak: tc.top}, true)
		if f.State != tc.want || f.SuggestRequest != tc.wantReq || f.SuggestLimit != tc.wantLim || f.Capped != tc.capped {
			t.Errorf("%s: state=%s request=%dMi limit=%dMi capped=%v, want %s %dMi %dMi %v",
				tc.name, f.State, f.SuggestRequest/mi, f.SuggestLimit/mi, f.Capped, tc.want, tc.wantReq/mi, tc.wantLim/mi, tc.capped)
		}
		if f.SuggestRequest > 0 && f.SuggestRequest < tc.top {
			t.Errorf("%s: suggested %dMi, under the %dMi peak", tc.name, f.SuggestRequest/mi, tc.top/mi)
		}
	}
}

// Rounding is up, never to the nearest, and no request goes under the
// minimum (P31).
func TestRoundingAndMinimums(t *testing.T) {
	// 1.2 × 21m = 25.2m → 30m, never 20m.
	if f := EvaluateCPU(0, 0, Usage{P95: 60}, true); f.SuggestRequest != 80 {
		t.Errorf("no-specs 60m → %dm, want 80m (72 rounded up)", f.SuggestRequest)
	}
	if got := roundUp(25.2, 10); got != 30 {
		t.Errorf("roundUp(25.2) = %d, want 30", got)
	}
	// An idle container asking 400m: the minimum is 25m, the cut half.
	if f := EvaluateCPU(400, 0, Usage{P95: 0}, true); f.SuggestRequest != 200 || !f.Capped {
		t.Errorf("idle 400m → %dm capped=%v, want 200m capped", f.SuggestRequest, f.Capped)
	}
	// Idle at 60m asked: 25m is under half (30m), so the cut stops at 30m,
	// but 60 − 30 is under the 50m floor: nothing to change.
	if f := EvaluateCPU(60, 0, Usage{P95: 0}, true); f.State != OK {
		t.Errorf("idle 60m → %s, want ok", f.State)
	}
}

// Finding #74: a container with no sample at all is a container never
// measured, not one measured at zero. No rule may fire.
func TestEvaluate_NoDataIsNoOpinion(t *testing.T) {
	if f := EvaluateCPU(1000, 0, Usage{}, false); f.State != OK || f.SuggestRequest != 0 {
		t.Errorf("no-data over-provisioned: state=%s suggest=%d, want ok 0", f.State, f.SuggestRequest)
	}
	// A measured zero IS over-provisioned.
	if f := EvaluateCPU(1000, 0, Usage{}, true); f.State != Over {
		t.Errorf("measured-zero idle: state=%s, want over", f.State)
	}
}

// Above a core it stays in millicores; memory rounds to 10Mi.
func TestEvaluate_Units(t *testing.T) {
	if f := EvaluateCPU(1000, 1000, Usage{P95: 960}, true); f.State != NearLimit || f.SuggestLimit != 1440 {
		t.Errorf("limit = %d (%s), want 1440m", f.SuggestLimit, f.State)
	}
	m := EvaluateMemory(0, 512*mi, Usage{P95: 470 * mi, Peak: 480 * mi}, true)
	if m.SuggestLimit != 720*mi {
		t.Errorf("memory limit = %dMi, want 720Mi", m.SuggestLimit/mi)
	}
}

func cpuFixture() ([]Workload, map[string]Usage) {
	wls := []Workload{
		one("shop", "Deployment", "small-waste", 1, cpuOnly("app", 200, 0)),
		one("shop", "Deployment", "big-waste", 2, cpuOnly("app", 4000, 0)),
		one("shop", "Deployment", "hot", 1, cpuOnly("app", 100, 500)),
		one("shop", "StatefulSet", "no-specs", 1, cpuOnly("db", 0, 0)),
		one("shop", "Deployment", "starved", 3, cpuOnly("app", 100, 0)),
		one("shop", "Deployment", "fine", 1, cpuOnly("app", 500, 1000)),
	}
	cpu := map[string]Usage{
		ContainerKey("shop", "Deployment", "small-waste", "app"): {P95: 20},
		ContainerKey("shop", "Deployment", "big-waste", "app"):   {P95: 100},
		ContainerKey("shop", "Deployment", "hot", "app"):         {P95: 470},
		ContainerKey("shop", "StatefulSet", "no-specs", "db"):    {P95: 300},
		ContainerKey("shop", "Deployment", "starved", "app"):     {P95: 300},
		ContainerKey("shop", "Deployment", "fine", "app"):        {P95: 300},
	}
	return wls, cpu
}

func TestEvaluate_OrderAndTotals(t *testing.T) {
	wls, cpu := cpuFixture()
	days := 3.0 // past the default minimum history, so the engine operates
	res := Evaluate(wls, cpu, nil, &days, 0)
	var got []string
	for _, r := range res.Recs {
		got = append(got, r.Name)
	}
	// Critical first; warnings by how much they move over every pod; info.
	want := []string{"hot", "big-waste", "starved", "small-waste", "no-specs"}
	if len(got) != len(want) {
		t.Fatalf("recs = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("order = %v, want %v", got, want)
		}
	}
	// big-waste: 4000 → 2000 on 2 pods = 4000 back; small-waste: 200 → 100.
	// starved: 100 → 360 on 3 pods = 780 added; hot raises its request too.
	if res.Totals.Count != 5 || res.Totals.ReclaimCPUMilli != 4000+100 {
		t.Errorf("reclaim = %+v", res.Totals)
	}
	if res.Totals.AddCPUMilli != 780+(570-100) {
		t.Errorf("add = %d, want %d", res.Totals.AddCPUMilli, 780+470)
	}
	if res.Recs[1].Pods != 2 || res.Recs[1].CPU.SuggestRequest != 2000 {
		t.Errorf("big-waste per pod = %+v", res.Recs[1])
	}
}

// A pod with two containers: each is measured and sized on its own, and the
// pod's finding adds them up.
func TestEvaluate_MultiContainer(t *testing.T) {
	w := Workload{Namespace: "shop", Kind: "Deployment", Name: "web", Pods: 2, Containers: []ContainerSpec{
		{Name: "app", CPURequest: 1000, MemRequest: 1024 * mi},
		{Name: "proxy", CPURequest: 100, MemRequest: 64 * mi},
	}}
	cpu := map[string]Usage{
		ContainerKey("shop", "Deployment", "web", "app"):   {P95: 100},
		ContainerKey("shop", "Deployment", "web", "proxy"): {P95: 80},
	}
	mem := map[string]Usage{
		ContainerKey("shop", "Deployment", "web", "app"):   {P95: 300 * mi, Peak: 400 * mi},
		ContainerKey("shop", "Deployment", "web", "proxy"): {P95: 30 * mi, Peak: 40 * mi},
	}
	days := 3.0
	res := Evaluate([]Workload{w}, cpu, mem, &days, 0)
	if len(res.Recs) != 1 {
		t.Fatalf("recs = %+v", res.Recs)
	}
	r := res.Recs[0]
	if len(r.Containers) != 2 || r.Containers[0].CPU.State != Over || r.Containers[1].CPU.State != OK {
		t.Fatalf("containers = %+v", r.Containers)
	}
	// Pod CPU: app 1000 → 500, proxy keeps 100.
	if r.CPU.Request != 1100 || r.CPU.SuggestRequest != 600 || r.CPU.State != Over {
		t.Errorf("pod cpu = %+v", r.CPU)
	}
	// Pod memory: app 1024Mi → 512Mi (half; the peak allows 460Mi), proxy keeps 64Mi.
	if r.Mem.SuggestRequest != 576*mi || !r.Mem.Capped {
		t.Errorf("pod mem = %dMi capped=%v", r.Mem.SuggestRequest/mi, r.Mem.Capped)
	}
	if res.Totals.ReclaimCPUMilli != 1000 || res.Totals.ReclaimMemBytes != 1024*mi {
		t.Errorf("totals = %+v", res.Totals)
	}
}

// Finding #74: with enough cluster history, a container still absent from
// the index (just deployed, never sampled) gets no recommendation — while an
// idle one genuinely measured at zero stays flagged over-provisioned.
func TestEvaluate_UnsampledWorkloadIsNotRecommended(t *testing.T) {
	wls := []Workload{
		one("shop", "Deployment", "just-deployed", 1, cpuOnly("app", 1000, 0)),
		one("shop", "Deployment", "truly-idle", 1, cpuOnly("app", 1000, 0)),
		one("shop", "Deployment", "scaled-to-zero", 0, cpuOnly("app", 1000, 0)),
	}
	cpu := map[string]Usage{
		ContainerKey("shop", "Deployment", "truly-idle", "app"):     {P95: 0},
		ContainerKey("shop", "Deployment", "scaled-to-zero", "app"): {P95: 0},
	}
	days := 3.0
	res := Evaluate(wls, cpu, nil, &days, 0)
	var got []string
	for _, r := range res.Recs {
		got = append(got, r.Name)
	}
	if len(got) != 1 || got[0] != "truly-idle" {
		t.Fatalf("recs = %v, want only [truly-idle]", got)
	}
}

// Finding #74: below the minimum history (48h by default) — or with no samples at all —
// right-sizing emits NO recommendations and flags InsufficientHistory.
func TestEvaluate_InsufficientHistoryGate(t *testing.T) {
	wls, cpu := cpuFixture()
	for _, tc := range []struct {
		name string
		days *float64
	}{
		{"half a day", f64(0.5)},
		{"just under the bar", f64(1.9)},
		{"no window at all", nil},
	} {
		res := Evaluate(wls, cpu, nil, tc.days, 0)
		if len(res.Recs) != 0 || res.Totals.Count != 0 {
			t.Errorf("%s: got %d recs, want 0 (still collecting)", tc.name, len(res.Recs))
		}
		if !res.InsufficientHistory {
			t.Errorf("%s: InsufficientHistory=false, want true", tc.name)
		}
	}
	at := 2.0
	if Evaluate(wls, cpu, nil, &at, 0).InsufficientHistory {
		t.Error("exactly the default minimum must operate, not collect")
	}
}

func f64(v float64) *float64 { return &v }

// The platform may lower the minimum history so a trial cluster shows
// recommendations on its first day (Settings › General). Below the default two
// days they carry LowConfidence; the gate still holds below the lowered bar.
func TestEvaluate_LoweredMinimumHistory(t *testing.T) {
	wls, cpu := cpuFixture()

	at44h := 44.0 / 24
	res := Evaluate(wls, cpu, nil, &at44h, 36)
	if res.InsufficientHistory || len(res.Recs) == 0 {
		t.Fatalf("44h against a 36h minimum must operate: insufficient=%v recs=%d", res.InsufficientHistory, len(res.Recs))
	}
	if !res.LowConfidence {
		t.Error("recommendations from under 48h of history must say they are low-confidence")
	}
	if res.MinHistoryHours != 36 {
		t.Errorf("MinHistoryHours = %d, want 36", res.MinHistoryHours)
	}

	at30h := 30.0 / 24
	if res := Evaluate(wls, cpu, nil, &at30h, 36); !res.InsufficientHistory || len(res.Recs) != 0 {
		t.Errorf("30h against a 36h minimum must still collect: insufficient=%v recs=%d", res.InsufficientHistory, len(res.Recs))
	}

	if res := Evaluate(wls, cpu, nil, &at44h, 0); !res.InsufficientHistory || res.MinHistoryHours != DefaultMinHistoryHours {
		t.Errorf("unset minimum must be the default 48h: insufficient=%v min=%d", res.InsufficientHistory, res.MinHistoryHours)
	}

	at3d := 3.0
	if res := Evaluate(wls, cpu, nil, &at3d, 36); res.LowConfidence {
		t.Error("three days of history is not low-confidence")
	}
}

func TestClampMinHistoryHours(t *testing.T) {
	for _, tc := range []struct{ in, want int }{
		{0, 48}, {-5, 48}, {6, MinMinHistoryHours}, {12, 12}, {36, 36}, {500, MaxMinHistoryHours},
	} {
		if got := ClampMinHistoryHours(tc.in); got != tc.want {
			t.Errorf("ClampMinHistoryHours(%d) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

// The provider's workloads stay in the list, named, and out of the totals
// (P17, plans-12).
func TestMarkProviderManaged(t *testing.T) {
	over := func(req, sug int64) Finding { return Finding{Request: req, SuggestRequest: sug, State: Over} }
	res := Result{Recs: []Recommendation{
		{Namespace: "kube-system", Kind: "DaemonSet", Name: "azure-cns", Pods: 3,
			Containers: []ContainerRec{{Name: "cns", CPU: over(400, 200)}}},
		{Namespace: "shop", Kind: "Deployment", Name: "web", Pods: 2,
			Containers: []ContainerRec{{Name: "app", CPU: over(200, 100), Mem: over(1<<30, 1<<29)}}},
	}}
	res.MarkProviderManaged(map[string]string{Key("kube-system", "DaemonSet", "azure-cns"): "aks"})
	if res.Recs[0].ManagedBy != "aks" || res.Recs[1].ManagedBy != "" {
		t.Fatalf("recs = %+v", res.Recs)
	}
	if res.Totals.Count != 2 || res.Totals.ProviderManaged != 1 || res.Totals.ReclaimCPUMilli != 200 || res.Totals.ReclaimMemBytes != 1<<30 {
		t.Fatalf("totals = %+v", res.Totals)
	}
}
