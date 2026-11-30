package usernotify

import (
	"context"
	"fmt"
)

// Preference is one row of the preferences page, defaults applied.
type Preference struct {
	Category Category `json:"kind"`
	InApp    bool     `json:"inApp"`
	Locked   bool     `json:"locked"`
}

// Preferences returns the person's effective preferences for this edition,
// in page order. isAdmin decides whether the admin-only rows are listed.
func Preferences(ctx context.Context, s Store, org, user string, isAdmin bool) ([]Preference, error) {
	stored, err := s.Prefs(ctx, org, user)
	if err != nil {
		return nil, err
	}
	var out []Preference
	for _, c := range Categories() {
		if c.AdminOnly && !isAdmin {
			continue
		}
		on := true
		if v, ok := stored[c.Category]; ok && !c.Locked {
			on = v
		}
		out = append(out, Preference{Category: c.Category, InApp: on, Locked: c.Locked})
	}
	return out, nil
}

// SetPreferences validates and writes a change of one or several
// categories. Turning a locked category off is ErrLocked; a category this
// edition has not is ErrUnknownCategory. Nothing is written when any entry
// is refused.
func SetPreferences(ctx context.Context, s Store, org, user string, changes map[Category]bool) error {
	for c, on := range changes {
		info, ok := categoryInfo(c)
		if !ok {
			return fmt.Errorf("%w: %q", ErrUnknownCategory, c)
		}
		if info.Locked && !on {
			return fmt.Errorf("%w: %q", ErrLocked, c)
		}
	}
	// A locked category is always on: storing "on" for it would be noise.
	clean := make(map[Category]bool, len(changes))
	for c, on := range changes {
		if info, _ := categoryInfo(c); info.Locked {
			continue
		}
		clean[c] = on
	}
	if len(clean) == 0 {
		return nil
	}
	return s.SetPrefs(ctx, org, user, clean)
}

// wants answers whether a person receives a kind in the bell, given their
// stored preferences.
func wants(stored map[Category]bool, k Kind) bool {
	c, ok := CategoryOf(k)
	if !ok {
		return false
	}
	info, ok := categoryInfo(c)
	if !ok {
		return false // a kind this edition does not produce
	}
	if info.Locked {
		return true
	}
	if v, ok := stored[c]; ok {
		return v
	}
	return true
}
