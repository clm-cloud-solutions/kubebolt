package usernotify

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sort"
)

// Role is a person's role in the org, as the Audience reports it.
type Role string

const (
	RoleViewer Role = "viewer"
	RoleEditor Role = "editor"
	RoleAdmin  Role = "admin"
)

func (r Role) rank() int {
	switch r {
	case RoleAdmin:
		return 3
	case RoleEditor:
		return 2
	case RoleViewer:
		return 1
	}
	return 0
}

// AtLeast answers whether r is min or above.
func (r Role) AtLeast(min Role) bool { return r.rank() >= min.rank() }

// Member is one person an Audience resolves to.
type Member struct {
	UserID string
	Role   Role
}

// Audience turns "who a notice is for" into people. EE answers it with teams
// and org roles; OSS with the users of its single org.
type Audience interface {
	// User answers the person if they still exist in the org.
	User(ctx context.Context, org, userID string) (Member, bool, error)
	// ClusterTeam answers the members of the team that owns the cluster
	// (the org's default team when the cluster has no owner), the same
	// team the org's alerts go to.
	ClusterTeam(ctx context.Context, org, clusterID string) ([]Member, error)
	// OrgAdmins answers the org's admins.
	OrgAdmins(ctx context.Context, org string) ([]Member, error)
}

// Recipients says who a notice is for. Exactly one form is set.
type Recipients struct {
	// UserID: one person (the author of a Kobi Plan). A person who is no
	// longer in the org gets nothing.
	UserID string
	// ClusterTeam: the team that owns Message.ClusterID. MinRole narrows it
	// (approvals: editor and above, since approving needs editor); when
	// nobody in the team reaches MinRole, the notice goes to the org's
	// admins instead.
	ClusterTeam bool
	MinRole     Role
	// OrgAdmins: every admin of the org (credits, payment, agent).
	OrgAdmins bool
}

// Message is what a producer says. The text is English, like the rest of
// the product, and names the cluster by its display name, never its id.
type Message struct {
	Kind        Kind
	NeedsAction bool
	DedupeKey   string
	ClusterID   string
	ClusterName string
	Title       string
	Body        string
	Link        string
	Data        map[string]any
	// CreateOnly: a notice already under DedupeKey stays untouched.
	CreateOnly bool
	// UpdateOnly: only an existing notice under DedupeKey changes.
	UpdateOnly bool
}

// Notifier is the single entry point every producer calls.
type Notifier struct {
	store    Store
	audience Audience
	log      *slog.Logger
}

// NewNotifier returns a Notifier. A nil store or audience gives a Notifier
// whose Notify does nothing, so a producer never has to check.
func NewNotifier(store Store, audience Audience, log *slog.Logger) *Notifier {
	if log == nil {
		log = slog.Default()
	}
	return &Notifier{store: store, audience: audience, log: log}
}

// ErrNoRecipients is returned when Recipients sets no form or several.
var ErrNoRecipients = errors.New("usernotify: recipients must set exactly one of UserID, ClusterTeam, OrgAdmins")

// Notify resolves the recipients, drops the people who turned the kind off
// and writes one notice per remaining person. It answers how many notices it
// wrote. A failure for one person does not stop the others; the first error
// is returned after trying them all.
func (n *Notifier) Notify(ctx context.Context, org string, to Recipients, msg Message) (int, error) {
	if n == nil || n.store == nil || n.audience == nil {
		return 0, nil
	}
	if _, ok := CategoryOf(msg.Kind); !ok {
		return 0, fmt.Errorf("usernotify: unknown kind %q", msg.Kind)
	}
	people, err := n.resolve(ctx, org, to, msg.ClusterID)
	if err != nil {
		return 0, err
	}
	data := msg.Data
	if msg.ClusterName != "" {
		data = make(map[string]any, len(msg.Data)+1)
		for k, v := range msg.Data {
			data[k] = v
		}
		data[DataClusterName] = msg.ClusterName
	}
	written := 0
	var firstErr error
	for _, uid := range people {
		stored, err := n.store.Prefs(ctx, org, uid)
		if err != nil {
			stored = nil // fail open to the defaults: every category on
			n.log.Warn("usernotify: cannot read preferences, using defaults",
				slog.String("org", org), slog.String("user", uid), slog.String("error", err.Error()))
		}
		if !wants(stored, msg.Kind) {
			continue
		}
		saved, err := n.store.Upsert(ctx, Notice{
			OrgID:       org,
			UserID:      uid,
			Kind:        msg.Kind,
			NeedsAction: msg.NeedsAction,
			DedupeKey:   msg.DedupeKey,
			ClusterID:   msg.ClusterID,
			Title:       msg.Title,
			Body:        msg.Body,
			Link:        msg.Link,
			Data:        data,
			CreateOnly:  msg.CreateOnly,
			UpdateOnly:  msg.UpdateOnly,
		})
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			n.log.Warn("usernotify: cannot write notice",
				slog.String("org", org), slog.String("user", uid),
				slog.String("kind", string(msg.Kind)), slog.String("error", err.Error()))
			continue
		}
		if saved.ID != "" {
			written++
		}
	}
	return written, firstErr
}

// resolve turns Recipients into user ids, deduplicated and sorted.
func (n *Notifier) resolve(ctx context.Context, org string, to Recipients, clusterID string) ([]string, error) {
	forms := 0
	if to.UserID != "" {
		forms++
	}
	if to.ClusterTeam {
		forms++
	}
	if to.OrgAdmins {
		forms++
	}
	if forms != 1 {
		return nil, ErrNoRecipients
	}
	var members []Member
	switch {
	case to.UserID != "":
		m, ok, err := n.audience.User(ctx, org, to.UserID)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, nil
		}
		members = []Member{m}
	case to.ClusterTeam:
		team, err := n.audience.ClusterTeam(ctx, org, clusterID)
		if err != nil {
			return nil, err
		}
		for _, m := range team {
			if to.MinRole == "" || m.Role.AtLeast(to.MinRole) {
				members = append(members, m)
			}
		}
		if len(members) == 0 && to.MinRole != "" {
			admins, err := n.audience.OrgAdmins(ctx, org)
			if err != nil {
				return nil, err
			}
			members = admins
		}
	case to.OrgAdmins:
		admins, err := n.audience.OrgAdmins(ctx, org)
		if err != nil {
			return nil, err
		}
		members = admins
	}
	seen := make(map[string]bool, len(members))
	var out []string
	for _, m := range members {
		if m.UserID == "" || seen[m.UserID] {
			continue
		}
		seen[m.UserID] = true
		out = append(out, m.UserID)
	}
	sort.Strings(out)
	return out, nil
}
