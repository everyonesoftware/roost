package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	urlpath "path"
	"regexp"
	"strings"
	"time"
)

var setupTokenPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Start starts an IPv4 loopback-only preview. Port zero selects a free port.
// web must expose accounts.html, accounts.js and accounts.css at its root.
// setupToken must be 32 fresh random bytes encoded as lowercase hex.
// Cancel ctx to shut down. done receives the terminal error (nil on clean
// shutdown) only after the listener and storage have been closed.
func Start(ctx context.Context, port int, path string, web fs.FS, setupToken string) (url string, done <-chan error, err error) {
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	if port < 0 || port > 65535 {
		return "", nil, fmt.Errorf("invalid preview port %d", port)
	}
	if !setupTokenPattern.MatchString(setupToken) {
		return "", nil, errors.New("owner setup token must be 64 lowercase hexadecimal characters")
	}
	mux := http.NewServeMux()
	if err := serveWeb(mux, web); err != nil {
		return "", nil, err
	}
	listener, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return "", nil, fmt.Errorf("listen for Roost preview: %w", err)
	}
	db, err := openDatabase(ctx, path)
	if err != nil {
		_ = listener.Close()
		return "", nil, fmt.Errorf("open Roost preview database: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return "", nil, errors.Join(err, listener.Close(), db.Close())
	}
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if err := db.PingContext(r.Context()); err != nil {
			writeJSON(w, 503, map[string]string{"error": "Database unavailable"})
			return
		}
		writeJSON(w, 200, map[string]string{"status": "ok"})
	})
	notFound := func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 404, map[string]string{"error": "Not found"})
	}
	mux.HandleFunc("/", notFound)
	mux.HandleFunc("/api/v1", notFound)
	private := http.NewServeMux()
	private.HandleFunc("/", notFound)
	auth := authService{db: db, setupToken: setupToken, hashing: make(chan struct{}, 1)}
	auth.routes(mux, private)
	homeRoutes(private, db)
	mux.Handle("/api/v1/", auth.requireSession(private))
	addr := listener.Addr().String()
	srv := &http.Server{
		Handler: localOnly(addr, mux), DisableGeneralOptionsHandler: true, MaxHeaderBytes: 16 << 10,
		ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 5 * time.Second,
	}
	result := make(chan error, 1)
	stopped := make(chan error, 1)
	go func() { stopped <- srv.Serve(listener) }()
	go func() {
		defer close(result)
		var serveErr error
		serveReturned := false
		select {
		case serveErr = <-stopped:
			serveReturned = true
		case <-ctx.Done():
		}
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		shutdownErr := srv.Shutdown(shutdown)
		cancel()
		if shutdownErr != nil {
			shutdownErr = errors.Join(shutdownErr, srv.Close())
		}
		if !serveReturned {
			serveErr = <-stopped
		}
		if errors.Is(serveErr, http.ErrServerClosed) {
			serveErr = nil
		}
		result <- errors.Join(serveErr, shutdownErr, db.Close())
	}()
	return "http://" + addr, result, nil
}

func localOnly(addr string, next http.Handler) http.Handler {
	_, port, _ := net.SplitHostPort(addr)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		deny := func(status int, text string) { writeJSON(w, status, map[string]string{"error": text}) }
		peer, _, _ := net.SplitHostPort(r.RemoteAddr)
		if peer != "127.0.0.1" || (r.Host != addr && !strings.EqualFold(r.Host, "localhost:"+port)) {
			deny(403, "Roost is local-only")
			return
		}
		origins := r.Header.Values("Origin")
		if (len(origins) > 0 && (len(origins) != 1 || origins[0] != "http://"+r.Host)) ||
			((r.Method != "GET" && r.Method != "HEAD") && (r.Header.Get("Sec-Fetch-Site") == "cross-site" || r.Header.Get("Sec-Fetch-Site") == "same-site")) {
			deny(403, "Cross-origin requests are not allowed")
			return
		}
		if r.Method == "TRACE" || r.Method == "TRACK" || r.Method == "CONNECT" {
			deny(405, "Method not allowed")
			return
		}
		// Do not let ServeMux redirect malformed paths or reinterpret encoded
		// separators, absolute-form proxy requests, or dot segments.
		p := r.URL.EscapedPath()
		if !strings.HasPrefix(r.RequestURI, "/") || r.URL.IsAbs() || strings.ContainsAny(p, "%\\") || urlpath.Clean(p) != p {
			deny(404, "Not found")
			return
		}
		if r.ContentLength > 64<<10 {
			deny(413, "Request body exceeds 64 KiB")
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" && r.Body != http.NoBody {
			body, err := readBody(w, r)
			if err != nil {
				reply(w, 0, nil, err)
				return
			}
			r = r.WithContext(context.WithValue(r.Context(), requestBodyKey{}, body))
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func serveWeb(mux *http.ServeMux, web fs.FS) error {
	if web == nil {
		return errors.New("Roost preview web assets are required")
	}
	const policy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"
	for _, asset := range []struct{ route, name, kind string }{
		{"/{$}", "accounts.html", "text/html"}, {"/accounts.js", "accounts.js", "text/javascript"}, {"/accounts.css", "accounts.css", "text/css"},
	} {
		body, err := fs.ReadFile(web, asset.name)
		if err != nil {
			return fmt.Errorf("load Roost preview asset %s: %w", asset.name, err)
		}
		mux.HandleFunc("GET "+asset.route, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", asset.kind+"; charset=utf-8")
			w.Header().Set("Content-Security-Policy", policy)
			w.Header().Set("Referrer-Policy", "no-referrer")
			_, _ = w.Write(body)
		})
	}
	return nil
}
