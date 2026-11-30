package cluster

import (
	"context"
	"testing"
)

// DisplayNameForCluster names a cluster served by a context other than
// agent:<uid>: the in-cluster context of a Helm install, or a kubeconfig
// context. Plans showed such a cluster by its UID.
func TestDisplayNameForCluster_NamesClustersServedByOtherContexts(t *testing.T) {
	st := newBoltStorage(t)
	ctx := context.Background()
	m := newBareManager()
	if err := m.SetStorage(st); err != nil {
		t.Fatal(err)
	}

	// The cluster KubeBolt runs in, before anyone names it: the context's
	// name, the label the cluster list shows.
	_ = st.SetClusterUID(ctx, "in-cluster", "self-uid")
	if got := m.DisplayNameForCluster(ctx, "self-uid"); got != "in-cluster" {
		t.Errorf("in-cluster without a name = %q, want in-cluster", got)
	}
	_ = st.SetDisplayName(ctx, "in-cluster", "platform")
	if got := m.DisplayNameForCluster(ctx, "self-uid"); got != "platform" {
		t.Errorf("in-cluster = %q, want platform", got)
	}

	// A kubeconfig context, found through its cached UID.
	_ = st.SetClusterUID(ctx, "kind-lab", "lab-uid")
	if got := m.DisplayNameForCluster(ctx, "lab-uid"); got != "kind-lab" {
		t.Errorf("kubeconfig cluster without a name = %q, want kind-lab", got)
	}
	_ = st.SetDisplayName(ctx, "kind-lab", "Lab")
	if got := m.DisplayNameForCluster(ctx, "lab-uid"); got != "Lab" {
		t.Errorf("kubeconfig cluster = %q, want Lab", got)
	}

	// An agent-proxy cluster keeps its name, and one without a name answers
	// "" rather than its agent:<uid> context.
	_ = st.SetDisplayName(ctx, AgentProxyContextName("agent-uid"), "prod-eks")
	_ = st.SetClusterUID(ctx, AgentProxyContextName("agent-uid"), "agent-uid")
	if got := m.DisplayNameForCluster(ctx, "agent-uid"); got != "prod-eks" {
		t.Errorf("agent cluster = %q, want prod-eks", got)
	}
	_ = st.SetClusterUID(ctx, AgentProxyContextName("bare-uid"), "bare-uid")
	if got := m.DisplayNameForCluster(ctx, "bare-uid"); got != "" {
		t.Errorf("agent cluster without a name = %q, want empty", got)
	}
	if got := m.DisplayNameForCluster(ctx, "unknown-uid"); got != "" {
		t.Errorf("unknown cluster = %q, want empty", got)
	}
}
