package nodepool

import "testing"

// Each provider's label names the pool; Karpenter wins on an EKS node, and a
// node with none is in no pool.
func TestOf(t *testing.T) {
	for _, c := range []struct {
		labels       map[string]string
		name, source string
	}{
		{map[string]string{"eks.amazonaws.com/nodegroup": "ng-a"}, "ng-a", EKS},
		{map[string]string{"kubernetes.azure.com/agentpool": "userpool", "agentpool": "userpool"}, "userpool", AKS},
		{map[string]string{"agentpool": "legacy"}, "legacy", AKS},
		{map[string]string{"cloud.google.com/gke-nodepool": "default-pool"}, "default-pool", GKE},
		{map[string]string{"karpenter.sh/nodepool": "general", "eks.amazonaws.com/nodegroup": "system"}, "general", Karpenter},
		{map[string]string{"karpenter.sh/provisioner-name": "old"}, "old", Karpenter},
		{map[string]string{"kubernetes.io/hostname": "kind-worker"}, "", None},
		{nil, "", None},
	} {
		name, source := Of(c.labels)
		if name != c.name || source != c.source {
			t.Errorf("Of(%v) = %q, %q; want %q, %q", c.labels, name, source, c.name, c.source)
		}
	}
}
