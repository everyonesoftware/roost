# Roost

Roost is a local-first smart-home server with a browser dashboard and a versioned API. It starts with an empty home.

## Windows service

For a Windows host, use the [Windows service instructions](native/windows/SERVICE.md). The service starts before sign-in, supports real Kasa devices, and does not require Docker. Its tray companion opens the dashboard in your browser.

## Run locally

Use Node.js 24.15 or newer on Windows or Linux. Roost uses TypeScript, Node's HTTP and SQLite modules, and Better Auth in a single process. No Python, compiler toolchain, cloud identity, or database service is needed. Other operating systems are not enabled until their database permission checks are implemented.

```sh
npm ci
npm run build
npm start -- --port 8080
curl http://127.0.0.1:8080/healthz
```

`--port 0` lets the OS choose a free port; Roost prints the URL at startup. Open that URL on the server machine to create the owner account. Only the owner can add devices or create additional accounts. Members and the owner can control the same shared home. By default Roost binds only to `127.0.0.1`. First-run setup trusts the local machine: create the owner before giving other local users access.

## Add TP-Link Kasa devices

1. Set up the device in the Kasa app first. The **Roost server**, not the browser, must be able to reach the device's local network.
2. Sign in as the Roost owner, open **Add devices**, and select **TP-Link Kasa** under **Integrations**. Leave **Local networks to scan** on **Automatic**, choose specific server networks, or use **Enter an IP address** if broadcast discovery cannot reach the device.
3. Select the devices or individual outlets and choose **Add**. Roost verifies the selected endpoints before saving them under **Unassigned**. An EP40 appears as one plug in setup, but each added outlet has independent power and refresh controls.

Roost starts a read-only poll of enrolled Kasa hardware every five seconds, even with no browser open. It reads an EP40 once per cycle for both outlets. Slow rounds do not overlap. Home and Devices automatically reread the server's cached state; the per-device refresh remains available. An unsuccessful read preserves the last confirmed state and timestamp and marks the device unconfirmed. Power controls read back the actual result before reporting success.

This connector supports compatible single-outlet Kasa plugs and switches and the legacy EP40 two-outlet outdoor plug using the older local protocol. It does not use a TP-Link account, support newer authenticated models, or control physical devices through scenes. Model names alone do not guarantee compatibility because revisions can use different protocols. Roost refuses to reconnect between identity verification and a power command, so devices that close the connection after every request are not controllable. Do not weaken device security settings to make a device appear. Discovery uses UDP port 9999 and control uses TCP port 9999 on a trusted local network; the legacy protocol does not authenticate devices. Do not forward these ports publicly. Reserve the imported device's IP address in DHCP; automatic address recovery is not implemented.

## View and edit a device

Select a Kasa device on **Home** or **Devices** to see its integration, model, current state, and recorded state history for the last 24 hours or 7 days. Owners can use **Edit device** to change its name, room, or icon. These edits only affect Roost. History starts with observations made by this version; it does not reconstruct earlier activity.

The dashboard updates the URL as you move between pages or open a device. Use your browser’s **Back** and **Forward** buttons to retrace those steps, or bookmark a page and reopen it after signing in.

## Remove a device

As the owner, open **Devices** and use the menu next to an enrolled Kasa device. Removing a physical device does not switch it off, factory-reset it, or change the vendor account. It removes the device's history and its membership in any sync group. If fewer than two devices remain, Roost removes that group and its virtual device.

The menu on a virtual synchronized device lets you rename it, open its sync group editor, or remove just the virtual switch. Removing the switch leaves the group, its enabled or paused status, and all its physical devices in place. You can recreate a virtual switch from **Automations**.

## Synchronize on/off devices

As the owner, open **Automations → New automation** and select at least two enrolled Kasa devices. Search by device name, room, type, or integration; checked devices stay selected when filtered out. A physical device can belong to only one group. To give household members one control for the group on **Home** and **Devices**, enable **Create virtual synchronized device** and give it a name. You can edit or pause the group from **Automations**. Unchecking the virtual option removes the group control, not the physical devices or the automation.

Saving or resuming does not change device power. Roost takes an initial reading, then checks the group about every five seconds and mirrors confirmed changes without needing an open browser. After a missed reading, Roost takes a new baseline rather than replaying old changes. If devices report conflicting changes in the same round, Roost does not choose a winner.

Group power commands are not atomic: an unreachable member can leave the group partly changed. Roost confirms each write separately and reports group power only when its members agree. Use synchronization for non-critical loads, not for safety equipment.

**Upgrading from the SmartThings pilot:** Back up your database before upgrading. On first start, Roost removes previously enrolled SmartThings devices, their history and dashboard pins, and their membership in sync groups. A group remains only if it still has at least two members. This does not send commands or change anything in Samsung's app or account.

## Local accounts

### Deploy with Docker on Linux

The GHCR image is `ghcr.io/everyonesoftware/roost` (Linux amd64). If the package is private, sign Docker into GHCR with an account that can read it, then run from this checkout:

```sh
docker compose pull
docker compose up -d
```

Each successful publishing run on `main` tags the image `0.1.N`, where `N` is the number of Git commits reachable from the build commit, including merged history. The `latest` tag points to the same image. Previously published tags remain available.

**Settings → Current version** shows the version of the build that served the open tab. Unversioned local builds show **Development build**.

For local-only setup, open `http://127.0.0.1:8080` on the Docker host with `ROOST_URL` unset. Set `ROOST_PORT` (for example `ROOST_PORT=8181`) in your Compose `.env` when using the supplied Compose file, or under the `roost` service's `environment` in a custom file. The built-in container health check uses the same setting. The port must be a whole number from 1 to 65535 and defaults to 8080 when unset. An explicit `--port` overrides it at startup; use `ROOST_PORT` instead of a command override in Docker so the built-in health check stays in sync. The Compose example uses native Linux host networking. Do not publish the backend port. Other processes on the host can reach the local first-run setup, so use this mode only on a trusted host. Docker Desktop host networking is not covered by this example.

The `roost-data` named volume holds the private SQLite database, including accounts and sessions. Keep the volume when updating (`docker compose pull && docker compose up -d`); do not use `down -v` unless you intend to delete the data. Set `ROOST_TAG` to a published version tag to pin an update. For a local build, use `docker build -t ghcr.io/everyonesoftware/roost:local .` followed by `ROOST_TAG=local docker compose up -d --pull never`.

### Access Roost over private HTTPS

Roost always serves plain HTTP on `127.0.0.1:8080` by default. Let your private HTTPS proxy terminate TLS and forward to `http://127.0.0.1:8080` from the same network namespace. If you run the proxy in a dedicated container, share that container's network namespace instead of using host networking. Keep the original browser `Host` and `Origin`; Roost does not use forwarded headers to decide what to trust. Do not publish the backend port or make the proxy publicly accessible.

```sh
export ROOST_URL=https://roost.example.com
docker compose up -d
```

`ROOST_URL` is the browser-facing HTTPS origin, without a path, query or fragment. It does not change the HTTP listener or its port. If you set `ROOST_PORT`, point the proxy at `http://127.0.0.1:<ROOST_PORT>` and leave `ROOST_URL` set to the external HTTPS address. On an unclaimed database, Roost prints `Roost owner setup code:` to stdout at startup. Find it in the container logs and enter the code under **Create owner account** in the browser. Keep those logs private while setup is pending. After the owner is created, the code no longer works and is not printed on subsequent starts. Existing owners just sign in. Remove any old `ROOST_SETUP_CODE` environment setting; Roost no longer reads it.

If upgrading from Roost's direct HTTPS mode, keep the database volume, drop the old HTTPS Compose override and certificate mounts, and configure TLS on your private proxy instead.

For direct HTTP access on the Roost host, leave `ROOST_URL` unset or set it to a loopback origin such as `http://127.0.0.1:8181`. To use HTTP through a private proxy, set it to the exact address you open in the browser, for example `http://roost.example.ts.net:8181`. `ROOST_URL` accepts explicit HTTP and HTTPS origins with a hostname or IP address and an optional port, not wildcards, credentials, paths, queries, or fragments. This does not bind Roost to that hostname or publish the port. Keep the backend on loopback, and use HTTPS when possible: HTTP does not provide browser-to-proxy TLS or remembered sign-in. Do not expose Roost publicly.

To allow both local and private HTTPS access, use a comma-separated list, for example `ROOST_URL=http://127.0.0.1:8181,https://roost.example.com`. Set `ROOST_PORT=8181` if the first address is for direct access to that listener. List every origin you intend to use; no other hosts are implicitly allowed. Requests with an `Origin` header must match the exact origin selected by their `Host` header, not another entry in the list. The Docker health check uses the first origin's host while still connecting to the loopback listener. Remembered browser sign-in remains HTTPS-only.

### Account storage

Better Auth manages accounts, password verification, and sessions in the same SQLite file as the home. By default it lives in `Roost/roost.sqlite` under the OS user configuration directory. `--db` can point to a file in a new child directory under a trusted parent; Roost creates that directory privately and rejects unsafe existing files. No cloud identity, email delivery, or separate auth process is used. Roost uses reserved internal email-shaped identifiers solely to look up local usernames. The raw Better Auth endpoints are not exposed.

**Upgrading from the Go server:** Stop the old process, back up the private SQLite database securely, and run the new server against the same file. Roost imports existing users and their Argon2id hashes, preserves the shared home records, and discards legacy sessions. Users sign in again with their existing passwords. Do not run the old binary against the migrated file; to roll back, restore the pre-upgrade backup.

Usernames are case-insensitive ASCII (3–32 characters; letters, digits, `.`, `_`, and `-`, starting with a letter or digit). New passwords require at least 15 characters and at most 512 bytes. Passwords are stored only as salted Argon2id hashes. Public account IDs remain integers, including after upgrading from Go. On the configured HTTPS origin, the browser remembers sign-in for up to seven days from sign-in, using a Secure, HttpOnly, SameSite=Strict cookie. Reloading does not extend the deadline. On plain loopback HTTP the browser still keeps its bearer token only in page memory, and API bearer sessions still expire after 12 hours. Better Auth stores sessions in SQLite; Roost retains up to 32 active sessions per account. Signing out revokes that session without affecting other logins. There is no password-reset or account-removal flow yet.

| Method | Path | Access and behavior |
| --- | --- | --- |
| `GET` | `/api/v1/auth/setup` | Reports `needs_setup`; includes `setup_code_required: true` during first-run HTTPS setup |
| `POST` | `/api/v1/auth/setup` | Creates the owner and signs in, once; with `ROOST_URL`, requires the `setup_code` JSON field |
| `POST` | `/api/v1/auth/sign-in` | Signs in and issues a session token |
| `GET` | `/api/v1/auth/session` | Returns the signed-in profile, or `401` |
| `POST` | `/api/v1/auth/sign-out` | Revokes the current session |
| `GET`, `POST` | `/api/v1/accounts` | Owner only; list profiles or create a household member |

Setup, sign-in, and account creation accept JSON with `username` and `password`. The role is assigned by the server. The response body contains the public profile (`id`, `username`, `role`); setup and sign-in return the token in the `X-Roost-Session` response header. Send it only to this server as `Authorization: Bearer <token>`. Do not persist credentials for a plain HTTP server in future native clients.

## API v1

Requests with a JSON body use `Content-Type: application/json`. Successful mutations return the saved object. Home endpoints require a bearer session; `/healthz` remains public. The provider catalog is a simulation catalog, not a compatibility list or a connected-account inventory. Physical Kasa device records have `simulated: false`, `model`, `room`, and `last_seen_at`; Roost does not include local addresses or hardware identifiers in those records.

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/healthz` | Database readiness |
| `GET` | `/api/v1/integrations` | Simulation mode and candidate provider IDs |
| `GET` | `/api/v1/integrations/kasa/networks` | Owner only; lists server networks as `{networks:[{id,name,subnet}]}` |
| `POST` | `/api/v1/integrations/kasa/discover` | Owner only; send `{}` for automatic discovery, `{"network_ids":["<id>"]}` for selected networks, or `{"address":"192.168.1.40"}` for a direct lookup. Returns `{scan_id, devices, expires_in_seconds}`; candidates include an opaque `id` and an `added` flag |
| `POST` | `/api/v1/integrations/kasa/import` | Owner only; send `{"scan_id":"<reviewed scan>","devices":[{"id":"<candidate id>","room":"Office"}]}` with up to 16 devices from the latest unexpired discovery |
| `GET`, `POST` | `/api/v1/devices` | List the home's devices or explicitly add a simulated device |
| `PATCH` | `/api/v1/devices/{id}` | Change simulated settings or set physical switch power with `{"on":true}` / `{"on":false}` |
| `PUT` | `/api/v1/devices/{id}/name` | Owner only; rename an enrolled physical device or virtual synchronized device with `{"name":"Desk lamp"}`. Returns the updated device |
| `GET`, `HEAD`, `PUT` | `/api/v1/devices/{id}/metadata` | Return the full enrolled physical switch row. Owners can update exactly `{name, room, icon}` with `PUT`, which returns the updated row |
| `GET`, `HEAD` | `/api/v1/devices/{id}/history?days=1` | Return recorded power transitions for an enrolled physical switch; `days` can be `1` (default) or `7` |
| `DELETE` | `/api/v1/devices/{id}` | Owner only; remove a device from Roost. Physical removal cleans up history, dashboard and sync group references; virtual removal preserves the sync group. Returns `{id}` |
| `POST` | `/api/v1/devices/{id}/refresh` | Recheck a physical switch's power state |
| `GET` | `/api/v1/automations` | List synchronization groups for the household |
| `POST`, `PUT` | `/api/v1/automations`, `/api/v1/automations/{id}` | Owner only; create or replace a group with `{device_ids, enabled, virtual_device_name}`. Use `null` for no virtual device. Returns the saved group with `id` and `virtual_device_id` (or `null`) |
| `GET`, `PUT` | `/api/v1/dashboard` | Read or replace the ordered dashboard |
| `GET` | `/api/v1/scenes` | List scenes |
| `PUT` | `/api/v1/scenes/{id}` | Create or replace a scene |
| `POST` | `/api/v1/scenes/{id}/run` | Apply a saved scene and return affected devices |

Example device (`POST /api/v1/devices`):

```json
{"id":"upstairs","name":"Upstairs","provider":"daikin","kind":"thermostat"}
```

Device kinds: `thermostat`, `light`, `switch`, `lock`. Thermostat settings are `mode` (`heat`, `cool`, `auto`, `off`) and integer `setpoint_f`. The simulation accepts 45–90 °F; a physical adapter must define its own limits. On/off and lock state use boolean `on` (`true` means locked for a simulated lock).

A virtual synchronization device is returned by `GET /api/v1/devices` with `virtual: true` and `provider: "roost"`. Set its power with the same `PATCH` used for physical switches. The `on` field is omitted if no common state is confirmed. A paused virtual device cannot be commanded; the physical switches can still be used independently.

Only enrolled Kasa switches support metadata and history; virtual and simulated devices return `404` at those paths. Signed-in household members can read both endpoints. Metadata edits do not contact the device or change its power. Names follow the rename rules. Rooms are trimmed, default to `Unassigned` when blank, and must be at most 120 UTF-8 bytes without control characters. Icons are `default`, `switch`, `plug`, `bulb`, or `tree`; use `default` when an existing row does not have `icon`.

History returns `{id, from, to, initial, events: [{at, on}], truncated}`. Times are ISO UTC: `from` and `to` bound the requested rolling window, and `initial` is the last recorded state strictly before `from`, or `null` when unknown. Events are ordered oldest to newest, including transitions to `on: null` when Roost observes that it cannot confirm a state. Roost records the first confirmed observation and later changes, not every refresh, metadata edit, or state inferred from a pre-upgrade row. History is not a continuous measurement of the device while Roost is not observing it. Roost retains eight days of transitions and one older baseline per device. If a window contains more than 1,024 events, Roost returns the most recent 1,024 with `truncated: true` and `initial: null` rather than implying coverage of the omitted interval.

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
npm test
npm audit --omit=dev
```

Browser workflow tests: `npm run build` followed by `node --test scripts/test-web-ui.mjs`. Set `ROOST_TEST_BROWSER` to the path of Brave or another Chromium browser if the test cannot locate one.
