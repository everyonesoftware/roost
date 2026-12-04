# Roost

- Server: `services/server/`, TypeScript, Node HTTP, built-in SQLite, and Better Auth. Do not use Python in Roost code, tooling, CI, or tests.
- API contract and local run instructions: `README.md`. Keep Android and Windows on the same versioned HTTP contract.
- Run `npm ci`, `npm test`, and `npm audit --omit=dev` before handing off backend changes. Verify account behavior through the actual listener using disposable data.
- The server is loopback-only by default and does not control physical devices yet. The opt-in Tailscale mode binds directly to the configured Tailscale IPv4 address and terminates HTTPS in Roost. Keep auth and session storage local. Do not expose it through a proxy or Funnel; reverify the auth boundary before changing network access. Keep demo data opt-in.
