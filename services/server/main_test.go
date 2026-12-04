package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestLoopbackBoundary(t *testing.T) {
	h := localOnly(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	for _, tc := range []struct {
		host, remote string
		status       int
	}{
		{"127.0.0.1:8080", "127.0.0.1:92", 204},
		{"localhost:8080", "127.0.0.1:92", 204},
		{"other.example:8080", "127.0.0.1:92", 403},
		{"localhost:8080", "192.0.2.1:92", 403},
	} {
		r := httptest.NewRequest("GET", "http://"+tc.host+"/healthz", nil)
		r.RemoteAddr = tc.remote
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Errorf("host %v remote %v: got %d want %d", tc.host, tc.remote, w.Code, tc.status)
		}
	}
}
