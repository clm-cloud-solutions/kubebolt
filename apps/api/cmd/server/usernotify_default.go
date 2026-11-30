//go:build !ee

package main

import (
	bolt "go.etcd.io/bbolt"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

// newUserNotifyStore keeps the personal notifications bell in BoltDB.
func newUserNotifyStore(db *bolt.DB) (usernotify.Store, error) {
	notices, keys, prefs := auth.UserNotificationBuckets()
	return usernotify.NewBoltStore(db, notices, keys, prefs)
}
