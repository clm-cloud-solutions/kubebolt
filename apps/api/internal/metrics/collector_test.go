package metrics

import (
	"context"
	"errors"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8stesting "k8s.io/client-go/testing"
	metricsv1beta1 "k8s.io/metrics/pkg/apis/metrics/v1beta1"
	metricsfake "k8s.io/metrics/pkg/client/clientset/versioned/fake"
)

// fakeServer answers the collector's reads from what the test sets.
type fakeServer struct {
	pods  map[string][]string // namespace -> pod names
	nodes []string
	fail  map[string]bool // namespace whose pod read fails ("" = cluster-wide)
	now   time.Time
}

func newTestCollector(f *fakeServer, namespaces []string) *Collector {
	usage := corev1.ResourceList{
		corev1.ResourceCPU:    resource.MustParse("10m"),
		corev1.ResourceMemory: resource.MustParse("1Mi"),
	}
	client := metricsfake.NewSimpleClientset()
	client.PrependReactor("list", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if f.fail[a.GetNamespace()] {
			return true, nil, errors.New("metrics server unavailable")
		}
		list := &metricsv1beta1.PodMetricsList{}
		for ns, names := range f.pods {
			if a.GetNamespace() != "" && a.GetNamespace() != ns {
				continue
			}
			for _, name := range names {
				list.Items = append(list.Items, metricsv1beta1.PodMetrics{
					ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name},
					Containers: []metricsv1beta1.ContainerMetrics{{Name: "app", Usage: usage}},
				})
			}
		}
		return true, list, nil
	})
	client.PrependReactor("list", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
		list := &metricsv1beta1.NodeMetricsList{}
		for _, name := range f.nodes {
			list.Items = append(list.Items, metricsv1beta1.NodeMetrics{ObjectMeta: metav1.ObjectMeta{Name: name}, Usage: usage})
		}
		return true, list, nil
	})
	c := NewCollector(client, 30*time.Second, namespaces)
	c.now = func() time.Time { return f.now }
	return c
}

func TestPoll_ForgetsPodsAndNodesThatAreGone(t *testing.T) {
	f := &fakeServer{pods: map[string][]string{"prod": {"web", "job-1"}}, nodes: []string{"n1", "n2"}, now: time.Unix(1000, 0)}
	c := newTestCollector(f, nil)
	c.Poll(context.Background())
	if len(c.GetAllPodMetrics()) != 2 || len(c.GetAllNodeMetrics()) != 2 {
		t.Fatalf("first poll: got %d pods, %d nodes, want 2 and 2", len(c.GetAllPodMetrics()), len(c.GetAllNodeMetrics()))
	}

	// One missed read keeps the reading.
	f.pods["prod"], f.nodes = []string{"web"}, []string{"n1"}
	f.now = f.now.Add(30 * time.Second)
	c.Poll(context.Background())
	if c.GetPodMetrics("prod", "job-1") == nil || c.GetNodeMetrics("n2") == nil {
		t.Error("a single missed read dropped the last reading")
	}

	f.now = f.now.Add(missedSampleGrace)
	c.Poll(context.Background())
	if c.GetPodMetrics("prod", "job-1") != nil || len(c.GetAllPodMetrics()) != 1 {
		t.Errorf("a deleted pod is still cached: %v", c.GetAllPodMetrics())
	}
	if c.GetNodeMetrics("n2") != nil || len(c.GetAllNodeMetrics()) != 1 {
		t.Errorf("a removed node is still cached: %v", c.GetAllNodeMetrics())
	}
	if c.GetPodMetrics("prod", "web") == nil {
		t.Error("the live pod was dropped")
	}
}

func TestPoll_AFailedReadForgetsNothing(t *testing.T) {
	f := &fakeServer{pods: map[string][]string{"prod": {"web"}}, fail: map[string]bool{}, now: time.Unix(1000, 0)}
	c := newTestCollector(f, nil)
	c.Poll(context.Background())
	f.fail[""] = true
	f.now = f.now.Add(time.Hour)
	c.Poll(context.Background())
	if c.GetPodMetrics("prod", "web") == nil {
		t.Error("a failed read dropped the last reading")
	}
}

// With per-namespace reads, one namespace's answer says nothing about another,
// including one whose name starts the same.
func TestPoll_PerNamespaceForgetsOnlyWhatItRead(t *testing.T) {
	f := &fakeServer{pods: map[string][]string{"prod": {"a"}, "prod-eu": {"b"}}, fail: map[string]bool{}, now: time.Unix(1000, 0)}
	c := newTestCollector(f, []string{"prod", "prod-eu"})
	c.Poll(context.Background())
	f.pods["prod"] = nil
	f.fail["prod-eu"] = true
	f.now = f.now.Add(time.Hour)
	c.Poll(context.Background())
	if c.GetPodMetrics("prod", "a") != nil {
		t.Error("the deleted pod of the namespace that answered is still cached")
	}
	if c.GetPodMetrics("prod-eu", "b") == nil {
		t.Error("the pod of the namespace whose read failed was dropped")
	}
}
