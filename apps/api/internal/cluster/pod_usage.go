package cluster

import (
	corev1 "k8s.io/api/core/v1"

	"github.com/kubebolt/kubebolt/apps/api/internal/models"
)

// podUsageTotals adds up what the cluster's pods use (CPU in millicores,
// memory in bytes), over the pods that exist: the same set the overview's
// requests and limits come from, so the two can be compared. The metrics cache
// is not that set, since it holds a deleted pod's last reading for a while;
// summing the cache counted those pods as running. It is summed whole only
// when the pods cannot be listed.
func podUsageTotals(pods []*corev1.Pod, canListPods bool, metrics map[string]*models.MetricPoint) (cpu, mem int64) {
	if !canListPods {
		for _, m := range metrics {
			cpu += m.CPUUsage
			mem += m.MemUsage
		}
		return cpu, mem
	}
	for _, pod := range pods {
		if pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
			continue // finished: it uses nothing, whatever its last reading was
		}
		if m := metrics[pod.Namespace+"/"+pod.Name]; m != nil {
			cpu += m.CPUUsage
			mem += m.MemUsage
		}
	}
	return cpu, mem
}
