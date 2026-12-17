package api

import (
	"encoding/json"
	"errors"
	"net/http"
)

// copilotMaxBodyBytes bounds what the chat and compact read from a request.
// Both take the whole conversation from the client, and nothing else limited
// it: a body of any size was decoded into memory. 16 MiB is about four times
// the text a 1M-token context window holds, so no real conversation reaches
// it.
const copilotMaxBodyBytes = 16 << 20

// decodeCopilotBody decodes a chat or compact request under
// copilotMaxBodyBytes. It answers the error itself (413 past the limit, 400
// otherwise) and reports whether the caller may go on.
func decodeCopilotBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	err := json.NewDecoder(http.MaxBytesReader(w, r.Body, copilotMaxBodyBytes)).Decode(dst)
	if err == nil {
		return true
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		respondError(w, http.StatusRequestEntityTooLarge, "the conversation is too large to send to Kobi; start a new conversation")
		return false
	}
	respondError(w, http.StatusBadRequest, "invalid request body")
	return false
}
