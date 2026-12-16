package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// How the agent waits for its cluster identity. A node that has just joined a
// cluster can take a while before its pods reach the apiserver: its network
// plugin and service routing come up after the kubelet starts the pods. Up to
// 1.4.11 the agent tried for 30 seconds, then reported cluster_id "local" until
// its pod restarted. The backend registered that as a cluster of its own, so
// the new node showed up as a second cluster with the real one's name. The
// agent now keeps trying, and exits when the window ends, so the kubelet
// restarts the pod: kubectl get pods shows the restarts, and CrashLoopBackOff
// while the kubelet waits between repeated ones. It never connects without
// knowing its cluster.
var identityRetryWindow = 5 * time.Minute

const (
	identityRetryFirst = 2 * time.Second
	identityRetryMax   = 15 * time.Second
	identityGetTimeout = 5 * time.Second
	identityLogEvery   = 30 * time.Second
)

// outOfClusterID is what an agent run outside a cluster reports when
// KUBEBOLT_AGENT_CLUSTER_ID is not set (a binary run on a laptop). It names no
// cluster: the backend refuses an agent that reports it.
const outOfClusterID = "local"

// clusterIDHint is the remedy every give-up message carries.
const clusterIDHint = "set cluster.id in the kubebolt-agent chart (KUBEBOLT_AGENT_CLUSTER_ID) to the UID of the kube-system namespace: " +
	"kubectl get namespace kube-system -o jsonpath='{.metadata.uid}'"

// resolveClusterIdent determines the (cluster_id, cluster_name) pair
// that every sample this agent emits gets tagged with. The ID is the
// cornerstone of multi-cluster correctness — two agents running in
// different clusters must have different IDs, otherwise VM sums their
// samples together and dashboards lie.
//
// Priority for cluster_id:
//  1. KUBEBOLT_AGENT_CLUSTER_ID env var (helm `cluster.id`): an operator
//     override. No lookup, so no dependence on the network at startup.
//  2. Inside a cluster: the `kube-system` namespace UID, read from the
//     apiserver. Every cluster has a unique, immutable UID there. The agent
//     waits for it (waitForClusterUID) and returns an error when it cannot
//     read it within identityRetryWindow, or when ctx ends first.
//  3. Outside a cluster: outOfClusterID, with a warning.
//
// cluster_name is a pure display label, set via
// KUBEBOLT_AGENT_CLUSTER_NAME, empty when not configured.
func resolveClusterIdent(ctx context.Context) (clusterID, clusterName string, err error) {
	clusterName = os.Getenv("KUBEBOLT_AGENT_CLUSTER_NAME")

	if override := os.Getenv("KUBEBOLT_AGENT_CLUSTER_ID"); override != "" {
		return override, clusterName, nil
	}

	cfg, err := rest.InClusterConfig()
	if err != nil {
		slog.Warn(`cluster_id: not running inside a cluster and KUBEBOLT_AGENT_CLUSTER_ID is not set; reporting "local", which the backend refuses`,
			slog.String("error", err.Error()))
		return outOfClusterID, clusterName, nil
	}
	client, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return "", clusterName, fmt.Errorf("build the client that reads the cluster identity: %w", err)
	}
	read := func(ctx context.Context) (string, error) {
		ns, err := client.CoreV1().Namespaces().Get(ctx, "kube-system", metav1.GetOptions{})
		if err != nil {
			return "", err
		}
		return string(ns.UID), nil
	}
	id, err := waitForClusterUID(ctx, read, identityRetryWindow, time.Now, sleepCtx)
	return id, clusterName, err
}

// waitForClusterUID calls read until it returns a UID, backing off from
// identityRetryFirst to identityRetryMax between attempts. It returns an error
// once window has passed without one, or ctx's error when ctx ends first.
// now and sleep are the clock, injected so tests run without waiting.
func waitForClusterUID(
	ctx context.Context,
	read func(context.Context) (string, error),
	window time.Duration,
	now func() time.Time,
	sleep func(context.Context, time.Duration) error,
) (string, error) {
	start := now()
	deadline := start.Add(window)
	wait := identityRetryFirst
	var lastLog time.Time
	for attempt := 1; ; attempt++ {
		getCtx, cancel := context.WithTimeout(ctx, identityGetTimeout)
		uid, err := read(getCtx)
		cancel()
		if err == nil && uid != "" {
			if attempt > 1 {
				slog.Info("cluster_id: read the kube-system namespace UID",
					slog.Int("attempts", attempt),
					slog.Duration("waited", now().Sub(start).Round(time.Second)))
			}
			return uid, nil
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if err == nil {
			err = errors.New("the kube-system namespace has no UID")
		}
		t := now()
		if !t.Before(deadline) {
			return "", fmt.Errorf("could not read the kube-system namespace UID in %s (%d attempts): %w%s; %s",
				window, attempt, err, forbiddenHint(err), clusterIDHint)
		}
		if lastLog.IsZero() || t.Sub(lastLog) >= identityLogEvery {
			slog.Warn("cluster_id: cannot read the kube-system namespace UID yet; the agent connects once it knows its cluster",
				slog.String("error", err.Error()+forbiddenHint(err)),
				slog.Int("attempt", attempt),
				slog.Duration("gives_up_in", deadline.Sub(t).Round(time.Second)))
			lastLog = t
		}
		if err := sleep(ctx, wait); err != nil {
			return "", err
		}
		wait *= 2
		if wait > identityRetryMax {
			wait = identityRetryMax
		}
	}
}

// forbiddenHint names the missing permission when the apiserver answered but
// refused the read: waiting does not fix that, an RBAC change does.
func forbiddenHint(err error) string {
	if apierrors.IsForbidden(err) {
		return " (the agent's ServiceAccount needs get on namespaces; the chart grants it unless rbac.create=false)"
	}
	return ""
}

// sleepCtx waits for d, or returns ctx's error when ctx ends first.
func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
