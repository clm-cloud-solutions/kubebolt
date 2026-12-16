package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubebolt/kubebolt/apps/api/internal/config"
)

// The chat and compact took the whole conversation from the client with no
// limit on its size; both now stop at copilotMaxBodyBytes with a 413.
func TestCopilotBodies_HaveALimit(t *testing.T) {
	h := &handlers{copilotConfig: config.CopilotConfig{Enabled: true}}
	huge := `{"resetAll":true,"messages":[{"role":"user","content":"` + strings.Repeat("a", copilotMaxBodyBytes) + `"}]}`

	for name, handle := range map[string]func(http.ResponseWriter, *http.Request){
		"chat":    h.HandleCopilotChat,
		"compact": h.HandleCopilotCompact,
	} {
		rec := httptest.NewRecorder()
		handle(rec, httptest.NewRequest(http.MethodPost, "/api/v1/copilot/"+name, strings.NewReader(huge)))
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("%s: status %d for a body past the limit, want 413", name, rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "too large") {
			t.Fatalf("%s: body %q, want the reason", name, rec.Body.String())
		}
	}
}
