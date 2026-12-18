package server

import (
	"database/sql"
	"encoding/hex"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const ownerCredentials = `{"username":" Preview.Owner ","password":"disposable preview owner password"}`
const memberCredentials = `{"username":"preview.member","password":"disposable preview member password"}`

// Public fixture value for listeners backed by disposable databases.
const testSetupToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func withSetupCode(credentials, code string) string {
	return strings.TrimSuffix(credentials, "}") + `,"setup_code":` + strconv.Quote(code) + `}`
}

func signInTest(t *testing.T, url, path, credentials string, status int) (string, []byte) {
	t.Helper()
	raw, h := call(t, url, "POST", path, credentials, "", map[string]string{"X-Roost-Browser": "1"}, status)
	token := h.Get("X-Roost-Session")
	if token == "" || h.Get("Set-Cookie") != "" || h.Get("Location") != "" {
		t.Fatal("loopback sign-in must issue a bearer only")
	}
	return token, raw
}

func setupOwnerTest(t *testing.T, url string) (string, []byte) {
	t.Helper()
	return signInTest(t, url, "/api/v1/auth/setup", withSetupCode(ownerCredentials, testSetupToken), 201)
}

func TestLocalOwnerSetupRequiresExactCode(t *testing.T) {
	for _, tc := range []struct{ name, body string }{
		{"omitted", ownerCredentials},
		{"wrong", withSetupCode(ownerCredentials, testSetupToken[:63]+"0")},
		{"uppercase", withSetupCode(ownerCredentials, strings.ToUpper(testSetupToken))},
		{"padded", withSetupCode(ownerCredentials, " "+testSetupToken)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			url, _ := startTest(t, testPath(t))
			raw, h := call(t, url, "POST", "/api/v1/auth/setup", tc.body, "", nil, 403)
			checkJSON(t, raw, `{"error":"A valid owner setup code is required"}`)
			if h.Get("X-Roost-Session") != "" || h.Get("Set-Cookie") != "" {
				t.Fatal("denied setup issued a session")
			}
			raw, _ = call(t, url, "GET", "/api/v1/auth/setup", "", "", nil, 200)
			checkJSON(t, raw, `{"needs_setup":true,"setup_code_required":true}`)
		})
	}
}

func TestLocalAccountsThroughListener(t *testing.T) {
	// Include a space and URI fragment character to exercise SQLite path escaping.
	path := filepath.Join(t.TempDir(), "preview # data", "preview.sqlite")
	url, stop := startTest(t, path)
	raw, _ := call(t, url, "GET", "/api/v1/auth/setup", "", "", nil, 200)
	checkJSON(t, raw, `{"needs_setup":true,"setup_code_required":true}`)
	call(t, url, "POST", "/api/v1/auth/setup", withSetupCode(`{"username":"preview.owner","password":"too short"}`, testSetupToken), "", nil, 422)
	call(t, url, "POST", "/api/v1/auth/setup", `null`, "", nil, 400)
	call(t, url, "POST", "/api/v1/auth/setup", `{"Username":"preview.owner","password":"disposable preview owner password"}`, "", nil, 400)
	call(t, url, "GET", "/api/v1/devices", "", "", nil, 401)
	owner, raw := setupOwnerTest(t, url)
	checkJSON(t, raw, `{"id":1,"username":"preview.owner","role":"owner"}`)
	_, replayHeaders := call(t, url, "POST", "/api/v1/auth/setup", withSetupCode(ownerCredentials, testSetupToken), "", nil, 409)
	if replayHeaders.Get("X-Roost-Session") != "" {
		t.Fatal("replayed setup code issued a session")
	}
	// A different username must be rejected by the owner gate, not a name conflict.
	replay := withSetupCode(`{"username":"preview.replay","password":"disposable replay password"}`, testSetupToken)
	call(t, url, "POST", "/api/v1/auth/setup", replay, "", nil, 409)
	call(t, url, "GET", "/api/v1/auth/session", "", "", map[string]string{"Cookie": "__Host-roost-session=" + owner, "X-Roost-Browser": "1", "X-Forwarded-Proto": "https"}, 401)
	raw, _ = call(t, url, "GET", "/api/v1/auth/session", "", owner, nil, 200)
	checkJSON(t, raw, `{"id":1,"username":"preview.owner","role":"owner"}`)
	raw, h := call(t, url, "POST", "/api/v1/accounts", memberCredentials, owner, nil, 201)
	checkJSON(t, raw, `{"id":2,"username":"preview.member","role":"member"}`)
	if h.Get("X-Roost-Session") != "" {
		t.Fatal("member creation leaked a session")
	}
	call(t, url, "POST", "/api/v1/accounts", memberCredentials, owner, nil, 409)
	member, raw := signInTest(t, url, "/api/v1/auth/sign-in", memberCredentials, 200)
	checkJSON(t, raw, `{"id":2,"username":"preview.member","role":"member"}`)
	call(t, url, "GET", "/api/v1/accounts", "", member, nil, 403)
	call(t, url, "POST", "/api/v1/accounts", ownerCredentials, member, nil, 403)
	raw, _ = call(t, url, "GET", "/api/v1/accounts", "", owner, nil, 200)
	checkJSON(t, raw, `[{"id":1,"username":"preview.owner","role":"owner"},{"id":2,"username":"preview.member","role":"member"}]`)
	call(t, url, "POST", "/api/v1/auth/sign-out", "", owner, nil, 204)
	call(t, url, "GET", "/api/v1/auth/session", "", owner, nil, 401)
	call(t, url, "GET", "/api/v1/auth/session", "", member, nil, 200)
	stop()
	url, _ = startTest(t, path)
	raw, _ = call(t, url, "GET", "/api/v1/auth/setup", "", "", nil, 200)
	checkJSON(t, raw, `{"needs_setup":false}`)
	call(t, url, "POST", "/api/v1/auth/setup", replay, "", nil, 409)
	call(t, url, "GET", "/api/v1/auth/session", "", owner, nil, 401)
	call(t, url, "GET", "/api/v1/auth/session", "", member, nil, 200)
	signInTest(t, url, "/api/v1/auth/sign-in", ownerCredentials, 200)
}

func TestPasswordSettingsAndThrottling(t *testing.T) {
	// Independent Node crypto Argon2id vector for the exact parameters currently
	// used by local-auth.ts. Seed the derived bytes and sign in through HTTP.
	const saltHex = "000102030405060708090a0b0c0d0e0f"
	const hashHex = "6047808438cbf35408e3eed4a8af1a0f9eeb57bd2d35f07426f3c0c5a5cbcd6a"
	salt, _ := hex.DecodeString(saltHex)
	hash, err := hex.DecodeString(hashHex)
	if err != nil {
		t.Fatal(err)
	}
	path := testPath(t)
	_, stop := startTest(t, path)
	stop()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`INSERT INTO users (username,role,password_salt,password_hash,created_at) VALUES ('vector.owner','owner',?,?,0)`, salt, hash)
	if e := db.Close(); e != nil {
		t.Fatal(e)
	}
	if err != nil {
		t.Fatal(err)
	}
	url, _ := startTest(t, path)
	signInTest(t, url, "/api/v1/auth/sign-in", `{"username":"vector.owner","password":"independent preview vector password"}`, 200)
	for i := range 5 {
		body := `{"username":"vector.owner","password":"wrong"}`
		call(t, url, "POST", "/api/v1/auth/sign-in", body, "", map[string]string{"X-Forwarded-For": strings.Repeat("1", i+1)}, 401)
	}
	_, h := call(t, url, "POST", "/api/v1/auth/sign-in", `{"username":"vector.owner","password":"independent preview vector password"}`, "", nil, 429)
	if h.Get("Retry-After") == "" {
		t.Fatal("throttle must communicate retry delay")
	}
}
