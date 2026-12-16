# Roost

- Server: `services/server/`, TypeScript, Node HTTP, built-in SQLite, and Better Auth. Do not use Python in Roost code, tooling, CI, or tests.
- API contract and local run instructions: `README.md`. Keep Android and Windows on the same versioned HTTP contract.
- Run `npm ci`, `npm test`, and `npm audit --omit=dev` before handing off backend changes. Verify account behavior through the actual listener using disposable data.
- The server listens on loopback HTTP. A private HTTPS proxy may forward to that listener with an explicitly configured public origin. Keep auth and session storage local; never trust forwarded headers for authorization or expose Roost directly or publicly. Reverify the auth boundary before changing network access. Keep demo data opt-in.
- Physical device discovery and enrollment are owner-only. Keep device traffic on the local network, verify the stored device identity before sending a command, and show confirmed readback rather than assuming delivery. Live Kasa control is limited to supported legacy plugs and switches; do not require a security downgrade or imply that physical scenes are atomic.
