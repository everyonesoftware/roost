# Roost

Roost is a local-first smart-home server for future Android and Windows clients. The first slice runs simulated devices only and starts with an empty home.

## Run locally

Use Node.js 24.15 or newer on Windows or Linux. Roost uses TypeScript, Node's HTTP and SQLite modules, and Better Auth in a single process. No Python, compiler toolchain, cloud identity, or database service is needed. Other operating systems are not enabled until their database permission checks are implemented.

```sh
npm ci
npm run build
npm start -- --port 8080
curl http://127.0.0.1:8080/healthz
```

`--port 0` lets the OS choose a free port; Roost prints the URL at startup. Open that URL on the server machine to create the owner account. Only the owner can create additional accounts. Members and the owner can control the same shared home. By default Roost binds only to `127.0.0.1`. First-run setup trusts the local machine: create the owner before giving other local users access. The visual prototype is not connected to this API yet.

## Local accounts

### Deploy with Docker on Linux

The GHCR image is `ghcr.io/everyonesoftware/roost` (Linux amd64). If the package is private, sign Docker into GHCR with an account that can read it, then run from this checkout:

```sh
docker compose pull
docker compose up -d
```

Each successful publishing run on `main` tags the image `0.1.N`, where `N` is the number of Git commits reachable from the build commit, including merged history. The `latest` tag points to the same image. Previously published tags remain available.

Open `http://127.0.0.1:8080` **on the Docker host** to set up the owner. The Compose example uses native Linux host networking; do not add a port mapping or put Roost behind a proxy. Port 8080 must be free on the host. Other trusted processes on that host can reach first-run setup, so create the owner before sharing access to the host. Docker Desktop host networking is not covered by this deployment example.

The `roost-data` named volume holds the private SQLite database, including accounts and sessions. Keep the volume when updating (`docker compose pull && docker compose up -d`); do not use `down -v` unless you intend to delete the data. Set `ROOST_TAG` to a published version tag to pin an update. For a local build, use `docker build -t ghcr.io/everyonesoftware/roost:local .` followed by `ROOST_TAG=local docker compose up -d --pull never`.

### Access Roost over private HTTPS

You can create the owner from a laptop on your private network; no server-local browser setup is needed. Set the HTTPS origin clients use and a directory containing `cert.pem` (certificate and chain) and `key.pem` (private key). The certificate must cover the configured URL and be trusted by clients and the image health check:

```sh
export ROOST_URL=https://roost.example.com
export ROOST_TLS_DIR=/absolute/path/to/roost-tls
```

Keep the TLS directory under a root-controlled parent. Give the service group read and traverse access, not write access (GID 1000 in the stock image without ID remapping). Renew in a root-only staging directory, then replace the files and restart Roost to load them.

Before starting HTTPS, use your firewall and network policy to allow the configured port only via the intended private interface and from authorized devices. For a new database, generate a unique setup code with `openssl rand -hex 32` and set `ROOST_SETUP_CODE` in the deployment's private environment. Do not put it in Compose YAML, logs, or a URL. Then start the Docker service:

```sh
docker compose -f docker-compose.yml -f docker-compose.https.yml up -d
```

Open `ROOST_URL` from an allowed device and enter the code on **Create owner account**. Once the owner exists, remove `ROOST_SETUP_CODE` and recreate the container (or restart the native service). Existing owners just sign in.

For native installs, run `npm start` with the same settings. For `localhost` or `127.0.0.1`, HTTPS stays on loopback. Otherwise, Roost resolves the hostname in `ROOST_URL` and binds to its one matching local IPv4 address. Ensure the name resolves inside Roost's network namespace to that address; Roost refuses to start if there is no unique local match. Do not use a reverse proxy or public port forwarding. If switching an existing deployment, keep the same database volume and remove any old bind-address setting.

`ROOST_URL` has no path, query, or fragment. Omitting its port selects 443; an explicit `--port` must agree with the URL. Ensure nothing else is listening on that address and port. Run Roost without root and use a higher URL port if the service user cannot bind 443; do not lower the host-wide privileged-port threshold. To return to loopback HTTP on port 8080, remove the HTTPS settings or run Compose without the HTTPS override.

### Account storage

Better Auth manages accounts, password verification, and sessions in the same SQLite file as the home. By default it lives in `Roost/roost.sqlite` under the OS user configuration directory. `--db` can point to a file in a new child directory under a trusted parent; Roost creates that directory privately and rejects unsafe existing files. No cloud identity, email delivery, or separate auth process is used. Roost uses reserved internal email-shaped identifiers solely to look up local usernames. The raw Better Auth endpoints are not exposed.

**Upgrading from the Go server:** Stop the old process, back up the private SQLite database securely, and run the new server against the same file. Roost imports existing users and their Argon2id hashes, preserves the shared home records, and discards legacy sessions. Users sign in again with their existing passwords. Do not run the old binary against the migrated file; to roll back, restore the pre-upgrade backup.

Usernames are case-insensitive ASCII (3–32 characters; letters, digits, `.`, `_`, and `-`, starting with a letter or digit). New passwords require at least 15 characters and at most 512 bytes. Passwords are stored only as salted Argon2id hashes. Public account IDs remain integers, including after upgrading from Go. The browser keeps its signed bearer token only in page memory, never in a cookie or browser storage, so refreshing asks you to sign in again. Better Auth stores sessions in SQLite and expires them after 12 hours; Roost retains up to 32 active sessions per account. Signing out revokes that session without affecting other logins. There is no password-reset or account-removal flow yet.

| Method | Path | Access and behavior |
| --- | --- | --- |
| `GET` | `/api/v1/auth/setup` | Reports `needs_setup`; includes `setup_code_required: true` during first-run HTTPS setup |
| `POST` | `/api/v1/auth/setup` | Creates the owner and signs in, once; direct HTTPS requires the `setup_code` JSON field |
| `POST` | `/api/v1/auth/sign-in` | Signs in and issues a session token |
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

The HTTPS listener test requires the `openssl` CLI to generate a disposable certificate.

```sh
npm test
npm audit --omit=dev
```
