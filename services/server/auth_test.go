package main

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testPassword = "local synthetic phrase 748#"

func request(t *testing.T, h http.Handler, method, path, body string, token *string, want int) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if token != nil {
		r.Header.Set("Authorization", "Bearer "+*token)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s: got %d want %d: %s", method, path, w.Code, want, w.Body)
	}
	return w
}
func credentials(user, password string) string {
	return `{"username":"` + user + `","password":"` + password + `"}`
}
func responseToken(t *testing.T, w *httptest.ResponseRecorder) *string {
	t.Helper()
	token := w.Header().Get("X-Roost-Session")
	if len(w.Result().Cookies()) != 0 || len(token) != 43 {
		t.Fatal("expected an explicit session credential and no browser cookies")
	}
	return &token
}
func setupOwner(t *testing.T, h http.Handler) *string {
	t.Helper()
	return responseToken(t, request(t, h, "POST", "/api/v1/auth/setup", credentials("Owner", testPassword), nil, 201))
}
func TestLocalAccountsAndAuthorization(t *testing.T) {
	path := filepath.Join(t.TempDir(), "roost.sqlite")
	h, closeDB, e := openAPI(path)
	if e != nil {
		t.Fatal(e)
	}
	defer func() { closeDB() }()
	request(t, h, "GET", "/healthz", "", nil, 200)
	for _, p := range []string{"/api/v1/devices", "/api/v1/dashboard", "/api/v1/scenes", "/api/v1/integrations", "/api/v1/auth/session"} {
		request(t, h, "GET", p, "", nil, 401)
	}
	request(t, h, "POST", "/api/v1/scenes/night/run", "", nil, 401)
	status := request(t, h, "GET", "/api/v1/auth/setup", "", nil, 200)
	if !strings.Contains(status.Body.String(), `"needs_setup":true`) {
		t.Fatal("fresh database should need setup")
	}
	request(t, h, "POST", "/api/v1/auth/setup", credentials("Owner", "short"), nil, 422)
	owner := setupOwner(t, h)
	request(t, h, "POST", "/api/v1/auth/setup", credentials("Another", testPassword), nil, 409)
	request(t, h, "POST", "/api/v1/accounts", credentials("Guest", testPassword), nil, 401)
	result := request(t, h, "POST", "/api/v1/accounts", credentials("Guest", testPassword), owner, 201)
	if strings.Contains(result.Body.String(), testPassword) || !strings.Contains(result.Body.String(), `"role":"member"`) {
		t.Fatal("account response should contain only public profile fields")
	}
	request(t, h, "POST", "/api/v1/accounts", credentials("GUEST", testPassword), owner, 409)
	request(t, h, "POST", "/api/v1/auth/sign-in", credentials("guest", "wrong"), nil, 401)
	member := responseToken(t, request(t, h, "POST", "/api/v1/auth/sign-in", credentials("GuEsT", testPassword), nil, 200))
	request(t, h, "POST", "/api/v1/accounts", credentials("Nope", testPassword), member, 403)
	request(t, h, "GET", "/api/v1/accounts", "", member, 403)
	request(t, h, "GET", "/api/v1/accounts", "", owner, 200)
	request(t, h, "GET", "/api/v1/devices", "", member, 200)
	if e = closeDB(); e != nil {
		t.Fatal(e)
	}
	h, closeDB, e = openAPI(path)
	if e != nil {
		t.Fatal(e)
	}
	request(t, h, "GET", "/api/v1/auth/session", "", member, 200)
	request(t, h, "POST", "/api/v1/auth/sign-out", "{}", member, 204)
	request(t, h, "GET", "/api/v1/auth/session", "", member, 401)
	request(t, h, "GET", "/api/v1/auth/session", "", owner, 200)
}
func TestSessionExpiryAndSecretStorage(t *testing.T) {
	path := filepath.Join(t.TempDir(), "roost.sqlite")
	h, closeDB, e := openAPI(path)
	if e != nil {
		t.Fatal(e)
	}
	defer closeDB()
	cookie := setupOwner(t, h)
	db, e := sql.Open("sqlite", path)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	var hash, salt, token []byte
	if e := db.QueryRow(`SELECT password_hash, password_salt FROM users WHERE username='owner'`).Scan(&hash, &salt); e != nil {
		t.Fatal(e)
	}
	if len(hash) != 32 || len(salt) != 16 || string(hash) == testPassword {
		t.Fatal("invalid password storage")
	}
	if e := db.QueryRow(`SELECT token_digest FROM sessions`).Scan(&token); e != nil {
		t.Fatal(e)
	}
	if len(token) != 32 || string(token) == *cookie {
		t.Fatal("invalid session storage")
	}
	if _, e = db.Exec(`UPDATE sessions SET expires_at=?`, time.Now().Add(-time.Second).Unix()); e != nil {
		t.Fatal(e)
	}
	request(t, h, "GET", "/api/v1/auth/session", "", cookie, 401)
	request(t, h, "POST", "/api/v1/auth/sign-in", credentials("owner", testPassword), nil, 200)
}
func TestAuthRejectsForeignOriginAndThrottles(t *testing.T) {
	h, closeDB, e := openAPI(filepath.Join(t.TempDir(), "roost.sqlite"))
	if e != nil {
		t.Fatal(e)
	}
	defer closeDB()
	for _, header := range []struct{ k, v string }{{"Origin", "https://untrusted.invalid"}, {"Sec-Fetch-Site", "cross-site"}, {"Sec-Fetch-Site", "same-site"}} {
		r := httptest.NewRequest("POST", "/api/v1/auth/setup", strings.NewReader(credentials("owner", testPassword)))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set(header.k, header.v)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("%s got %d want 403", header.k, w.Code)
		}
	}
	request(t, h, "POST", "/api/v1/auth/setup", `{"username":"owner","password":"synthetic long password","role":"owner"}`, nil, 400)
	setupOwner(t, h)
	for i := 0; i < 5; i++ {
		request(t, h, "POST", "/api/v1/auth/sign-in", credentials("missing", testPassword), nil, 401)
	}
	request(t, h, "POST", "/api/v1/auth/sign-in", credentials("owner", testPassword), nil, 429)
}
