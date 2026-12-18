package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

var webFixture = fstest.MapFS{
	"accounts.html": &fstest.MapFile{Data: []byte("<!doctype html><title>Roost preview fixture</title>")},
	"accounts.js":   &fstest.MapFile{Data: []byte("// fixture")},
	"accounts.css":  &fstest.MapFile{Data: []byte("/* fixture */")},
	"private.txt":   &fstest.MapFile{Data: []byte("not public")},
}

var localClient = &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: &http.Transport{Proxy: nil}}

func testPath(t *testing.T) string { return filepath.Join(t.TempDir(), "preview", "roost.sqlite") }
func startTest(t *testing.T, path string) (string, func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	url, done, err := Start(ctx, 0, path, webFixture, testSetupToken)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	stop := func() {
		t.Helper()
		cancel()
		select {
		case e := <-done:
			if e != nil {
				t.Error(e)
			}
		case <-time.After(7 * time.Second):
			t.Error("listener did not shut down")
		}
	}
	t.Cleanup(stop)
	return url, stop
}
func call(t *testing.T, url, method, path, body, token string, headers map[string]string, want int) ([]byte, http.Header) {
	t.Helper()
	req, err := http.NewRequest(method, url+path, bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range headers {
		if k == "Host" {
			req.Host = v
		} else {
			req.Header.Set(k, v)
		}
	}
	res, err := localClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	got, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != want {
		t.Fatalf("%s %s: got HTTP %d, want %d: %s", method, path, res.StatusCode, want, got)
	}
	return got, res.Header
}
func checkJSON(t *testing.T, raw []byte, want string) {
	t.Helper()
	var got, expected bytes.Buffer
	if json.Compact(&got, raw) != nil || json.Compact(&expected, []byte(want)) != nil || got.String() != expected.String() {
		t.Fatalf("got %s, want %s", raw, want)
	}
}
func TestStartRejectsInvalidSetupToken(t *testing.T) {
	for _, tc := range []struct{ name, token string }{
		{"missing", ""},
		{"short", testSetupToken[:63]},
		{"uppercase", strings.ToUpper(testSetupToken)},
		{"nonhex", testSetupToken[:63] + "g"},
		{"trailing newline", testSetupToken + "\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			path := testPath(t)
			url, done, err := Start(ctx, 0, path, webFixture, tc.token)
			if err == nil {
				cancel()
				<-done
				t.Fatal("invalid token started listener")
			}
			if url != "" || done != nil || !strings.Contains(err.Error(), "setup token") {
				t.Fatal("invalid token did not return a setup-token configuration error")
			}
			if tc.token != "" && strings.Contains(err.Error(), tc.token) {
				t.Fatal("startup error exposed setup token")
			}
			if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
				t.Fatalf("invalid token touched storage: %v", err)
			}
		})
	}
}

func TestLoopbackListener(t *testing.T) {
	url, stop := startTest(t, testPath(t))
	addr, ok := strings.CutPrefix(url, "http://127.0.0.1:")
	if !ok || addr == "0" {
		t.Fatalf("not an allocated IPv4 loopback URL: %q", url)
	}
	raw, h := call(t, url, "GET", "/", "", "", nil, 200)
	if !bytes.Equal(raw, webFixture["accounts.html"].Data) || h.Get("Content-Security-Policy") == "" || h.Get("Cache-Control") != "no-store" {
		t.Fatal("invalid preview page response")
	}
	call(t, url, "HEAD", "/accounts.js", "", "", nil, 200)
	call(t, url, "GET", "/private.txt", "", "", nil, 404)
	raw, _ = call(t, url, "GET", "/healthz", "", "", map[string]string{"Host": "localhost:" + addr}, 200)
	checkJSON(t, raw, `{"status":"ok"}`)
	call(t, url, "GET", "/healthz", "", "", map[string]string{"Host": "127.0.0.1:1"}, 403)
	call(t, url, "GET", "/healthz", "", "", map[string]string{"Host": "roost.invalid:" + addr, "X-Forwarded-Host": "127.0.0.1:" + addr}, 403)
	call(t, url, "GET", "/healthz", "", "", map[string]string{"Origin": "https://roost.invalid", "X-Forwarded-Proto": "https", "X-Forwarded-Host": "roost.invalid"}, 403)
	call(t, url, "GET", "/healthz", "", "", map[string]string{"Origin": url, "X-Forwarded-For": "203.0.113.1"}, 200)
	call(t, url, "POST", "/api/v1/auth/setup", "{}", "", map[string]string{"Sec-Fetch-Site": "same-site"}, 403)
	call(t, url, "GET", "/api/auth/get-session", "", "", nil, 404)
	call(t, url, "GET", "/api/v1/auth/../auth/setup", "", "", nil, 404)
	stop()
	if res, err := localClient.Get(url + "/healthz"); err == nil {
		res.Body.Close()
		t.Fatal("listener still accepts requests after shutdown")
	}
}

func TestChunkedWriteIsRejectedBeforeRevocation(t *testing.T) {
	url, _ := startTest(t, testPath(t))
	owner, _ := setupOwnerTest(t, url)
	body := struct{ io.Reader }{strings.NewReader(strings.Repeat("x", (64<<10)+1))}
	req, err := http.NewRequest("POST", url+"/api/v1/auth/sign-out", body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+owner)
	res, err := localClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 413 {
		t.Fatalf("oversized streamed write returned %d, want 413", res.StatusCode)
	}
	call(t, url, "GET", "/api/v1/auth/session", "", owner, nil, 200)
}

func TestAsteriskRequestAlsoChecksHost(t *testing.T) {
	url, _ := startTest(t, testPath(t))
	conn, err := net.DialTimeout("tcp4", strings.TrimPrefix(url, "http://"), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(conn, "OPTIONS * HTTP/1.1\r\nHost: outside.invalid\r\nConnection: close\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	status, err := io.ReadAll(conn)
	if err != nil || !bytes.HasPrefix(status, []byte("HTTP/1.1 403 ")) {
		t.Fatalf("unexpected asterisk response: %q (%v)", status, err)
	}
}
