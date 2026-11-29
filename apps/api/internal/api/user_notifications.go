package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

// The personal notifications bell: the caller's own notices. Every route is
// outside requireConnector (a dead cluster must not switch the bell off) and
// belongs to a person: an API key gets 403, since a key is nobody's.
//
//	GET  /notifications/unread       the counter the web polls every 30 s
//	GET  /notifications              the panel's list
//	POST /notifications/{id}/read    opening a notice
//	POST /notifications/read-all     «Mark all as read»
//	GET  /notifications/preferences  what reaches the person's bell
//	PUT  /notifications/preferences  turn categories on or off
//
// Reads apply the same cluster scope as the rest of the API
// (allowedClusterIDs): a person who left a team stops seeing that team's
// clusters' notices, without anything being deleted.

type userNotifyBox struct{ s usernotify.Store }

var userNotifyPtr atomic.Pointer[userNotifyBox]

// SetUserNotifyStore installs the bell's store (main.go). nil — no
// persistence — makes every bell route answer 404, which the web reads as
// "no bell here".
func SetUserNotifyStore(s usernotify.Store) { userNotifyPtr.Store(&userNotifyBox{s}) }

func userNotifyStore() usernotify.Store {
	if b := userNotifyPtr.Load(); b != nil {
		return b.s
	}
	return nil
}

type userNotifierBox struct{ n *usernotify.Notifier }

var userNotifierPtr atomic.Pointer[userNotifierBox]

// SetUserNotifier installs the bell's single entry point (main.go), which the
// producers in this package call: Autopilot's approvals (internal endpoint)
// and the Kobi Plans sweep. nil leaves them silent.
func SetUserNotifier(n *usernotify.Notifier) { userNotifierPtr.Store(&userNotifierBox{n}) }

// userNotifier is the installed Notifier; a nil one does nothing, so a
// producer never has to check.
func userNotifier() *usernotify.Notifier {
	if b := userNotifierPtr.Load(); b != nil {
		return b.n
	}
	return nil
}

// notifyCaller resolves the store, the org and the person behind a bell
// request, or answers the request itself and returns ok=false.
func notifyCaller(w http.ResponseWriter, r *http.Request) (s usernotify.Store, org, user string, ok bool) {
	if auth.ContextAPIPrincipal(r) != nil {
		respondError(w, http.StatusForbidden, "Notifications belong to a person; an API key has none")
		return nil, "", "", false
	}
	s = userNotifyStore()
	user = auth.ContextUserID(r)
	if s == nil || user == "" {
		respondError(w, http.StatusNotFound, "Notifications are not available")
		return nil, "", "", false
	}
	return s, auth.ContextTenantID(r), user, true
}

// notifyClusterFilter is the caller's read scope as a store filter.
func (h *handlers) notifyClusterFilter(r *http.Request) usernotify.ClusterFilter {
	ids, narrowed := h.allowedClusterIDs(r)
	if !narrowed {
		return usernotify.ClusterFilter{All: true}
	}
	if ids == nil {
		ids = []string{}
	}
	return usernotify.ClusterFilter{IDs: ids}
}

func (h *handlers) handleNotificationsUnread(w http.ResponseWriter, r *http.Request) {
	s, org, user, ok := notifyCaller(w, r)
	if !ok {
		return
	}
	c, err := s.Counts(r.Context(), org, user, h.notifyClusterFilter(r))
	if err != nil {
		slog.Warn("notifications: counts failed", slog.String("error", err.Error()))
		respondError(w, http.StatusInternalServerError, "Failed to read notifications")
		return
	}
	respondJSON(w, http.StatusOK, c)
}

// notificationCluster names the cluster a notice is about.
type notificationCluster struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type notificationItem struct {
	ID          string               `json:"id"`
	Kind        usernotify.Kind      `json:"kind"`
	NeedsAction bool                 `json:"needsAction"`
	Title       string               `json:"title"`
	Body        string               `json:"body,omitempty"`
	Link        string               `json:"link,omitempty"`
	Cluster     *notificationCluster `json:"cluster,omitempty"`
	Data        map[string]any       `json:"data,omitempty"`
	CreatedAt   time.Time            `json:"createdAt"`
	UpdatedAt   time.Time            `json:"updatedAt"`
	Read        bool                 `json:"read"`
	ReadAt      *time.Time           `json:"readAt,omitempty"`
}

type notificationList struct {
	Items      []notificationItem `json:"items"`
	NextCursor string             `json:"nextCursor,omitempty"`
}

func toNotificationItem(n usernotify.Notice) notificationItem {
	it := notificationItem{
		ID: n.ID, Kind: n.Kind, NeedsAction: n.NeedsAction, Title: n.Title, Body: n.Body,
		Link: n.Link, Data: n.Data, CreatedAt: n.CreatedAt, UpdatedAt: n.UpdatedAt,
		Read: n.ReadAt != nil, ReadAt: n.ReadAt,
	}
	if n.ClusterID != "" {
		name, _ := n.Data[usernotify.DataClusterName].(string)
		if name == "" {
			name = n.ClusterID
		}
		it.Cluster = &notificationCluster{ID: n.ClusterID, Name: name}
	}
	return it
}

func (h *handlers) handleNotificationsList(w http.ResponseWriter, r *http.Request) {
	s, org, user, ok := notifyCaller(w, r)
	if !ok {
		return
	}
	q := usernotify.ListQuery{Before: r.URL.Query().Get("before"), Clusters: h.notifyClusterFilter(r)}
	switch r.URL.Query().Get("state") {
	case "", "all":
	case "unread":
		q.UnreadOnly = true
	default:
		respondError(w, http.StatusBadRequest, "state must be all or unread")
		return
	}
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			respondError(w, http.StatusBadRequest, "limit must be a positive number")
			return
		}
		q.Limit = n
	}
	page, next, err := s.List(r.Context(), org, user, q)
	if errors.Is(err, usernotify.ErrBadCursor) {
		respondError(w, http.StatusBadRequest, "Invalid cursor")
		return
	}
	if err != nil {
		slog.Warn("notifications: list failed", slog.String("error", err.Error()))
		respondError(w, http.StatusInternalServerError, "Failed to read notifications")
		return
	}
	out := notificationList{Items: make([]notificationItem, 0, len(page)), NextCursor: next}
	for _, n := range page {
		out.Items = append(out.Items, toNotificationItem(n))
	}
	respondJSON(w, http.StatusOK, out)
}

func (h *handlers) handleNotificationRead(w http.ResponseWriter, r *http.Request) {
	s, org, user, ok := notifyCaller(w, r)
	if !ok {
		return
	}
	err := s.MarkRead(r.Context(), org, user, chi.URLParam(r, "id"), time.Now())
	if errors.Is(err, usernotify.ErrNotFound) {
		respondError(w, http.StatusNotFound, "Notification not found")
		return
	}
	if err != nil {
		slog.Warn("notifications: mark read failed", slog.String("error", err.Error()))
		respondError(w, http.StatusInternalServerError, "Failed to update notification")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handlers) handleNotificationsReadAll(w http.ResponseWriter, r *http.Request) {
	s, org, user, ok := notifyCaller(w, r)
	if !ok {
		return
	}
	if _, err := s.MarkAllRead(r.Context(), org, user, h.notifyClusterFilter(r), time.Now()); err != nil {
		slog.Warn("notifications: mark all read failed", slog.String("error", err.Error()))
		respondError(w, http.StatusInternalServerError, "Failed to update notifications")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type notificationPreferences struct {
	Kinds []usernotify.Preference `json:"kinds"`
}

func respondNotificationPreferences(w http.ResponseWriter, r *http.Request, s usernotify.Store, org, user string) {
	prefs, err := usernotify.Preferences(r.Context(), s, org, user, auth.ContextRole(r) == auth.RoleAdmin)
	if err != nil {
		slog.Warn("notifications: preferences read failed", slog.String("error", err.Error()))
		respondError(w, http.StatusInternalServerError, "Failed to read preferences")
		return
	}
	if prefs == nil {
		prefs = []usernotify.Preference{}
	}
	respondJSON(w, http.StatusOK, notificationPreferences{Kinds: prefs})
}

func (h *handlers) handleGetNotificationPreferences(w http.ResponseWriter, r *http.Request) {
	s, org, user, ok := notifyCaller(w, r)
	if !ok {
		return
	}
	respondNotificationPreferences(w, r, s, org, user)
}

func (h *handlers) handlePutNotificationPreferences(w http.ResponseWriter, r *http.Request) {
	s, org, user, ok := notifyCaller(w, r)
	if !ok {
		return
	}
	var req struct {
		Kinds []struct {
			Kind  usernotify.Category `json:"kind"`
			InApp *bool               `json:"inApp"`
		} `json:"kinds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		respondError(w, http.StatusBadRequest, "Invalid request body")
		return
	}
	changes := make(map[usernotify.Category]bool, len(req.Kinds))
	for _, k := range req.Kinds {
		if k.InApp == nil {
			respondError(w, http.StatusBadRequest, "Each kind needs inApp")
			return
		}
		changes[k.Kind] = *k.InApp
	}
	err := usernotify.SetPreferences(r.Context(), s, org, user, changes)
	switch {
	case errors.Is(err, usernotify.ErrLocked):
		respondError(w, http.StatusBadRequest, "Approvals always reach your bell and cannot be turned off")
		return
	case errors.Is(err, usernotify.ErrUnknownCategory):
		respondError(w, http.StatusBadRequest, "Unknown notification kind")
		return
	case err != nil:
		slog.Warn("notifications: preferences write failed", slog.String("error", err.Error()))
		respondError(w, http.StatusInternalServerError, "Failed to save preferences")
		return
	}
	respondNotificationPreferences(w, r, s, org, user)
}
