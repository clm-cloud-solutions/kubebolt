// Package nodepool reads the pool a Kubernetes node belongs to from the
// labels its provider puts on it. It is the one rule the Nodes page, Kobi's
// node listing and the plans share, so all of them name a pool the same way.
package nodepool

// Who created a pool, read from the node's labels.
const (
	EKS       = "eks"
	AKS       = "aks"
	GKE       = "gke"
	Karpenter = "karpenter"
	// None: the node carries no pool label (kind, a self-managed cluster).
	None = "none"
)

// Label is a label that names a node's pool, and who sets it.
type Label struct {
	Key    string
	Source string
}

// Labels in the order they are tried: a Karpenter node on EKS also carries
// no nodegroup label, an AKS node carries the agentpool one twice.
var Labels = []Label{
	{"karpenter.sh/nodepool", Karpenter},
	{"karpenter.sh/provisioner-name", Karpenter},
	{"eks.amazonaws.com/nodegroup", EKS},
	{"kubernetes.azure.com/agentpool", AKS},
	{"agentpool", AKS},
	{"cloud.google.com/gke-nodepool", GKE},
}

// Of is the pool a node belongs to and who made it, from its labels: an
// empty name and None when no label names one.
func Of(labels map[string]string) (name, source string) {
	for _, l := range Labels {
		if v := labels[l.Key]; v != "" {
			return v, l.Source
		}
	}
	return "", None
}
