package main

import (
	_ "embed"
	"net/http"
)

//go:embed web/accounts.html
var accountHTML string

//go:embed web/accounts.js
var accountJS string

//go:embed web/accounts.css
var accountCSS string

func serveAccounts(mux *http.ServeMux) {
	const policy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"
	serve := func(kind, body string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", kind+"; charset=utf-8")
			w.Header().Set("Content-Security-Policy", policy)
			w.Header().Set("Referrer-Policy", "no-referrer")
			if r.Method != "HEAD" {
				_, _ = w.Write([]byte(body))
			}
		}
	}
	mux.HandleFunc("GET /{$}", serve("text/html", accountHTML))
	mux.HandleFunc("GET /accounts.js", serve("text/javascript", accountJS))
	mux.HandleFunc("GET /accounts.css", serve("text/css", accountCSS))
}
