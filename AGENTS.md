# Roost

- Server: `services/server/`, Go standard HTTP library and embedded SQLite (`modernc.org/sqlite`). Do not use Python in Roost code, tooling, CI, or tests.
- API contract and local run instructions: `README.md`. Keep Android and Windows on the same versioned HTTP contract.
- Run `go test ./...`, `go vet ./...`, and `go build ./services/server` before handing off backend changes.
- The first server is loopback-only, with no authentication or physical device integration. Do not expose it through a proxy or add live devices before defining authentication, authorization, and command confirmation. Keep demo data opt-in.
