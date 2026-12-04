package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		client, _, _ := net.SplitHostPort(r.RemoteAddr)
		if !net.ParseIP(client).IsLoopback() || (!strings.EqualFold(host, "localhost") && !net.ParseIP(strings.Trim(host, "[]")).IsLoopback()) {
			reply(w, 0, nil, problem{403, "Roost is local-only"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func run(ctx context.Context, port int, path string) error {
	if path == "" {
		config, err := os.UserConfigDir()
		if err != nil {
			return err
		}
		if err := os.MkdirAll(config, 0700); err != nil {
			return err
		}
		path = filepath.Join(config, "Roost", "roost.sqlite")
	}
	if path == ":memory:" {
		return errors.New("provide a database file path")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return err
	}
	defer listener.Close()
	if err := prepareDatabase(abs); err != nil {
		return err
	}
	api, closeDB, err := openAPI(abs)
	if err != nil {
		return err
	}
	defer closeDB()
	server := http.Server{Handler: localOnly(api), ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	fmt.Printf("Roost listening at http://%s (simulation only)\n", listener.Addr())
	select {
	case err = <-done:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err = server.Shutdown(shutdown); err != nil {
			server.Close()
			return err
		}
		err = <-done
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func main() {
	port := flag.Int("port", 8080, "loopback HTTP port (0 chooses a free port)")
	db := flag.String("db", "", "SQLite database path in a private directory (default: Roost in user configuration folder)")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *port, *db); err != nil {
		slog.Error("Roost stopped", "error", err)
		os.Exit(1)
	}
}
