package usernotify

import (
	"context"
	"encoding/base64"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Store keeps the notices and the preferences. Every method takes the org
// the row belongs to: Postgres runs it under that org's RLS context; the
// Bolt store of a single-org install accepts it, like the other OSS stores.
//
// Two implementations keep one contract (StoreContract in storetest.go):
// PostgresStore (EE with a database) and BoltStore (OSS, EE single-org).
type Store interface {
	// Upsert writes n for (n.OrgID, n.UserID, n.DedupeKey). A new key inserts
	// an unread notice. An existing one takes the new kind, text, link,
	// cluster, data and needs_action, and moves updated_at; it goes back to
	// unread only when it asks for action again (needs_action false → true),
	// so good news never raises the counter. With n.CreateOnly an existing
	// notice is returned as it is; with n.UpdateOnly a missing one is not
	// created (a zero Notice comes back). Returns the stored notice.
	Upsert(ctx context.Context, n Notice) (Notice, error)
	// List returns one page, needs-action notices first and each group
	// newest first, and the cursor of the next page ("" on the last).
	List(ctx context.Context, org, user string, q ListQuery) ([]Notice, string, error)
	// Counts is the bell's poll.
	Counts(ctx context.Context, org, user string, f ClusterFilter) (Counts, error)
	// MarkRead marks one of the person's notices read. ErrNotFound when the
	// id is not theirs. Marking a read notice again keeps its first read_at.
	MarkRead(ctx context.Context, org, user, id string, at time.Time) error
	// MarkAllRead marks every unread notice the filter lets through read and
	// answers how many changed.
	MarkAllRead(ctx context.Context, org, user string, f ClusterFilter, at time.Time) (int, error)
	// Prefs returns the categories the person changed; the defaults (every
	// category on) live in code, not in rows.
	Prefs(ctx context.Context, org, user string) (map[Category]bool, error)
	// SetPrefs writes the given categories. Validation (locked, unknown) is
	// the caller's: SetPreferences.
	SetPrefs(ctx context.Context, org, user string, changes map[Category]bool) error
	// PruneOrg deletes the org's notices not updated since before (the
	// hourly retention pass, 30 days by default).
	PruneOrg(org string, before time.Time) (int, error)
	// DeleteUser removes a person's notices and preferences (user deleted).
	DeleteUser(ctx context.Context, org, user string) error
	// Keys lists the distinct dedupe keys of the org's notices of one kind,
	// across people. A producer that must remember what it told (the cluster
	// contact detector: which losses are still open) reads it back from here
	// instead of keeping a ledger of its own.
	Keys(ctx context.Context, org string, kind Kind) ([]string, error)
}

// cursor is the position after the last notice of a page, in list order:
// needs_action DESC, updated_at DESC, id DESC.
type cursor struct {
	NeedsAction bool
	UpdatedAt   time.Time
	ID          string
}

func encodeCursor(n Notice) string {
	na := "0"
	if n.NeedsAction {
		na = "1"
	}
	raw := na + "|" + strconv.FormatInt(n.UpdatedAt.UnixNano(), 10) + "|" + n.ID
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}

func decodeCursor(s string) (*cursor, error) {
	if s == "" {
		return nil, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, ErrBadCursor
	}
	parts := strings.SplitN(string(raw), "|", 3)
	if len(parts) != 3 || (parts[0] != "0" && parts[0] != "1") || parts[2] == "" {
		return nil, ErrBadCursor
	}
	ns, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return nil, ErrBadCursor
	}
	return &cursor{NeedsAction: parts[0] == "1", UpdatedAt: time.Unix(0, ns).UTC(), ID: parts[2]}, nil
}

// before answers whether n sorts after c in list order, i.e. belongs on a
// later page than the notice c was taken from.
func (c *cursor) before(n Notice) bool {
	if n.NeedsAction != c.NeedsAction {
		return !n.NeedsAction // needs-action notices come first
	}
	if !n.UpdatedAt.Equal(c.UpdatedAt) {
		return n.UpdatedAt.Before(c.UpdatedAt)
	}
	return n.ID < c.ID
}

// listLess is the list order: needs-action first, then newest, then id.
func listLess(a, b Notice) bool {
	if a.NeedsAction != b.NeedsAction {
		return a.NeedsAction
	}
	if !a.UpdatedAt.Equal(b.UpdatedAt) {
		return a.UpdatedAt.After(b.UpdatedAt)
	}
	return a.ID > b.ID
}

func clampLimit(n int) int {
	if n <= 0 {
		return DefaultListLimit
	}
	if n > MaxListLimit {
		return MaxListLimit
	}
	return n
}

// validateNotice is what every store checks before a write.
func validateNotice(n Notice) error {
	switch {
	case n.UserID == "":
		return fmt.Errorf("usernotify: notice without a person")
	case n.DedupeKey == "":
		return fmt.Errorf("usernotify: notice without a dedupe key")
	case n.Title == "":
		return fmt.Errorf("usernotify: notice without a title")
	}
	if _, ok := CategoryOf(n.Kind); !ok {
		return fmt.Errorf("usernotify: unknown kind %q", n.Kind)
	}
	return nil
}
