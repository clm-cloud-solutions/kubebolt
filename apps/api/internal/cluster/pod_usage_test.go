package cluster

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubebolt/kubebolt/apps/api/internal/models"
)

func TestPodUsageTotals_CountsOnlyPodsThatExist(t *testing.T) {
	pod := func(name string, phase corev1.PodPhase) *corev1.Pod {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Namespace: "prod", Name: name},
			Status:     corev1.PodStatus{Phase: phase},
		}
	}
	pods := []*corev1.Pod{
		pod("web", corev1.PodRunning),
		pod("done", corev1.PodSucceeded),
		pod("no-reading-yet", corev1.PodRunning),
	}
	metrics := map[string]*models.MetricPoint{
		"prod/web":     {CPUUsage: 10, MemUsage: 100},
		"prod/done":    {CPUUsage: 500, MemUsage: 5000},
		"prod/deleted": {CPUUsage: 700, MemUsage: 7000},
	}

	if cpu, mem := podUsageTotals(pods, true, metrics); cpu != 10 || mem != 100 {
		t.Errorf("got cpu=%d mem=%d, want 10 and 100: only the running pod uses anything", cpu, mem)
	}
	// Every pod gone is zero, not "fall back to the cache".
	if cpu, mem := podUsageTotals(nil, true, metrics); cpu != 0 || mem != 0 {
		t.Errorf("no pods: got cpu=%d mem=%d, want 0 and 0", cpu, mem)
	}
	if cpu, mem := podUsageTotals(nil, false, metrics); cpu != 1210 || mem != 12100 {
		t.Errorf("pods not listable: got cpu=%d mem=%d, want the cache's 1210 and 12100", cpu, mem)
	}
}
