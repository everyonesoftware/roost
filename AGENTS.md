# Roost

- Server: `services/server/`, Go standard HTTP library and embedded SQLite (`modernc.org/sqlite`). Do not use Python in Roost code, tooling, CI, or tests.
- API contract and local run instructions: `README.md`. Keep Android and Windows on the same versioned HTTP contract.
- Run `go test ./...`, `go vet ./...`, and `go build ./services/server` before handing off backend changes.
- The server is loopback-only and does not control physical devices yet. Keep auth and session storage local. Do not expose it through a proxy; design a trusted HTTPS deployment and reverify the auth boundary before enabling network access. Keep demo data opt-in.
