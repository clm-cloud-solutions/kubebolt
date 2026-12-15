package agent

import (
	"context"
	"net"
	"strings"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"

	"github.com/kubebolt/kubebolt/apps/api/internal/agent/channel"
	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	agentv2 "github.com/kubebolt/kubebolt/packages/proto/gen/kubebolt/agent/v2"
)

// An agent that could not read the kube-system UID when it started reports
// UnknownClusterID ("local"). That showed a node added to a cluster as a
// cluster of its own, under the real one's name. These tests pin that such an
// agent is refused before anything registers or writes for it, and that no
// registration path accepts the id.

func TestIsUnknownClusterID(t *testing.T) {
	for id, want := range map[string]bool{
		"":                                     true,
		UnknownClusterID:                       true,
		"0f1e2d3c-4b5a-4968-8a7b-6c5d4e3f2a1b": false,
		"c1":                                   false,
	} {
		if got := IsUnknownClusterID(id); got != want {
			t.Errorf("IsUnknownClusterID(%q) = %v, want %v", id, got, want)
		}
	}
}

func TestAgentClusterUnknown(t *testing.T) {
	scoped := &auth.AgentIdentity{Mode: auth.ModeIngestToken, TenantID: "t1", ClusterID: "c1"}
	unscoped := &auth.AgentIdentity{Mode: auth.ModeIngestToken, TenantID: "t1"}
	selfFallback := &auth.AgentIdentity{Mode: auth.ModeTokenReview, ClusterID: UnknownClusterID}
	cases := []struct {
		name string
		id   *auth.AgentIdentity
		hint string
		want bool
	}{
		{"agent names its cluster", unscoped, "uid-a", false},
		{"agent says it does not know", unscoped, UnknownClusterID, true},
		{"scoped token does not rescue an agent that says local", scoped, UnknownClusterID, true},
		{"no hint, scoped token names the cluster", scoped, "", false},
		{"no hint, unscoped token", unscoped, "", true},
		{"no hint, no identity", nil, "", true},
		{"no hint, identity names local", selfFallback, "", true},
		{"no identity, agent names its cluster", nil, "uid-a", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := agentClusterUnknown(tc.id, tc.hint); got != tc.want {
				t.Errorf("agentClusterUnknown(%+v, %q) = %v, want %v", tc.id, tc.hint, got, tc.want)
			}
		})
	}
}

func TestMaybeAutoRegister_NeverRegistersUnknownCluster(t *testing.T) {
	for _, caps := range [][]string{{"metrics", "kube-proxy"}, {"metrics"}} {
		for _, id := range []string{UnknownClusterID, ""} {
			reg := &fakeRegistrar{}
			got := maybeAutoRegisterCluster(reg, channel.NewAgentRegistry(), true, id, "lab-cluster", caps, "")
			if got {
				t.Errorf("caps=%v id=%q: registered a cluster that is not one", caps, id)
			}
			if len(reg.added)+len(reg.metricsAdded) != 0 {
				t.Errorf("caps=%v id=%q: registrar touched: added=%v metrics=%v",
					caps, id, reg.added, reg.metricsAdded)
			}
		}
	}
}

// startChannelServer is startBufconnServer with the Server options a test
// needs (registrar, auto-register).
func startChannelServer(t *testing.T, cfg AuthConfig, w MetricsWriter, opts ...Option) func(ctx context.Context) (*grpc.ClientConn, error) {
	t.Helper()
	lis := bufconn.Listen(1024 * 1024)
	srv := grpc.NewServer(
		grpc.UnaryInterceptor(UnaryAuthInterceptor(cfg)),
		grpc.StreamInterceptor(StreamAuthInterceptor(cfg)),
	)
	agentv2.RegisterAgentChannelServer(srv, NewServer(w, opts...))
	go func() { _ = srv.Serve(lis) }()
	t.Cleanup(func() {
		srv.Stop()
		_ = lis.Close()
	})
	return func(ctx context.Context) (*grpc.ClientConn, error) {
		return grpc.NewClient(
			"passthrough:///bufnet",
			grpc.WithContextDialer(func(_ context.Context, _ string) (net.Conn, error) { return lis.Dial() }),
			grpc.WithTransportCredentials(insecure.NewCredentials()),
		)
	}
}

func TestChannel_RefusesAgentThatDoesNotKnowItsCluster(t *testing.T) {
	scoped := &auth.AgentIdentity{Mode: auth.ModeIngestToken, TenantID: "t1", ClusterID: "c1"}
	cases := []struct {
		name string
		cfg  AuthConfig
		hint string
	}{
		{"says local, auth disabled", AuthConfig{Enforcement: EnforcementDisabled}, UnknownClusterID},
		{"names no cluster, auth disabled", AuthConfig{Enforcement: EnforcementDisabled}, ""},
		// The identity's cluster does not rescue it: the agent stamps "local"
		// on its own samples.
		{"says local, token scoped to a cluster", AuthConfig{
			Enforcement:   EnforcementEnforced,
			Authenticator: &stubAuther{mode: auth.ModeIngestToken, returns: scoped},
		}, UnknownClusterID},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := &fakeRegistrar{}
			w := &captureWriter{}
			dial := startChannelServer(t, tc.cfg, w,
				WithRegistry(channel.NewAgentRegistry()),
				WithClusterRegistrar(reg),
				WithAutoRegisterClusters(true),
			)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			ctx = metadata.NewOutgoingContext(ctx, metadata.New(map[string]string{
				auth.MetadataAuthMode:      string(auth.ModeIngestToken),
				auth.MetadataAuthorization: "Bearer kb_dummy",
			}))
			conn, err := dial(ctx)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer conn.Close()

			_, err = helloWith(ctx, conn, &agentv2.Hello{
				NodeName:     "node-2",
				AgentVersion: "1.4.11",
				ClusterHint:  tc.hint,
				Capabilities: []string{"metrics", "kube-proxy"},
				Labels:       map[string]string{"kubebolt.io/cluster-name": "lab-cluster"},
			})
			if status.Code(err) != codes.FailedPrecondition {
				t.Fatalf("err = %v, want FailedPrecondition", err)
			}
			if !strings.Contains(status.Convert(err).Message(), "cluster identity unknown") {
				t.Errorf("message does not tell the operator what happened: %q", status.Convert(err).Message())
			}
			if len(reg.added)+len(reg.metricsAdded) != 0 {
				t.Errorf("registrar touched for a refused agent: added=%v metrics=%v", reg.added, reg.metricsAdded)
			}
			if w.batches != 0 {
				t.Errorf("%d metric batches written for a refused agent", w.batches)
			}
		})
	}
}

// An old agent that sends no hint but holds a token bound to a cluster is that
// cluster: the refusal must not catch it.
func TestChannel_ScopedTokenWithoutHintIsTheTokensCluster(t *testing.T) {
	scoped := &auth.AgentIdentity{Mode: auth.ModeIngestToken, TenantID: "t1", ClusterID: "c1"}
	dial := startChannelServer(t, AuthConfig{
		Enforcement:   EnforcementEnforced,
		Authenticator: &stubAuther{mode: auth.ModeIngestToken, returns: scoped},
	}, &captureWriter{})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ctx = metadata.NewOutgoingContext(ctx, metadata.New(map[string]string{
		auth.MetadataAuthMode:      string(auth.ModeIngestToken),
		auth.MetadataAuthorization: "Bearer kb_dummy",
	}))
	conn, err := dial(ctx)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	w, err := helloWith(ctx, conn, &agentv2.Hello{NodeName: "node-a", AgentVersion: "test"})
	if err != nil {
		t.Fatalf("handshake: %v", err)
	}
	if w.GetClusterId() != "c1" {
		t.Errorf("cluster_id = %q, want the token's c1", w.GetClusterId())
	}
}
