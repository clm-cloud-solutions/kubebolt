package usernotify

import (
	"bytes"
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/google/uuid"
	bolt "go.etcd.io/bbolt"
)

// BoltStore keeps the notices in BoltDB: the Community edition and an EE
// install without a database. Three buckets, all keyed by org then person,
// so one person's rows are one prefix scan:
//
//	notices: org\0user\0id     → Notice (JSON)
//	keys:    org\0user\0dedupe → id
//	prefs:   org\0user\0category → "1" | "0"
//
// A person has at most a few hundred notices (30 days), so a page is sorted
// in memory rather than kept in an index.
type BoltStore struct {
	db                   *bolt.DB
	notices, keys, prefs []byte
	now                  func() time.Time
}

var _ Store = (*BoltStore)(nil)

// NewBoltStore returns the store over the three buckets, creating them if
// they are missing.
func NewBoltStore(db *bolt.DB, notices, keys, prefs []byte) (*BoltStore, error) {
	if err := db.Update(func(tx *bolt.Tx) error {
		for _, b := range [][]byte{notices, keys, prefs} {
			if _, err := tx.CreateBucketIfNotExists(b); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	return &BoltStore{db: db, notices: notices, keys: keys, prefs: prefs, now: defaultNow}, nil
}

// defaultNow is UTC at Postgres' precision, so both stores order and page
// identically.
func defaultNow() time.Time { return time.Now().UTC().Truncate(time.Microsecond) }

func personPrefix(org, user string) []byte {
	return []byte(org + "\x00" + user + "\x00")
}

func (s *BoltStore) Upsert(_ context.Context, n Notice) (Notice, error) {
	if err := validateNotice(n); err != nil {
		return Notice{}, err
	}
	now := s.now()
	var out Notice
	err := s.db.Update(func(tx *bolt.Tx) error {
		nb, kb := tx.Bucket(s.notices), tx.Bucket(s.keys)
		prefix := personPrefix(n.OrgID, n.UserID)
		dkey := append(append([]byte{}, prefix...), n.DedupeKey...)
		if id := kb.Get(dkey); id != nil {
			if raw := nb.Get(append(append([]byte{}, prefix...), id...)); raw != nil {
				var b boltNotice
				if err := json.Unmarshal(raw, &b); err != nil {
					return err
				}
				cur := b.notice()
				if n.CreateOnly {
					out = cur
					return nil
				}
				wasAction := cur.NeedsAction
				cur.Kind, cur.NeedsAction = n.Kind, n.NeedsAction
				cur.ClusterID, cur.Title, cur.Body, cur.Link, cur.Data = n.ClusterID, n.Title, n.Body, n.Link, n.Data
				cur.UpdatedAt = now
				if !wasAction && n.NeedsAction {
					cur.ReadAt = nil
				}
				out = cur
				return putNotice(nb, prefix, cur)
			}
		}
		if n.UpdateOnly {
			out = Notice{}
			return nil
		}
		n.ID = uuid.NewString()
		n.CreatedAt, n.UpdatedAt, n.ReadAt = now, now, nil
		n.CreateOnly = false
		if err := kb.Put(dkey, []byte(n.ID)); err != nil {
			return err
		}
		out = n
		return putNotice(nb, prefix, n)
	})
	return out, err
}

func putNotice(nb *bolt.Bucket, prefix []byte, n Notice) error {
	raw, err := json.Marshal(boltNotice{Notice: n, OrgID: n.OrgID, UserID: n.UserID, DedupeKey: n.DedupeKey})
	if err != nil {
		return err
	}
	return nb.Put(append(append([]byte{}, prefix...), n.ID...), raw)
}

// boltNotice keeps the fields Notice hides from JSON.
type boltNotice struct {
	Notice
	OrgID     string `json:"orgId"`
	UserID    string `json:"userId"`
	DedupeKey string `json:"dedupeKey"`
}

func (b boltNotice) notice() Notice {
	n := b.Notice
	n.OrgID, n.UserID, n.DedupeKey = b.OrgID, b.UserID, b.DedupeKey
	return n
}

// person reads every notice of one person.
func (s *BoltStore) person(tx *bolt.Tx, org, user string) ([]Notice, error) {
	prefix := personPrefix(org, user)
	c := tx.Bucket(s.notices).Cursor()
	var out []Notice
	for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
		var b boltNotice
		if err := json.Unmarshal(v, &b); err != nil {
			return nil, err
		}
		out = append(out, b.notice())
	}
	return out, nil
}

func (s *BoltStore) List(_ context.Context, org, user string, q ListQuery) ([]Notice, string, error) {
	cur, err := decodeCursor(q.Before)
	if err != nil {
		return nil, "", err
	}
	limit := clampLimit(q.Limit)
	var all []Notice
	if err := s.db.View(func(tx *bolt.Tx) error {
		var err error
		all, err = s.person(tx, org, user)
		return err
	}); err != nil {
		return nil, "", err
	}
	sort.Slice(all, func(i, j int) bool { return listLess(all[i], all[j]) })
	var page []Notice
	for _, n := range all {
		if !q.Clusters.Allows(n.ClusterID) || (q.UnreadOnly && n.ReadAt != nil) {
			continue
		}
		if cur != nil && !cur.before(n) {
			continue
		}
		if len(page) == limit {
			return page, encodeCursor(page[len(page)-1]), nil
		}
		page = append(page, n)
	}
	return page, "", nil
}

func (s *BoltStore) Counts(_ context.Context, org, user string, f ClusterFilter) (Counts, error) {
	var c Counts
	err := s.db.View(func(tx *bolt.Tx) error {
		all, err := s.person(tx, org, user)
		if err != nil {
			return err
		}
		for _, n := range all {
			if !f.Allows(n.ClusterID) {
				continue
			}
			if c.LatestAt == nil || n.UpdatedAt.After(*c.LatestAt) {
				t := n.UpdatedAt
				c.LatestAt = &t
			}
			if n.ReadAt != nil {
				continue
			}
			if n.NeedsAction {
				c.NeedsYou++
			} else {
				c.Info++
			}
		}
		return nil
	})
	return c, err
}

func (s *BoltStore) MarkRead(_ context.Context, org, user, id string, at time.Time) error {
	at = at.UTC().Truncate(time.Microsecond)
	return s.db.Update(func(tx *bolt.Tx) error {
		nb := tx.Bucket(s.notices)
		prefix := personPrefix(org, user)
		raw := nb.Get(append(append([]byte{}, prefix...), id...))
		if raw == nil {
			return ErrNotFound
		}
		var b boltNotice
		if err := json.Unmarshal(raw, &b); err != nil {
			return err
		}
		if b.ReadAt != nil {
			return nil
		}
		n := b.notice()
		n.ReadAt = &at
		return putNotice(nb, prefix, n)
	})
}

func (s *BoltStore) MarkAllRead(_ context.Context, org, user string, f ClusterFilter, at time.Time) (int, error) {
	at = at.UTC().Truncate(time.Microsecond)
	changed := 0
	err := s.db.Update(func(tx *bolt.Tx) error {
		all, err := s.person(tx, org, user)
		if err != nil {
			return err
		}
		nb := tx.Bucket(s.notices)
		prefix := personPrefix(org, user)
		for _, n := range all {
			if n.ReadAt != nil || !f.Allows(n.ClusterID) {
				continue
			}
			t := at
			n.ReadAt = &t
			if err := putNotice(nb, prefix, n); err != nil {
				return err
			}
			changed++
		}
		return nil
	})
	return changed, err
}

func (s *BoltStore) Prefs(_ context.Context, org, user string) (map[Category]bool, error) {
	out := map[Category]bool{}
	err := s.db.View(func(tx *bolt.Tx) error {
		prefix := personPrefix(org, user)
		c := tx.Bucket(s.prefs).Cursor()
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			out[Category(k[len(prefix):])] = string(v) == "1"
		}
		return nil
	})
	return out, err
}

func (s *BoltStore) SetPrefs(_ context.Context, org, user string, changes map[Category]bool) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		pb := tx.Bucket(s.prefs)
		prefix := personPrefix(org, user)
		for c, on := range changes {
			v := "0"
			if on {
				v = "1"
			}
			if err := pb.Put(append(append([]byte{}, prefix...), c...), []byte(v)); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *BoltStore) PruneOrg(org string, before time.Time) (int, error) {
	pruned := 0
	err := s.db.Update(func(tx *bolt.Tx) error {
		nb, kb := tx.Bucket(s.notices), tx.Bucket(s.keys)
		prefix := []byte(org + "\x00")
		var drop [][]byte
		var dropKeys [][]byte
		c := nb.Cursor()
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			var b boltNotice
			if err := json.Unmarshal(v, &b); err != nil {
				return err
			}
			if b.UpdatedAt.Before(before) {
				drop = append(drop, append([]byte{}, k...))
				dropKeys = append(dropKeys, append(personPrefix(b.OrgID, b.UserID), b.DedupeKey...))
			}
		}
		for _, k := range drop {
			if err := nb.Delete(k); err != nil {
				return err
			}
		}
		for _, k := range dropKeys {
			if err := kb.Delete(k); err != nil {
				return err
			}
		}
		pruned = len(drop)
		return nil
	})
	return pruned, err
}

func (s *BoltStore) DeleteUser(_ context.Context, org, user string) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		prefix := personPrefix(org, user)
		for _, name := range [][]byte{s.notices, s.keys, s.prefs} {
			b := tx.Bucket(name)
			var keys [][]byte
			c := b.Cursor()
			for k, _ := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, _ = c.Next() {
				keys = append(keys, append([]byte{}, k...))
			}
			for _, k := range keys {
				if err := b.Delete(k); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func (s *BoltStore) setNow(f func() time.Time) { s.now = f }

func (s *BoltStore) Keys(_ context.Context, org string, kind Kind) ([]string, error) {
	seen := map[string]bool{}
	var out []string
	err := s.db.View(func(tx *bolt.Tx) error {
		prefix := []byte(org + "\x00")
		c := tx.Bucket(s.notices).Cursor()
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			var b boltNotice
			if err := json.Unmarshal(v, &b); err != nil {
				return err
			}
			if b.Kind == kind && !seen[b.DedupeKey] {
				seen[b.DedupeKey] = true
				out = append(out, b.DedupeKey)
			}
		}
		return nil
	})
	sort.Strings(out)
	return out, err
}
