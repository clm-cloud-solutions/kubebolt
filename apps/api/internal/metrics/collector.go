package metrics

import (
	"context"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	metricsv "k8s.io/metrics/pkg/client/clientset/versioned"

	"github.com/kubebolt/kubebolt/apps/api/internal/models"
)

// missedSampleGrace is how long a pod or node absent from a successful read
// keeps its last reading. Metrics Server leaves out a live pod whose node it
// could not scrape, and dropping it at once would reset the insight rules that
// need usage sustained over time. Past the grace it is gone: without an end,
// every pod that ever ran stayed here for as long as the collector lived.
const missedSampleGrace = 2 * time.Minute

// sample is a reading plus when a poll last returned it, by this process's
// clock (MetricPoint.Timestamp is the cluster's).
type sample struct {
	point    *models.MetricPoint
	lastSeen time.Time
}

// MetricsCache holds cached metrics data.
type MetricsCache struct {
	mu          sync.RWMutex
	podMetrics  map[string]sample // key: "namespace/name"
	nodeMetrics map[string]sample // key: node name
}

// Collector polls the Kubernetes Metrics Server.
type Collector struct {
	metricsClient metricsv.Interface
	cache         *MetricsCache
	available     bool
	forbidden     bool
	mu            sync.RWMutex
	interval      time.Duration
	namespaces    []string // when set, poll per-namespace instead of cluster-wide
	now           func() time.Time
}

// NewCollector creates a new metrics collector.
func NewCollector(metricsClient metricsv.Interface, interval time.Duration, namespaces []string) *Collector {
	return &Collector{
		metricsClient: metricsClient,
		cache: &MetricsCache{
			podMetrics:  make(map[string]sample),
			nodeMetrics: make(map[string]sample),
		},
		interval:   interval,
		namespaces: namespaces,
		now:        time.Now,
	}
}

// Poll runs a single metrics collection cycle. Safe to call before Start.
func (c *Collector) Poll(ctx context.Context) {
	if c.metricsClient == nil {
		return
	}
	c.poll(ctx)
}

// Start begins the polling loop. Should be called as a goroutine.
func (c *Collector) Start(ctx context.Context) {
	if c.metricsClient == nil {
		log.Println("Metrics client not available, collector disabled")
		return
	}

	ticker := time.NewTicker(c.interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			c.poll(ctx)
		}
	}
}

func (c *Collector) poll(ctx context.Context) {
	if len(c.namespaces) == 0 {
		c.pollNodeMetrics(ctx) // node metrics only available cluster-wide
	}
	c.pollPodMetrics(ctx)
}

func (c *Collector) pollNodeMetrics(ctx context.Context) {
	nodeMetrics, err := c.metricsClient.MetricsV1beta1().NodeMetricses().List(ctx, metav1.ListOptions{})
	if err != nil {
		c.mu.Lock()
		c.available = false
		if apierrors.IsForbidden(err) {
			c.forbidden = true
		}
		c.mu.Unlock()
		log.Printf("Failed to fetch node metrics: %v", err)
		return
	}

	c.mu.Lock()
	c.available = true
	c.mu.Unlock()

	c.cache.mu.Lock()
	defer c.cache.mu.Unlock()

	now := c.now()
	for _, nm := range nodeMetrics.Items {
		c.cache.nodeMetrics[nm.Name] = sample{lastSeen: now, point: &models.MetricPoint{
			Timestamp: nm.Timestamp.Time,
			Resource:  nm.Name,
			CPUUsage:  nm.Usage.Cpu().MilliValue(),
			MemUsage:  nm.Usage.Memory().Value(),
		}}
	}
	dropMissing(c.cache.nodeMetrics, "", now)
}

// dropMissing removes what has been absent for longer than the grace, among
// the keys a successful read covered (prefix "" = all of them). Call it only
// after a read that worked: a failed one says nothing about what is gone.
func dropMissing(cache map[string]sample, prefix string, now time.Time) {
	for key, s := range cache {
		if strings.HasPrefix(key, prefix) && now.Sub(s.lastSeen) > missedSampleGrace {
			delete(cache, key)
		}
	}
}

func (c *Collector) pollPodMetrics(ctx context.Context) {
	namespaces := c.namespaces
	if len(namespaces) == 0 {
		namespaces = []string{""} // empty string = cluster-wide
	}

	for _, ns := range namespaces {
		podMetrics, err := c.metricsClient.MetricsV1beta1().PodMetricses(ns).List(ctx, metav1.ListOptions{})
		if err != nil {
			if ns == "" {
				log.Printf("Failed to fetch pod metrics: %v", err)
			}
			continue
		}

		c.mu.Lock()
		c.available = true
		c.mu.Unlock()

		// Locked per namespace and after its read, so readers never wait on
		// the network.
		c.cache.mu.Lock()
		now := c.now()
		for _, pm := range podMetrics.Items {
			key := fmt.Sprintf("%s/%s", pm.Namespace, pm.Name)
			var cpuTotal, memTotal int64
			for _, container := range pm.Containers {
				cpuTotal += container.Usage.Cpu().MilliValue()
				memTotal += container.Usage.Memory().Value()
			}
			c.cache.podMetrics[key] = sample{lastSeen: now, point: &models.MetricPoint{
				Timestamp: pm.Timestamp.Time,
				Resource:  key,
				CPUUsage:  cpuTotal,
				MemUsage:  memTotal,
			}}
		}
		prefix := ""
		if ns != "" {
			prefix = ns + "/"
		}
		dropMissing(c.cache.podMetrics, prefix, now)
		c.cache.mu.Unlock()
	}
}

// IsAvailable returns whether the metrics server is reachable.
func (c *Collector) IsAvailable() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.available
}

// IsForbidden returns whether the metrics server access was denied due to permissions.
func (c *Collector) IsForbidden() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.forbidden
}

// GetPodMetrics returns metrics for a specific pod.
func (c *Collector) GetPodMetrics(namespace, name string) *models.MetricPoint {
	key := fmt.Sprintf("%s/%s", namespace, name)
	c.cache.mu.RLock()
	defer c.cache.mu.RUnlock()
	return c.cache.podMetrics[key].point
}

// GetNodeMetrics returns metrics for a specific node.
func (c *Collector) GetNodeMetrics(name string) *models.MetricPoint {
	c.cache.mu.RLock()
	defer c.cache.mu.RUnlock()
	return c.cache.nodeMetrics[name].point
}

// GetAllPodMetrics returns all cached pod metrics.
func (c *Collector) GetAllPodMetrics() map[string]*models.MetricPoint {
	c.cache.mu.RLock()
	defer c.cache.mu.RUnlock()
	result := make(map[string]*models.MetricPoint, len(c.cache.podMetrics))
	for k, v := range c.cache.podMetrics {
		result[k] = v.point
	}
	return result
}

// GetAllNodeMetrics returns all cached node metrics.
func (c *Collector) GetAllNodeMetrics() map[string]*models.MetricPoint {
	c.cache.mu.RLock()
	defer c.cache.mu.RUnlock()
	result := make(map[string]*models.MetricPoint, len(c.cache.nodeMetrics))
	for k, v := range c.cache.nodeMetrics {
		result[k] = v.point
	}
	return result
}
