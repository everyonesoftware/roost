package main

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestAccountPageIsServedLocally(t *testing.T) {
	h, closeDB, e := openAPI(filepath.Join(t.TempDir(), "roost.sqlite"))
	if e != nil {
		t.Fatal(e)
	}
	defer closeDB()
	w := request(t, h, "GET", "/", "", nil, 200)
	if !strings.Contains(w.Body.String(), "Roost accounts") || !strings.Contains(w.Header().Get("Content-Security-Policy"), "script-src 'self'") {
		t.Fatal("expected a local account page with a restrictive CSP")
	}
	request(t, h, "GET", "/accounts.js", "", nil, 200)
}
