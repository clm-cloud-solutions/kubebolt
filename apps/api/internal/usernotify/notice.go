// Package usernotify is the personal notifications bell: one stored notice
// per person, written through a single entry point (Notifier.Notify) and read
// by the person it belongs to.
//
// It lives only inside the app. It sends no email and does not replace the
// org's channels (team alerts on Slack, Discord and email, the credit and
// agent emails, Autopilot's emails): those keep working as they do.
//
// Producers never name people. They say who a notice is for (a person, the
// team that owns a cluster, the org's admins) and the Notifier turns that
// into one row per person through an Audience, applying each person's
// preferences. The store keeps one row per (org, person, dedupe key): a
// second event with the same key updates the row instead of adding one.
package usernotify

import (
	"errors"
	"time"
)

// Kind is what happened. Several kinds can share a dedupe key: an approval
// that is resolved updates the waiting approval's notice, a plan that
// verifies updates the failed-check notice.
type Kind string

const (
	KindApprovalWaiting  Kind = "approval_waiting"
	KindApprovalResolved Kind = "approval_resolved"
	KindPlanCheckFailed  Kind = "plan_check_failed"
	KindPlanVerified     Kind = "plan_verified"
	KindClusterLost      Kind = "cluster_lost"
	KindClusterBack      Kind = "cluster_back"
	KindInsightCritical  Kind = "insight_critical"
	KindCredits80        Kind = "credits_80"
	KindCredits100       Kind = "credits_100"
	KindPaymentFailed    Kind = "payment_failed"
	KindAgentOutdated    Kind = "agent_outdated"
)

// Category groups kinds the way a person turns them on and off in the
// preferences page. One row of preferences per category, never per kind:
// «Tus Kobi Plans» covers a failed check and a verified plan alike.
type Category string

const (
	CategoryApprovals       Category = "approvals"
	CategoryPlans           Category = "plans"
	CategoryClusterContact  Category = "cluster_contact"
	CategoryInsightCritical Category = "insight_critical"
	CategoryBilling         Category = "billing"
	CategoryAgent           Category = "agent"
)

// categoryOf maps every kind to its preferences row.
var categoryOf = map[Kind]Category{
	KindApprovalWaiting:  CategoryApprovals,
	KindApprovalResolved: CategoryApprovals,
	KindPlanCheckFailed:  CategoryPlans,
	KindPlanVerified:     CategoryPlans,
	KindClusterLost:      CategoryClusterContact,
	KindClusterBack:      CategoryClusterContact,
	KindInsightCritical:  CategoryInsightCritical,
	KindCredits80:        CategoryBilling,
	KindCredits100:       CategoryBilling,
	KindPaymentFailed:    CategoryBilling,
	KindAgentOutdated:    CategoryAgent,
}

// CategoryOf answers the preferences row a kind belongs to, and false for a
// kind nobody declared.
func CategoryOf(k Kind) (Category, bool) {
	c, ok := categoryOf[k]
	return c, ok
}

// CategoryInfo describes one preferences row.
type CategoryInfo struct {
	Category Category
	// Locked rows cannot be turned off: an approval expires if nobody
	// answers it, so it always reaches the bell (N6).
	Locked bool
	// AdminOnly rows only ever reach org admins (credits, payment, agent),
	// so the preferences page shows them to admins alone.
	AdminOnly bool
}

// allCategories is every row, in the order the preferences page lists them.
// Which of them an edition has is editionCategories (categories_*.go).
var allCategories = []CategoryInfo{
	{Category: CategoryApprovals, Locked: true},
	{Category: CategoryPlans},
	{Category: CategoryClusterContact},
	{Category: CategoryInsightCritical},
	{Category: CategoryBilling, AdminOnly: true},
	{Category: CategoryAgent, AdminOnly: true},
}

// Categories returns the preferences rows this edition has, in page order.
func Categories() []CategoryInfo {
	out := make([]CategoryInfo, 0, len(allCategories))
	for _, c := range allCategories {
		if editionCategories[c.Category] {
			out = append(out, c)
		}
	}
	return out
}

func categoryInfo(c Category) (CategoryInfo, bool) {
	for _, ci := range allCategories {
		if ci.Category == c && editionCategories[c] {
			return ci, true
		}
	}
	return CategoryInfo{}, false
}

// Notice is one person's notice.
type Notice struct {
	ID     string `json:"id"`
	OrgID  string `json:"-"`
	UserID string `json:"-"`
	Kind   Kind   `json:"kind"`
	// NeedsAction marks a notice that asks this person to do something (an
	// approval waiting, a plan whose check failed). It stays true until the
	// producer resolves it, read or not; the red counter counts the unread
	// ones.
	NeedsAction bool   `json:"needsAction"`
	DedupeKey   string `json:"-"`
	// ClusterID is empty for notices about the org (credits, payment); a
	// reader only sees the notices of clusters they may read today.
	ClusterID string `json:"clusterId,omitempty"`
	Title     string `json:"title"`
	Body      string `json:"body,omitempty"`
	Link      string `json:"link,omitempty"`
	// Data carries what only some kinds use: an approval's expiresAt, its
	// outcome, the cluster's display name (DataClusterName).
	Data      map[string]any `json:"data,omitempty"`
	CreatedAt time.Time      `json:"createdAt"`
	UpdatedAt time.Time      `json:"updatedAt"`
	ReadAt    *time.Time     `json:"readAt,omitempty"`
	// CreateOnly is a write option, never stored: when the key already has a
	// notice, Upsert leaves it as it is (no new text, no move to the top). For
	// a producer that repeats the same news on every pass until something
	// else records it (the agent reminder).
	CreateOnly bool `json:"-"`
	// UpdateOnly is the other write option, never stored: only a notice that
	// already exists under the key changes; with none, nothing is written
	// and Upsert returns a zero Notice. For news about something the person
	// was told before (a critical insight that resolved): no notice of it is
	// created for whoever never got the first one.
	UpdateOnly bool `json:"-"`
}

// DataClusterName is the Data key holding the cluster's display name at the
// time of the notice. Producers write names, never ids, in the text.
const DataClusterName = "clusterName"

// Counts is what the bell polls.
type Counts struct {
	// NeedsYou counts unread notices that ask for action: the red number.
	NeedsYou int `json:"needsYou"`
	// Info counts the other unread notices: the green dot.
	Info int `json:"info"`
	// LatestAt is when any visible notice last changed, so the panel knows
	// whether its list is stale. Nil when the person has none.
	LatestAt *time.Time `json:"latestAt"`
}

// ClusterFilter narrows reads to the clusters a person may read today. A
// notice with no cluster always passes. All=true means no narrowing.
type ClusterFilter struct {
	All bool
	IDs []string
}

// Allows answers whether a notice for clusterID passes the filter.
func (f ClusterFilter) Allows(clusterID string) bool {
	if f.All || clusterID == "" {
		return true
	}
	for _, id := range f.IDs {
		if id == clusterID {
			return true
		}
	}
	return false
}

// ListQuery is one page of the panel.
type ListQuery struct {
	UnreadOnly bool
	Limit      int
	// Before is the cursor a previous page returned; empty starts at the top.
	Before   string
	Clusters ClusterFilter
}

const (
	DefaultListLimit = 30
	MaxListLimit     = 50
)

var (
	ErrNotFound  = errors.New("usernotify: notice not found")
	ErrBadCursor = errors.New("usernotify: bad cursor")
	// ErrLocked is returned when a preferences change tries to turn off a
	// locked category.
	ErrLocked = errors.New("usernotify: this category cannot be turned off")
	// ErrUnknownCategory is returned for a category this edition has not.
	ErrUnknownCategory = errors.New("usernotify: unknown category")
)
