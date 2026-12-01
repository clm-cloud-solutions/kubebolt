package kobiplan

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// Two components ship the same resources and one is turned off: the block
// under `enabled: false` deploys nothing, so the other one is the answer
// (the OpenCost chart's exporter and UI).
func TestFindResourcesPath_ADisabledSectionBreaksATie(t *testing.T) {
	res := func() map[string]any {
		return map[string]any{"requests": map[string]any{"cpu": "10m", "memory": "55Mi"}, "limits": map[string]any{"memory": "1Gi"}}
	}
	values := map[string]any{"opencost": map[string]any{
		"exporter": map[string]any{"resources": res()},
		"ui":       map[string]any{"enabled": false, "resources": res()},
	}}
	path, ok := FindResourcesPath(values, live("10m", "55Mi", "1Gi"), "opencost", "opencost")
	if !ok || strings.Join(path, ".") != "opencost.exporter.resources" {
		t.Fatalf("path = %v (%v)", path, ok)
	}
}

// The workload was changed outside Helm: no block holds what it runs, and
// the block that names it is what the next upgrade puts back.
func TestFindDriftedPath(t *testing.T) {
	v := kyvernoValues()
	running := live("160m", "64Mi", "128Mi")
	if _, ok := FindResourcesPath(v, running, "kyverno-reports-controller", "controller"); ok {
		t.Fatal("no block holds 160m: nothing matches")
	}
	path, set, ok := FindDriftedPath(v, "kyverno-reports-controller", "controller")
	if !ok || strings.Join(path, ".") != "reportsController.resources" {
		t.Fatalf("path = %v (%v)", path, ok)
	}
	if set.Requests == nil || *set.Requests.CPU != "100m" || *set.Requests.Memory != "64Mi" || set.Limits == nil || *set.Limits.Memory != "128Mi" {
		t.Fatalf("values = %+v %+v", set.Requests, set.Limits)
	}
	if _, _, ok := FindDriftedPath(v, "something-else"); ok {
		t.Fatal("a name the values do not name is no answer")
	}
}

// driftPlan: one step on the Kyverno reports controller, which runs 160m
// while its release's values say 100m.
func driftPlan(newCPU string) Plan {
	p := examplePlan()
	p.Steps = []Step{{
		ID: "s1", Order: 1, Action: ActionSetResources,
		Target:       Target{Type: "deployments", Namespace: "kyverno", Name: "kyverno-reports-controller", Owner: &Owner{Kind: OwnerHelm, Ref: "kyverno"}},
		Params:       json.RawMessage(`{"containers":[{"container":"controller","requests":{"cpu":"` + newCPU + `"}}]}`),
		Before:       json.RawMessage(`{"containers":[{"container":"controller","requests":{"cpu":"160m","memory":"64Mi"},"limits":{"memory":"128Mi"}}]}`),
		Precondition: Precondition{SpecHash: "sha256:hs1"},
		Verification: Verification{Window: "24h", Checks: []string{"rollout_complete"}},
		Rollback:     &Rollback{Action: ActionSetResources, Params: json.RawMessage(`{"containers":[{"container":"controller","requests":{"cpu":"160m"}}]}`)},
		Risk:         RiskMedium,
		Impact:       Impact{Estimated: Savings{CPUMilli: 60}},
		Status:       StepPending,
	}}
	p.Excluded = []Exclusion{
		{Target: Target{Type: "statefulsets", Namespace: "monitoring", Name: "alertmanager"}, Reason: ReasonOperatorManaged, Detail: "Alertmanager/main reconciles it; the change belongs in that resource"},
		{Target: Target{Type: "deployments", Namespace: "argocd", Name: "argocd-server"}, Reason: ReasonNoEngineValue},
	}
	p.ContentHash = ContentHash(p)
	return p
}

func renderDrift(t *testing.T, p Plan, format ExportFormat) Rendered {
	t.Helper()
	r, err := RenderExport(ExportInput{
		Plan: p, Format: format, ClusterName: "kind-kubebolt-dev", By: "Admin", At: t0.Add(time.Hour),
		Releases: map[string]*ReleaseValues{"kyverno/kyverno": {Chart: "kyverno", ChartVersion: "3.8.2", Revision: 3, Values: kyvernoValues()}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// The workload runs a value the release's values do not hold: the step's
// value goes in the block that names it, like any other, even when the values
// already hold it, and the text says what differs.
func TestRenderExport_DriftIsPatchedWhereTheValuesKeepIt(t *testing.T) {
	for _, newCPU := range []string{"100m", "60m"} {
		r := renderDrift(t, driftPlan(newCPU), ExportCommands)
		for _, want := range []string{
			"#   container controller: cpu request 160m → " + newCPU + "  (values: reportsController.resources)",
			"#     Changed outside Helm: cpu request 160m in the cluster, 100m in the values.\n",
			"cat > kyverno-values-patch.yaml <<'EOF'",
			"reportsController:\n  resources:\n    requests:\n      cpu: " + newCPU + "\n",
			"helm upgrade kyverno \"$CHART_KYVERNO\" --version 3.8.2 -n kyverno --reuse-values -f kyverno-values-patch.yaml",
		} {
			if !strings.Contains(r.Text, want) {
				t.Fatalf("%s: missing %q in:\n%s", newCPU, want, r.Text)
			}
		}
		if strings.Contains(r.Text, "Not placed") {
			t.Fatalf("%s: nothing unplaced:\n%s", newCPU, r.Text)
		}
		if !strings.Contains(strings.Join(r.Notes, "\n"), "1 workload was changed outside Helm") {
			t.Fatalf("notes = %v", r.Notes)
		}
	}
}

// What the plan left out travels with the export, each with its reason, so
// whoever applies it from the file knows.
func TestRenderExport_LeftOut(t *testing.T) {
	for _, f := range []ExportFormat{ExportCommands, ExportDiff} {
		r := renderDrift(t, driftPlan("100m"), f)
		for _, want := range []string{
			"# Left out (2), each with its reason:",
			"#   monitoring/alertmanager — managed by an operator: Alertmanager/main reconciles it; the change belongs in that resource",
			"#   argocd/argocd-server — nothing to resize\n",
		} {
			if !strings.Contains(r.Text, want) {
				t.Fatalf("%s: missing %q in:\n%s", f, want, r.Text)
			}
		}
	}
}
