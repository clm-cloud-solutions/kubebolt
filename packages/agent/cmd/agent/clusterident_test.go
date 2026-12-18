package main

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// fakeClock is a clock whose sleeps return at once and move it forward.
type fakeClock struct {
	t      time.Time
	sleeps []time.Duration
}

func (c *fakeClock) now() time.Time { return c.t }

func (c *fakeClock) sleep(ctx context.Context, d time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.sleeps = append(c.sleeps, d)
	c.t = c.t.Add(d)
	return nil
}

// The case that made a node a cluster of its own: the apiserver does not
// answer during the first seconds of a new node, then does. The agent must
// wait for it instead of reporting "local".
func TestWaitForClusterUID_WaitsForTheApiserver(t *testing.T) {
	clk := &fakeClock{t: time.Unix(0, 0)}
	calls := 0
	read := func(context.Context) (string, error) {
		calls++
		if calls < 6 {
			return "", errors.New("dial tcp: i/o timeout")
		}
		return "uid-1", nil
	}
	uid, err := waitForClusterUID(context.Background(), read, 5*time.Minute, clk.now, clk.sleep)
	if err != nil || uid != "uid-1" {
		t.Fatalf("got (%q, %v), want uid-1", uid, err)
	}
	// Backs off from 2 s, doubling, capped at 15 s.
	want := []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second, 15 * time.Second, 15 * time.Second}
	if !reflect.DeepEqual(clk.sleeps, want) {
		t.Errorf("sleeps = %v, want %v", clk.sleeps, want)
	}
}

// Past the window the agent gives up with an error (main exits and the
// kubelet restarts the pod), never with a made-up cluster id.
func TestWaitForClusterUID_GivesUpAfterTheWindow(t *testing.T) {
	clk := &fakeClock{t: time.Unix(0, 0)}
	read := func(context.Context) (string, error) { return "", errors.New("connection refused") }
	uid, err := waitForClusterUID(context.Background(), read, 5*time.Minute, clk.now, clk.sleep)
	if err == nil {
		t.Fatalf("got uid %q, want an error", uid)
	}
	if uid != "" {
		t.Errorf("uid = %q on failure, want empty", uid)
	}
	if elapsed := clk.t.Sub(time.Unix(0, 0)); elapsed < 5*time.Minute {
		t.Errorf("gave up after %s, before the 5m window", elapsed)
	}
	for _, s := range []string{"could not read the kube-system namespace UID", "connection refused", "cluster.id"} {
		if !strings.Contains(err.Error(), s) {
			t.Errorf("error %q does not mention %q", err, s)
		}
	}
}

func TestWaitForClusterUID_NamesTheMissingPermission(t *testing.T) {
	clk := &fakeClock{t: time.Unix(0, 0)}
	forbidden := apierrors.NewForbidden(schema.GroupResource{Resource: "namespaces"}, "kube-system", errors.New("no"))
	read := func(context.Context) (string, error) { return "", forbidden }
	_, err := waitForClusterUID(context.Background(), read, time.Minute, clk.now, clk.sleep)
	if err == nil || !strings.Contains(err.Error(), "needs get on namespaces") {
		t.Fatalf("err = %v, want the RBAC hint", err)
	}
}

func TestWaitForClusterUID_EmptyUIDIsNotAnAnswer(t *testing.T) {
	clk := &fakeClock{t: time.Unix(0, 0)}
	calls := 0
	read := func(context.Context) (string, error) {
		calls++
		if calls == 1 {
			return "", nil
		}
		return "uid-2", nil
	}
	uid, err := waitForClusterUID(context.Background(), read, time.Minute, clk.now, clk.sleep)
	if err != nil || uid != "uid-2" {
		t.Fatalf("got (%q, %v), want uid-2", uid, err)
	}
}

func TestWaitForClusterUID_StopsWhenTheContextEnds(t *testing.T) {
	clk := &fakeClock{t: time.Unix(0, 0)}
	ctx, cancel := context.WithCancel(context.Background())
	read := func(context.Context) (string, error) {
		cancel() // SIGTERM while waiting
		return "", errors.New("i/o timeout")
	}
	uid, err := waitForClusterUID(ctx, read, 5*time.Minute, clk.now, clk.sleep)
	if !errors.Is(err, context.Canceled) || uid != "" {
		t.Fatalf("got (%q, %v), want context.Canceled", uid, err)
	}
}

func TestResolveClusterIdent_OverrideSkipsTheLookup(t *testing.T) {
	t.Setenv("KUBEBOLT_AGENT_CLUSTER_ID", "uid-from-chart")
	t.Setenv("KUBEBOLT_AGENT_CLUSTER_NAME", "lab")
	id, name, err := resolveClusterIdent(context.Background())
	if err != nil || id != "uid-from-chart" || name != "lab" {
		t.Fatalf("got (%q, %q, %v), want (uid-from-chart, lab, nil)", id, name, err)
	}
}

func TestResolveClusterIdent_OutsideAClusterReportsLocal(t *testing.T) {
	t.Setenv("KUBEBOLT_AGENT_CLUSTER_ID", "")
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")
	id, _, err := resolveClusterIdent(context.Background())
	if err != nil || id != outOfClusterID {
		t.Fatalf("got (%q, %v), want (%q, nil)", id, err, outOfClusterID)
	}
}
