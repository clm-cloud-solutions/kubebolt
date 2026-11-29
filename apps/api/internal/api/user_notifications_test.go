package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/go-chi/chi/v5"
	bolt "go.etcd.io/bbolt"

	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

// withUserNotifyStore installs a fresh Bolt bell store for the test.
func withUserNotifyStore(t *testing.T) usernotify.Store {
	t.Helper()
	db, err := bolt.Open(filepath.Join(t.TempDir(), "bell.db"), 0o600, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	s, err := usernotify.NewBoltStore(db, []byte("n"), []byte("k"), []byte("p"))
	if err != nil {
		t.Fatal(err)
	}
	prev := userNotifyStore()
	SetUserNotifyStore(s)
	t.Cleanup(func() { SetUserNotifyStore(prev) })
	return s
}

// singleTenant runs the test with multi-tenancy off, whatever the build tags.
func singleTenant(t *testing.T) {
	prev := auth.MultiTenantEnabled
	auth.MultiTenantEnabled = false
	t.Cleanup(func() { auth.MultiTenantEnabled = prev })
}

// bellRequest is a request from a signed-in person of the default org.
func bellRequest(method, target, user string, role auth.Role, body any) *http.Request {
	var rd *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	} else {
		rd = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, target, rd)
	ctx := auth.WithClaims(req.Context(), &auth.Claims{UserID: user, Role: role})
	ctx = auth.WithTenantID(ctx, auth.DefaultTenantName)
	return req.WithContext(ctx)
}

func withURLParam(req *http.Request, key, val string) *http.Request {
	rc := chi.NewRouteContext()
	rc.URLParams.Add(key, val)
	return req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rc))
}

func seedNotice(t *testing.T, s usernotify.Store, user, key, cluster string, needs bool) usernotify.Notice {
	t.Helper()
	n, err := s.Upsert(context.Background(), usernotify.Notice{
		OrgID: auth.DefaultTenantName, UserID: user, Kind: usernotify.KindPlanCheckFailed, NeedsAction: needs,
		DedupeKey: key, ClusterID: cluster, Title: "Check failed: " + key, Link: "/plans/" + key,
		Data: map[string]any{usernotify.DataClusterName: "prod"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestBell_APIKeyIsRefused(t *testing.T) {
	singleTenant(t)
	withUserNotifyStore(t)
	h := &handlers{}
	for _, call := range []struct {
		name string
		fn   func(http.ResponseWriter, *http.Request)
	}{
		{"unread", h.handleNotificationsUnread},
		{"list", h.handleNotificationsList},
		{"read-all", h.handleNotificationsReadAll},
		{"prefs", h.handleGetNotificationPreferences},
	} {
		req := bellRequest(http.MethodGet, "/notifications", "svc:tok", auth.RoleAdmin, nil)
		req = req.WithContext(auth.WithAPIPrincipal(req.Context(), &auth.APIPrincipal{TokenID: "tok", Role: auth.RoleAdmin}))
		rec := httptest.NewRecorder()
		call.fn(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: status = %d, want 403", call.name, rec.Code)
		}
	}
}

func TestBell_NotFoundWithoutStore(t *testing.T) {
	singleTenant(t)
	prev := userNotifyStore()
	SetUserNotifyStore(nil)
	t.Cleanup(func() { SetUserNotifyStore(prev) })
	rec := httptest.NewRecorder()
	(&handlers{}).handleNotificationsUnread(rec, bellRequest(http.MethodGet, "/notifications/unread", "u1", auth.RoleViewer, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
}

func TestBell_CountsListAndRead(t *testing.T) {
	singleTenant(t)
	s := withUserNotifyStore(t)
	h := &handlers{}
	a := seedNotice(t, s, "u1", "a", "c1", true)
	seedNotice(t, s, "u1", "b", "", false)
	seedNotice(t, s, "u2", "c", "c1", true) // someone else's

	counts := func() usernotify.Counts {
		rec := httptest.NewRecorder()
		h.handleNotificationsUnread(rec, bellRequest(http.MethodGet, "/notifications/unread", "u1", auth.RoleViewer, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("unread status = %d (%s)", rec.Code, rec.Body.String())
		}
		var c usernotify.Counts
		_ = json.Unmarshal(rec.Body.Bytes(), &c)
		return c
	}
	if c := counts(); c.NeedsYou != 1 || c.Info != 1 || c.LatestAt == nil {
		t.Fatalf("counts = %+v", c)
	}

	rec := httptest.NewRecorder()
	h.handleNotificationsList(rec, bellRequest(http.MethodGet, "/notifications", "u1", auth.RoleViewer, nil))
	var list notificationList
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("list = %d %s", rec.Code, rec.Body.String())
	}
	if len(list.Items) != 2 || list.Items[0].ID != a.ID || !list.Items[0].NeedsAction || list.Items[0].Read {
		t.Fatalf("items = %+v", list.Items)
	}
	if c := list.Items[0].Cluster; c == nil || c.ID != "c1" || c.Name != "prod" {
		t.Fatalf("cluster = %+v", list.Items[0].Cluster)
	}
	if list.Items[1].Cluster != nil {
		t.Fatalf("an org notice carries a cluster: %+v", list.Items[1].Cluster)
	}

	// Opening a notice marks it read; someone else's id is a 404.
	rec = httptest.NewRecorder()
	h.handleNotificationRead(rec, withURLParam(bellRequest(http.MethodPost, "/notifications/x/read", "u2", auth.RoleViewer, nil), "id", a.ID))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("another person's notice: %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.handleNotificationRead(rec, withURLParam(bellRequest(http.MethodPost, "/notifications/x/read", "u1", auth.RoleViewer, nil), "id", a.ID))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("read = %d", rec.Code)
	}
	if c := counts(); c.NeedsYou != 0 || c.Info != 1 {
		t.Fatalf("after read = %+v", c)
	}

	rec = httptest.NewRecorder()
	h.handleNotificationsList(rec, bellRequest(http.MethodGet, "/notifications?state=unread", "u1", auth.RoleViewer, nil))
	list = notificationList{}
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list.Items) != 1 || list.Items[0].ID == a.ID {
		t.Fatalf("unread list = %+v", list.Items)
	}

	rec = httptest.NewRecorder()
	h.handleNotificationsReadAll(rec, bellRequest(http.MethodPost, "/notifications/read-all", "u1", auth.RoleViewer, nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("read-all = %d", rec.Code)
	}
	if c := counts(); c.NeedsYou != 0 || c.Info != 0 {
		t.Fatalf("after read-all = %+v", c)
	}
}

func TestBell_ListParameters(t *testing.T) {
	singleTenant(t)
	s := withUserNotifyStore(t)
	h := &handlers{}
	for _, k := range []string{"a", "b", "c"} {
		seedNotice(t, s, "u1", k, "", false)
	}
	for _, target := range []string{"/notifications?state=bogus", "/notifications?limit=0", "/notifications?limit=x", "/notifications?before=%25%25"} {
		rec := httptest.NewRecorder()
		h.handleNotificationsList(rec, bellRequest(http.MethodGet, target, "u1", auth.RoleViewer, nil))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400", target, rec.Code)
		}
	}
	rec := httptest.NewRecorder()
	h.handleNotificationsList(rec, bellRequest(http.MethodGet, "/notifications?limit=2", "u1", auth.RoleViewer, nil))
	var list notificationList
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list.Items) != 2 || list.NextCursor == "" {
		t.Fatalf("page 1 = %d items, cursor %q", len(list.Items), list.NextCursor)
	}
	rec = httptest.NewRecorder()
	h.handleNotificationsList(rec, bellRequest(http.MethodGet, "/notifications?limit=2&before="+list.NextCursor, "u1", auth.RoleViewer, nil))
	var page2 notificationList
	_ = json.Unmarshal(rec.Body.Bytes(), &page2)
	if len(page2.Items) != 1 || page2.NextCursor != "" {
		t.Fatalf("page 2 = %d items, cursor %q", len(page2.Items), page2.NextCursor)
	}
}

// One org and no cluster ownership in this edition: the read scope never
// narrows, so a cluster notice is listed and counted like an org notice.
func TestBell_ClusterScopeOnRead(t *testing.T) {
	singleTenant(t)
	s := withUserNotifyStore(t)
	h := &handlers{}
	seedNotice(t, s, "u1", "cluster", "c1", true)
	seedNotice(t, s, "u1", "org", "", false)

	rec := httptest.NewRecorder()
	h.handleNotificationsUnread(rec, bellRequest(http.MethodGet, "/notifications/unread", "u1", auth.RoleViewer, nil))
	var c usernotify.Counts
	_ = json.Unmarshal(rec.Body.Bytes(), &c)
	if c.NeedsYou != 1 || c.Info != 1 {
		t.Fatalf("counts = %+v, want both notices", c)
	}
	rec = httptest.NewRecorder()
	h.handleNotificationsList(rec, bellRequest(http.MethodGet, "/notifications", "u1", auth.RoleViewer, nil))
	var list notificationList
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list.Items) != 2 {
		t.Fatalf("items = %+v", list.Items)
	}
}

func TestBell_Preferences(t *testing.T) {
	singleTenant(t)
	withUserNotifyStore(t)
	h := &handlers{}
	get := func(role auth.Role) []usernotify.Preference {
		rec := httptest.NewRecorder()
		h.handleGetNotificationPreferences(rec, bellRequest(http.MethodGet, "/notifications/preferences", "u1", role, nil))
		var out notificationPreferences
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || rec.Code != http.StatusOK {
			t.Fatalf("prefs = %d %s", rec.Code, rec.Body.String())
		}
		return out.Kinds
	}
	put := func(body any) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.handlePutNotificationPreferences(rec, bellRequest(http.MethodPut, "/notifications/preferences", "u1", auth.RoleAdmin, body))
		return rec
	}

	admin := get(auth.RoleAdmin)
	if len(admin) != len(usernotify.Categories()) {
		t.Fatalf("admin sees %d rows, edition has %d", len(admin), len(usernotify.Categories()))
	}
	for _, p := range get(auth.RoleViewer) {
		if p.Category == usernotify.CategoryBilling || p.Category == usernotify.CategoryAgent {
			t.Fatalf("a viewer sees the admin-only row %q", p.Category)
		}
	}

	rec := put(map[string]any{"kinds": []map[string]any{{"kind": "plans", "inApp": false}}})
	if rec.Code != http.StatusOK {
		t.Fatalf("put = %d %s", rec.Code, rec.Body.String())
	}
	for _, p := range get(auth.RoleAdmin) {
		if p.Category == usernotify.CategoryPlans && p.InApp {
			t.Fatal("plans still on")
		}
	}
	if rec := put(map[string]any{"kinds": []map[string]any{{"kind": "nope", "inApp": false}}}); rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown kind = %d", rec.Code)
	}
	if rec := put(map[string]any{"kinds": []map[string]any{{"kind": "plans"}}}); rec.Code != http.StatusBadRequest {
		t.Fatalf("missing inApp = %d", rec.Code)
	}
	if editionHasApprovals() {
		if rec := put(map[string]any{"kinds": []map[string]any{{"kind": "approvals", "inApp": false}}}); rec.Code != http.StatusBadRequest {
			t.Fatalf("turning approvals off = %d, want 400", rec.Code)
		}
	}
}

func editionHasApprovals() bool {
	for _, c := range usernotify.Categories() {
		if c.Category == usernotify.CategoryApprovals {
			return true
		}
	}
	return false
}
