package main

import (
	"context"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
)

// The stores the bell's audience reads (usernotify_audience.go). This edition
// has one org and no cluster ownership, so main.go passes no team store and
// no router: a cluster's team is the whole org.
type memberLister interface {
	ListMembers(ctx context.Context, teamID string) ([]auth.Membership, error)
	EnsureDefaultTeam(ctx context.Context, orgID string) (*auth.Team, error)
}

type userLookup interface {
	GetUser(ctx context.Context, id string) (*auth.User, error)
	ListUsers(ctx context.Context) ([]auth.User, error)
}
