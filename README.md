# Roost

Roost is a local-first smart-home server for future Android and Windows clients. The first slice runs simulated devices only and starts with an empty home.

## Run locally

Use Go 1.26 or newer on Windows or Linux. No Python, C compiler, or external database is required. Other operating systems are not enabled until their database permission checks are implemented.

```sh
go run ./services/server -port 8080
curl http://127.0.0.1:8080/healthz
```

`-port 0` lets the OS choose a free port; Roost prints the URL at startup. Open that URL on the server machine to create the owner account. Only the owner can create additional accounts. Members and the owner can control the same shared home. The server binds only to `127.0.0.1`; do not expose it via a reverse proxy or tunnel. First-run setup trusts the local machine: create the owner before giving other local users access. The visual prototype is not connected to this API yet.

## Local accounts

Accounts and sessions are stored in the same SQLite file as the home. By default it lives in `Roost/roost.sqlite` under the OS user configuration directory. `-db` can point to a file in a new child directory under a trusted parent; Roost creates that directory privately and rejects unsafe existing files. To migrate the earlier local database, stop the server and copy it into the Roost-created private directory without preserving old permissions. No cloud identity, email, or separate auth process is used.

Usernames are case-insensitive ASCII (3–32 characters; letters, digits, `.`, `_`, and `-`, starting with a letter or digit). New passwords require at least 15 characters and at most 512 bytes. Only Argon2id hashes and per-account salts are stored. The browser keeps its bearer token only in page memory, never in a cookie or browser storage, so refreshing asks you to sign in again. The server stores only token digests and expires them after 12 hours. Signing out revokes that session without affecting other logins. There is no password-reset or account-removal flow yet.

| Method | Path | Access and behavior |
| --- | --- | --- |
| `GET` | `/api/v1/auth/setup` | Local public; reports `needs_setup` |
| `POST` | `/api/v1/auth/setup` | Local public, once; creates the owner and signs in |
| `POST` | `/api/v1/auth/sign-in` | Local public; signs in and issues a session token |
| `GET` | `/api/v1/auth/session` | Returns the signed-in profile, or `401` |
| `POST` | `/api/v1/auth/sign-out` | Revokes the current session |
| `GET`, `POST` | `/api/v1/accounts` | Owner only; list profiles or create a household member |

Setup, sign-in, and account creation accept JSON with `username` and `password`. The role is assigned by the server. The response body contains the public profile (`id`, `username`, `role`); setup and sign-in return the token in the `X-Roost-Session` response header. Send it only to this server as `Authorization: Bearer <token>`. Do not persist credentials for a plain HTTP server in future native clients.

## API v1

Requests with a JSON body use `Content-Type: application/json`. Successful mutations return the saved object. Home endpoints require a bearer session; `/healthz` remains public. The provider catalog is a simulation catalog, not a compatibility list or a connected-account inventory.

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/healthz` | Database readiness |
| `GET` | `/api/v1/integrations` | Simulation mode and candidate provider IDs |
| `GET`, `POST` | `/api/v1/devices` | List or add a simulated device |
| `PATCH` | `/api/v1/devices/{id}` | Change device settings |
| `GET`, `PUT` | `/api/v1/dashboard` | Read or replace the ordered dashboard |
| `GET` | `/api/v1/scenes` | List scenes |
| `PUT` | `/api/v1/scenes/{id}` | Create or replace a scene |
| `POST` | `/api/v1/scenes/{id}/run` | Apply a saved scene and return affected devices |

Example device (`POST /api/v1/devices`):

```json
{"id":"upstairs","name":"Upstairs","provider":"daikin","kind":"thermostat"}
```

Device kinds: `thermostat`, `light`, `switch`, `lock`. Thermostat settings are `mode` (`heat`, `cool`, `auto`, `off`) and integer `setpoint_f`. The simulation accepts 45–90 °F; a physical adapter must define its own limits. On/off and lock state use boolean `on` (`true` means locked for a simulated lock).

Example layout (`PUT /api/v1/dashboard`):

```json
{"sections":[{"id":"temperature","name":"Temperature","device_ids":["upstairs"]}]}
```

Example scene (`PUT /api/v1/scenes/night`), run with a bodyless `POST /api/v1/scenes/night/run`:

```json
{"name":"Night Cooling","actions":[{"device_id":"upstairs","mode":"cool","setpoint_f":70}]}
```

A scene accepts one action per device. Each action can set multiple compatible fields. Simulated scene changes commit in one SQLite transaction. Future physical commands cannot promise atomicity across hardware and need per-device results. The dashboard order, device state, and scene definitions survive restart.

## Verify

```sh
go test ./...
go vet ./...
go build -trimpath ./services/server
```
