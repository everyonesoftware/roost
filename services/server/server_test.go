package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestSceneChangesBothDevicesAndSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "house.sqlite")
	handler, closeDB, err := openAPI(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeDB() })
	owner := setupOwner(t, handler)
	req := func(method, route, body string, want int, fragments ...string) {
		t.Helper()
		r := httptest.NewRequest(method, route, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+*owner)
		if body != "" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: got %d want %d: %s", method, route, w.Code, want, w.Body)
		}
		for _, f := range fragments {
			if !strings.Contains(w.Body.String(), f) {
				t.Fatalf("%s: missing %q in %s", route, f, w.Body)
			}
		}
	}
	req("GET", "/healthz", "", 200, `"status":"ok"`)
	req("GET", "/api/v1/devices", "", 200, `[]`)
	req("POST", "/api/v1/devices", `{"id":"down","name":"Downstairs","provider":"daikin","kind":"thermostat"}`, 201, `"simulated":true`)
	req("POST", "/api/v1/devices", `{"id":"up","name":"Upstairs","provider":"mysa","kind":"thermostat"}`, 201, `"id":"up"`)
	req("PUT", "/api/v1/dashboard", `{"sections":[{"id":"temp","name":"Temperature","device_ids":["down","up"]}]}`, 200, `["down","up"]`)
	req("PUT", "/api/v1/dashboard", `{"sections":[{"id":"temp","name":"Temperature","device_ids":["unknown"]}]}`, 422)
	req("PUT", "/api/v1/scenes/night", `{"name":"Night Cooling","actions":[{"device_id":"down","mode":"cool","setpoint_f":73},{"device_id":"up","mode":"cool","setpoint_f":70}]}`, 200, `"id":"night"`)
	req("PUT", "/api/v1/scenes/invalid", `{"name":"Invalid","actions":[{"device_id":"down","setpoint_f":60},{"device_id":"up","on":true}]}`, 422)
	req("POST", "/api/v1/scenes/night/run", "", 200, `"setpoint_f":73`, `"setpoint_f":70`)
	if err := closeDB(); err != nil {
		t.Fatal(err)
	}
	handler, closeDB, err = openAPI(path)
	if err != nil {
		t.Fatal(err)
	}
	req("GET", "/api/v1/devices", "", 200, `"mode":"cool"`, `"setpoint_f":73`, `"setpoint_f":70`)
	req("GET", "/api/v1/dashboard", "", 200, `["down","up"]`)
	req("GET", "/api/v1/scenes", "", 200, `"name":"Night Cooling"`)
}

func TestRequestBoundaries(t *testing.T) {
	h, closeDB, err := openAPI(filepath.Join(t.TempDir(), "test.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer closeDB()
	owner := setupOwner(t, h)
	for _, tc := range []struct {
		origin, contentType, body string
		want                      int
	}{
		{"https://untrusted.invalid", "application/json", "{}", 403},
		{"", "text/plain", "{}", 415},
		{"", "application/json", "{} {}", 400},
		{"", "application/json", `{"unexpected":1}`, 400},
		{"", "application/json", `{"padding":"` + strings.Repeat("x", 66000) + `"}`, 413},
	} {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/devices", strings.NewReader(tc.body))
		r.Header.Set("Authorization", "Bearer "+*owner)
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("Content-Type", tc.contentType)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("got %d want %d: %s", w.Code, tc.want, w.Body)
		}
	}
}
