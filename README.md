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

## Find a Zigbee coordinator on Windows

Plug a **Nortek HUSBZB-1** into the Windows computer running Roost. As the owner, open **Settings → Zigbee → Scan for coordinators**. Roost shows the Zigbee COM port, not the stick’s Z-Wave port. If Windows sees the interface but does not report a usable COM port, check the Zigbee driver in Windows Device Manager and scan again.

This is a read-only Windows inventory check. It does not open the serial port, confirm that the port is free, configure a network, or pair or control devices. Other coordinator models are not detected by this check.

After a scan shows a COM port, select **Test connection** for that coordinator. Roost opens the selected Windows device interface, not the COM alias, briefly restarts the Zigbee radio, checks for a valid serial reply, and closes the port. It does not create or erase a Zigbee network, enable pairing, or touch Z-Wave. Testing an existing network’s coordinator may interrupt it until its controller reconnects. A reply confirms communication with the radio, not firmware compatibility for pairing or control. If another app owns the port, Roost does not take it over. Scan again if the adapter moves or the selection expires.

## Add TP-Link Kasa devices

1. Set up the device in the Kasa app first. The **Roost server**, not the browser, must be able to reach the device's local network.
2. Sign in as the Roost owner, open **Add devices**, and select **TP-Link Kasa** under **Integrations**. Leave **Local networks to scan** on **Automatic**, choose specific server networks, or use **Enter an IP address** if broadcast discovery cannot reach the device.
3. Select the devices or individual outlets and choose **Add**. Roost verifies the selected endpoints before saving them under **Unassigned**. An EP40 appears as one plug in setup, but each added outlet has independent power and refresh controls.

Roost starts a read-only poll of enrolled Kasa hardware every five seconds, even with no browser open. It reads an EP40 once per cycle for both outlets. Slow rounds do not overlap. Home and Devices automatically reread the server's cached state; the per-device refresh remains available. An unsuccessful read preserves the last confirmed state and timestamp and marks the device unconfirmed. Power controls read back the actual result before reporting success.

This connector supports compatible single-outlet Kasa plugs and switches and the legacy EP40 two-outlet outdoor plug using the older local protocol. It does not use a TP-Link account, support newer authenticated models, or control physical devices through scenes. Model names alone do not guarantee compatibility because revisions can use different protocols. Roost refuses to reconnect between identity verification and a power command, so devices that close the connection after every request are not controllable. Do not weaken device security settings to make a device appear. Discovery uses UDP port 9999 and control uses TCP port 9999 on a trusted local network; the legacy protocol does not authenticate devices. Do not forward these ports publicly. Reserve the imported device's IP address in DHCP; automatic address recovery is not implemented.

## Add Mysa HomeKit thermostats

1. Connect each thermostat to Wi-Fi in the Mysa app. The Roost **server** needs to be able to reach the thermostat’s local network.
2. As the owner, open **Devices → Add devices**, then select **Mysa HomeKit** under **Integrations**. You can select **TP-Link Kasa** at the same time. Use **Automatic** or choose the server networks to scan. Roost shows the advertised device name when available; open **Details** to match a thermostat by its local IP.
3. Select the thermostats available to pair, enter each device’s HomeKit setup code, and choose **Add devices**. Enter codes only over Roost’s configured private HTTPS origin or at the direct `127.0.0.1` listener on the server. A thermostat that’s already paired to a different controller isn’t eligible; Roost does not reset it or remove the old controller.

Roost polls over HomeKit even when no dashboard is open. Open the device to see room temperature, humidity, setpoint, current heating/cooling state, and target mode. When the thermostat exposes them, Roost also shows heating and cooling thresholds, target humidity, display units, fault status, model, firmware, and hardware revision. The fields depend on the accessory model and firmware; the Mysa app's energy reports and schedules are not read by this integration. Roost does not change heating settings, create scenes from Mysa, or add these thermostats to switch synchronization. Give enrolled thermostats stable IP addresses and keep the SQLite database and its backups private; they contain the HomeKit connection credentials.

If you see **Pairing not confirmed**, scan for Mysa again. Roost won't automatically retry. A failed attempt won't appear unless the thermostat is found on the selected networks again, and you can retry only if it reports that it's available to pair. Already-enrolled thermostats stay on the Devices page, not in Add devices. Confirmed pairings that still need to be saved in Roost remain available for local recovery.

If pairing fails again, open **Settings → Logs**, click **Refresh**, and search for `Pairing trace`. Reproduce with one thermostat at a time. Copy the newest attempt's ID from `attempt=…` into the search box to see only that attempt. The trace records elapsed time, discovery and pairing stages, TCP events, HTTP status and framing, and local saving. It does not include the setup code, keys, address, header values, or response body. Don't reset the thermostat or share its setup code to diagnose an unconfirmed pairing.

The Logs page is owner-only and searches the latest 500 recorded Roost events, newest first. Entries are stored in the private SQLite database, survive service restarts, and start with the build that adds logging. This is an application event log, not a copy of console output or Windows service startup errors.

For enrolled Daikin, Mysa, and Kasa devices, background polling logs the first unconfirmed read and the first confirmed read after it. Search by integration or by the Roost device ID from the device page's URL. Entries include a reason when known, but no LAN addresses, credentials, or raw replies. Routine successful polls, repeated failures in the same outage, and skipped reads do not fill the log. Restarting Roost neither starts a new outage nor clears one that is still open.

To remove the connection, open **Devices → device options → Unpair from Roost**. Roost asks the thermostat to remove only Roost's HomeKit pairing. If there's no confirmation, Roost keeps the connection and marks the readings stale. **Check connection** tries a read without changing the thermostat. You can retry unpairing if that check confirms Roost still has access. Otherwise you can keep the record or choose **Forget from Roost**. Forgetting deletes the local device and its saved credentials; it does not revoke HomeKit access on the thermostat. Neither action resets the thermostat or changes its heating settings.

## Add Daikin heat pumps

1. Connect the heat pump's Wi-Fi adapter using the manufacturer's instructions. The **Roost server** must be on a local network that can receive discovery replies from the adapter.
2. Sign in as the owner and open **Devices → Add devices**. Select **Daikin** under **Integrations**. Leave **Local networks to scan** on **Automatic** or choose the server network that reaches the adapters. Roost discovers compatible legacy Wi-Fi adapters by local broadcast; it does not sweep IP addresses or use a Daikin account.
3. Check the devices you want and choose **Add devices**. Use the local IP shown during discovery to tell apart units with the same name. Roost verifies each selected adapter again and adds it to **Unassigned**.

Open the device to see indoor and outdoor temperature, current and target humidity when available, setpoint, operating mode, and the power, fan, and swing settings. Fan settings are Auto, Quiet, or levels 1–5; swing is Off, Vertical, Horizontal, or both. Depending on the adapter, Roost can also show the reported model code and firmware, Wi-Fi signal, adapter LED, holiday and advanced modes, compressor frequency, diagnostic code, filter warning, runtime today, and energy today, yesterday, and over the last seven days. Energy figures come from the adapter, not a separate meter; do not sum multiple heads as independent loads without verifying how the system meters them.

Roost polls once a minute without needing an open dashboard. A failed required read keeps the last confirmed values and timestamp and marks them unconfirmed. Unsupported optional fields are omitted; an entirely zero-filled weekly energy report does not establish metering support. The reported power and fan settings are not proof of actual operation or measured fan RPM. This integration is read-only: it cannot change temperature, mode, fan, or power, and it does not participate in scenes or switch synchronization. Owners can edit or remove the local device record without changing the equipment.

This is for adapters that answer Daikin's legacy UDP discovery and local HTTP reads, not every Daikin model. Use a trusted LAN; the legacy interface does not authenticate replies. Keep adapter addresses stable with DHCP reservations. Discovery may not cross routed networks, isolated Wi-Fi, or VLANs; do not expose any device ports publicly or downgrade equipment security.

## View and edit a device

Select a Kasa, Mysa, or Daikin device on **Home** or **Devices** to see its integration and current state or room reading. Kasa switches also show recorded state history for the last 24 hours or 7 days. Owners can use **Edit device** to change its name, room, or icon. These edits only affect Roost. History starts with observations made by this version; it does not reconstruct earlier activity.

The dashboard updates the URL as you move between pages or open a device. Use your browser’s **Back** and **Forward** buttons to retrace those steps, or bookmark a page and reopen it after signing in.

## Remove a device

As the owner, open **Devices** and use the menu next to an enrolled Kasa device. Removing a physical device does not switch it off, factory-reset it, or change the vendor account. It removes the device's history and its membership in any sync group. If fewer than two devices remain, Roost removes that group and its virtual device.

The menu on a virtual synchronized device lets you rename it, open its sync group editor, or remove just the virtual switch. Removing the switch leaves the group, its enabled or paused status, and all its physical devices in place. You can recreate a virtual switch from **Automations**.

## Synchronize on/off devices

As the owner, open **Automations → New automation → Sync devices** and select at least two enrolled Kasa devices. Search by device name, room, type, or integration; checked devices stay selected when filtered out. A physical device can belong to only one group. To give household members one control for the group on **Home** and **Devices**, enable **Create virtual synchronized device** and give it a name. You can edit or pause the group from **Automations**. Unchecking the virtual option removes the group control, not the physical devices or the automation.

Saving or resuming does not change device power. Roost takes an initial reading, then checks the group about every five seconds and mirrors confirmed changes without needing an open browser. After a missed reading, Roost takes a new baseline rather than replaying old changes. If devices report conflicting changes in the same round, Roost does not choose a winner.

Group power commands are not atomic: an unreachable member can leave the group partly changed. Roost confirms each write separately and reports group power only when its members agree. Use synchronization for non-critical loads, not for safety equipment.

**Upgrading from the SmartThings pilot:** Back up your database before upgrading. On first start, Roost removes previously enrolled SmartThings devices, their history and dashboard pins, and their membership in sync groups. A group remains only if it still has at least two members. This does not send commands or change anything in Samsung's app or account.

## Schedule on/off actions

As the owner, open **Automations → New automation → Scheduled actions**. Choose an enrolled Kasa on/off device, a repeat pattern, and one or more rules. A rule can have multiple triggers; each one runs its action independently. For example, put **Sunset** and **8:00 PM** in a “Turn on” rule and **Sunrise** and **6:00 AM** in a “Turn off” rule. Pause the whole schedule from the Automations list.

Set the home time zone in the editor or under **Settings → Integrations → Home location** before enabling a schedule. For solar events, also supply a home label and latitude/longitude. **Sun Events** shows estimated events for the current day at that location; an event with no crossing is not scheduled. **Time** is a fixed wall-clock time in the home zone. Solar midnight is not the same as a fixed **12:00 AM** trigger. No browser or phone needs to stay open.

Saving or resuming does not operate the device. Roost does not replay events missed while stopped or in maintenance, skips clock times that do not exist during a daylight-saving transition, and runs a repeated clock time once on its local date. The Automations list distinguishes confirmed results, unconfirmed results, and schedules that have not run. A scheduled command uses the same identity-checked, read-back power path as manual control, including an enabled sync group if the device is one of its members. Use schedules only for non-critical loads.

## Automate from device state

As the owner, open **Automations → New automation → Device state**. Each rule watches one property on an enrolled device and turns a different enrolled Kasa plug or switch on or off. Roost offers only properties reported by supported integrations, such as a Daikin system’s outdoor temperature, a thermostat’s room temperature, or a Kasa switch’s power state. Add multiple rules to the same automation for separate on and off thresholds. New automations start paused; resume one from the Automations list when ready.

**Less than** and **Greater than** run on each fresh matching reading, even if the value is unchanged. **Goes below** and **Goes above** run once on the matching side, then wait for a reading strictly on the opposite side before they can run again. Equality does not reset them. The editor explains the selected comparison below each rule’s fields. Temperatures are compared before display rounding.

Roost evaluates readings on the server; the dashboard can be closed. It does not act from a stale reading or when you save, pause, or resume a rule. It withholds conflicting commands to the same device or sync group and distinguishes conflicts from confirmed or unconfirmed commands. A sensor outage does not turn a load off. Do not use Roost automations as a heater’s thermostat or over-temperature protection.

## Local accounts

### Docker on Linux (existing images or local builds)

Roost no longer builds or publishes Docker images in CI. Previously published Linux amd64 images remain at `ghcr.io/everyonesoftware/roost`; `latest` does not track Windows service releases. To run a previously published image, sign in to GHCR if needed, then run from this checkout:

```sh
docker compose pull
docker compose up -d
```

**Settings → Current version** shows the version of the build that served the open tab. Unversioned local builds show **Development build**.

For local-only setup, open `http://127.0.0.1:8080` on the Docker host with `ROOST_URL` unset. Set `ROOST_PORT` (for example `ROOST_PORT=8181`) in your Compose `.env` when using the supplied Compose file, or under the `roost` service's `environment` in a custom file. The built-in container health check uses the same setting. The port must be a whole number from 1 to 65535 and defaults to 8080 when unset. An explicit `--port` overrides it at startup; use `ROOST_PORT` instead of a command override in Docker so the built-in health check stays in sync. The Compose example uses native Linux host networking. Do not publish the backend port. Other processes on the host can reach the local first-run setup, so use this mode only on a trusted host. Docker Desktop host networking is not covered by this example.

The `roost-data` named volume holds the private SQLite database, including accounts and sessions. Keep the volume when changing images; do not use `down -v` unless you intend to delete the data. Set `ROOST_TAG` to a previously published tag to pin that version. For a local build, use `docker build -t ghcr.io/everyonesoftware/roost:local .` followed by `ROOST_TAG=local docker compose up -d --pull never`.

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
| `GET`, `HEAD` | `/api/v1/settings/logs` | Owner only; up to 500 operational log `entries`, newest first; not cacheable |
| `GET` | `/api/v1/settings/zigbee/coordinators` | Owner only; Windows USB inventory with `supported` and `coordinators` (`model`, `port`, where `null` means no usable COM port was reported). Usable ports include an opaque `test_id` for the current scan. No port is opened. |
| `POST` | `/api/v1/settings/zigbee/test-connection` | Owner only; send `{ "test_id": "<current scan selection>" }`. Returns `port`, `outcome` (`responded`, `port_unavailable`, `no_response`, or `changed`), and `details` with the stage, elapsed time and applicable serial diagnostics. A valid ASH reset acknowledgement allows a read-only EZSP version query; only a matching version reply yields `responded`, with `ezsp_version` and `stack_version`. The test requests a Zigbee radio restart but does not pair or configure a network or touch Z-Wave. A Windows helper failure returns `503` with sanitized details. A new scan or five minutes invalidates the selection (`409`); concurrent scan/test requests return `429`. |
| `POST` | `/api/v1/settings/zigbee/check-network` | Owner only; same scan selection and serialization as Test connection. After confirming EZSP v4 on the selected radio, asks it to resume any saved Zigbee network with no optional rejoin flags. `details.network_state` is `saved`, `none` (explicit not-joined response), or `unknown`. After a verified saved-network identity, optional `details.security` reports `state` (`status`, `trust_center`, `link_key_present`, `hashed_link_key`) and `trust_center_policy` (`status`, `decision`). Unknown or unavailable results omit unverified values. These are read-only observations, not proof of pairing-window state or device authentication. The check may restart or resume the radio; Before resuming, it sets the radio to refuse joins and unsecured rejoins. It never creates or replaces a network, opens joining, or touches Z-Wave. |
| `POST` | `/api/v1/settings/zigbee/create-network` | Owner only; send the current `{ "test_id": "<scan selection>", "confirm": true }`. Consumes the selection. Forms only after a fresh, matched not-joined reply from the same EZSP v4 radio, unless `"replace": true` is also sent: that erases the radio’s saved network, and Roost’s saved PetSafe door, before forming. Devices on the old network must be paired again. The new network uses a random network key and the public Zigbee joining key (`ZigBeeAlliance09`). Reports success only after confirming coordinator parameters and closing joining. After any uncertain write, rescan and check the saved network instead of automatically repeating creation. Does not operate Z-Wave. |
| `GET` | `/api/v1/settings/zigbee/petsafe` | Owner only; saved observations for one identified PetSafe `APA11-113808` door, or `device: null`. Does not open the serial port. The observation timestamp is not a guarantee that the value is still current. |
| `POST` | `/api/v1/settings/zigbee/petsafe/pair` | Owner only; `{ "test_id": "<checked scan selection>", "confirm": true }` opens joining for up to 60 seconds, so the request can take about 100 seconds. The door joins with the public Zigbee key, so a nearby listener during that window could capture the network key. It accepts a single-use selection from a saved-network check on a network Roost created. Enrollment requires a confirmed window opening and closure, verified door identity, and live lock-state readback. Confirming that joining is already closed does not count as a pairing attempt. |
| `POST` | `/api/v1/settings/zigbee/petsafe/read`, `/api/v1/settings/zigbee/petsafe/control` | Owner only; read accepts `{}`, control accepts `{ "action": "lock" or "unlock", "confirm": true }`. Control requires a recent verified lock read, rechecks identity, and requires fresh matching readback for success. `readback_verified` distinguishes a fresh physical lock position from the last saved observation, even when the command remains unconfirmed. An unconfirmed operation is not retried automatically. No modes, PINs, or automations are exposed. |
| `POST` | `/api/v1/settings/zigbee/petsafe/reporting` | Owner only; candidate herdsman transport only. `{ "confirm": true }` binds the already-enrolled door’s Door Lock and Power Configuration clusters and requests attribute reporting. Returns `configured` or `unconfirmed`; a partial setup is not rolled back or retried. Does not pair or actuate a door. In candidate mode, saved-state GET also returns `reports: true` and Settings refreshes from the saved observations without polling the radio. |
| `POST` | `/api/v1/settings/zigbee/petsafe/existing` | Owner only; candidate herdsman transport only. `{ "ieee": "<door IEEE address>", "confirm": true }` verifies an existing herdsman device entry with live model and lock-state reads, then saves it in Roost. Does not open joining, import a coordinator backup, actuate the door, or replace an existing saved door. |
| `GET` | `/api/v1/integrations/kasa/networks` | Owner only; lists server networks as `{networks:[{id,name,subnet}]}` |
| `POST` | `/api/v1/integrations/kasa/discover` | Owner only; send `{}` for automatic discovery, `{"network_ids":["<id>"]}` for selected networks, or `{"address":"192.168.1.40"}` for a direct lookup. Returns `{scan_id, devices, expires_in_seconds}`; candidates include an opaque `id` and an `added` flag |
| `POST` | `/api/v1/integrations/kasa/import` | Owner only; send `{"scan_id":"<reviewed scan>","devices":[{"id":"<candidate id>","room":"Office"}]}` with up to 16 devices from the latest unexpired discovery |
| `GET` | `/api/v1/integrations/daikin/networks` | Owner only; lists the eligible IPv4 networks of the Roost server, in the same format as the Kasa networks endpoint |
| `POST` | `/api/v1/integrations/daikin/discover` | Owner only; send `{}` for automatic discovery, `{"network_ids":["<id>"]}` to scan selected server networks, or `{"address":"192.168.1.40"}` to check one known private address. Returns `{scan_id,devices,expires_in_seconds}`. Candidates have an opaque `id`, `name`, `kind`, `model`, `added`, and an owner-only `local_ip` hint |
| `POST` | `/api/v1/integrations/daikin/import` | Owner only; send `{scan_id,devices:[{id,room}]}` with up to 16 devices from the latest unexpired scan. Returns `{devices}` with `201`; a stale scan or changed device identity cannot enroll a device |
| `POST` | `/api/v1/integrations/mysa/discover` | Owner only; send `{}` or selected `network_ids`. Returns `{scan_id,devices}` with opaque IDs and the advertised name and model when available and safe to display. Live candidates include `local_ip` only under the same origin rules as import; the IP is not part of the saved device record. Enrolled thermostats are omitted (`added` is always `false`); `pairable` reports availability. `pairing_unconfirmed: true` indicates an unresolved attempt for a thermostat found in the current scan. Confirmed pairings awaiting local save have `pairing_pending_save: true`, are never pairable, and remain listed even if not found or the scan fails (reported as `scan_error`) |
| `POST` | `/api/v1/integrations/mysa/import` | Owner only, exact same `Origin` on private HTTPS or direct `127.0.0.1` HTTP. Send `{scan_id,devices:[{id,pin}]}` for up to four available thermostats from the initiating session’s latest scan. Each selection can also include a Roost-only `name` (up to 120 UTF-8 bytes after trimming). Returns `{devices}` containing saved enrollments, with optional `pending_save` IDs for confirmed HomeKit pairings awaiting local save and `unconfirmed` IDs for unknown outcomes. Status is `201` if any enrollment was saved, `202` if none was saved but any pairing is pending local save, or `409` with `{error,unconfirmed}` if neither occurred. Pairing is not atomic across thermostats |
| `POST` | `/api/v1/integrations/mysa/recovery` | Owner only, same origin rules as Mysa import. Send `{id,action}`. `status` reports `normal`, `unconfirmed`, `paired_pending_save`, `unpaired_pending_cleanup`, or `removed`. `save` retries only local enrollment and returns `added` with `device` or `paired_pending_save`. For confirmed unpairing, `check` retries only local cleanup and returns `removed` or `unpaired_pending_cleanup`. For unresolved removal, `check` probes the thermostat and returns `unconfirmed` or `still_paired`, allowing one unpair retry in the same session within 60 seconds; `forget` returns `forgotten` after local-only removal. `removed` only means the device is no longer enrolled in Roost |
| `GET`, `POST` | `/api/v1/devices` | List the home's devices or explicitly add a simulated device |
| `PATCH` | `/api/v1/devices/{id}` | Change simulated settings or set physical switch power with `{"on":true}` / `{"on":false}` |
| `PUT` | `/api/v1/devices/{id}/name` | Owner only; rename an enrolled physical device or virtual synchronized device with `{"name":"Desk lamp"}`. Returns the updated device |
| `GET`, `HEAD`, `PUT` | `/api/v1/devices/{id}/metadata` | Return the enrolled Kasa, Mysa, or Daikin row. Owners can update exactly `{name, room, icon}` with `PUT`, which returns the updated row |
| `GET`, `HEAD` | `/api/v1/devices/{id}/history?days=1` | Return recorded power transitions for an enrolled physical switch; `days` can be `1` (default) or `7` |
| `DELETE` | `/api/v1/devices/{id}` | Owner only; remove a device from Roost. Kasa removal cleans up history, dashboard and sync group references; virtual removal preserves the sync group. Mysa removal uses the same origin rules as Mysa import and requires confirmed HomeKit unpairing. Returns `{id}`, or `202` with `{id,status:'unpaired_pending_cleanup'}` if HomeKit confirmed Mysa unpairing but local cleanup is pending |
| `POST` | `/api/v1/devices/{id}/refresh` | Recheck a physical switch's power state |
| `GET` | `/api/v1/automations` | List synchronization groups for the household |
| `POST`, `PUT` | `/api/v1/automations`, `/api/v1/automations/{id}` | Owner only; create or replace a group with `{device_ids, enabled, virtual_device_name}`. Use `null` for no virtual device. Returns the saved group with `id` and `virtual_device_id` (or `null`) |
| `GET`, `HEAD` | `/api/v1/schedules`, `/api/v1/schedules/{id}` | List or read a household schedule, including nullable `next` and `last` events |
| `POST`, `PUT` | `/api/v1/schedules`, `/api/v1/schedules/{id}` | Owner only; create or replace a schedule with `{name, device_id, enabled, repeat, rules}`. `repeat` is `daily`, `weekdays`, or `weekends`; each rule has `on` and `triggers`. A clock trigger is `{kind:"time", time:"HH:MM"}` and a solar trigger is `{kind:solar_event}` |
| `GET`, `HEAD` | `/api/v1/state-automations`, `/api/v1/state-automations/{id}` | List household device-state automations and eligible device capabilities, or read one automation by ID |
| `POST`, `PUT` | `/api/v1/state-automations`, `/api/v1/state-automations/{id}` | Owner only; create or replace `{name, enabled, rules}`. Updates require the saved `revision`. A rule is `{source_id, property, operator, value, target_id, on}`; API temperature values use Celsius. `any_change` uses `value: null`. |
| `DELETE` | `/api/v1/state-automations/{id}?revision={revision}` | Owner only; delete the specified revision without operating a device |
| `GET`, `HEAD`, `PUT` | `/api/v1/settings/schedule-location` | Owner only; read or replace the home scheduling location with `{name, latitude, longitude, time_zone}`. For clock-only schedules use `null` for name and coordinates. Readback includes `location`, the current home calendar `day`, and today's `events` |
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

Enrolled Kasa switches, Mysa thermostats, and Daikin heat pumps support metadata. Only Kasa switches support power history. Virtual and simulated devices return `404` at those paths. Signed-in household members can read both endpoints. Metadata edits do not contact the device or change its power. Names follow the rename rules. Rooms are trimmed, default to `Unassigned` when blank, and must be at most 120 UTF-8 bytes without control characters. Icons are `default`, `switch`, `plug`, `bulb`, or `tree`; use `default` when an existing row does not have `icon`.

A Mysa row adds `temperature_c`, `humidity_percent` (nullable), and `last_seen_at` after a confirmed poll. Optional fields are `setpoint_c`, `current_mode` (`off`, `heat`, `cool`), `target_mode` (also `auto`), `heating_threshold_c`, `cooling_threshold_c`, `target_humidity_percent`, `display_units` (`celsius` or `fahrenheit`), `fault` (boolean), `reported_model`, `firmware_version`, and `hardware_revision`.

A real Daikin row has `simulated: false`, `provider: "daikin"`, `kind: "thermostat"`, `temperature_c`, `outdoor_temperature_c`, `setpoint_c`, `power_on`, `reported_mode`, `last_seen_at`, and `reachable`. `null` temperature, setpoint, or mode means the adapter did not report a usable value. Optional fields are `fan_setting` (`auto`, `quiet`, or an integer from 1 to 5), `swing_mode` (`off`, `vertical`, `horizontal`, `both`), `humidity_percent`, `target_humidity_percent`, `compressor_frequency_hz`, `diagnostic_code`, `filter_dirty`, `holiday_mode`, `adapter_led`, `advanced_mode`, `reported_model`, `firmware_version`, `wifi_signal_dbm`, `today_runtime_minutes`, `energy_today_kwh`, `energy_yesterday_kwh`, and `energy_last_7_days_kwh` (including today).

Both integrations omit unreported optional fields on a successful observation. When the device becomes unconfirmed (`reachable: false`), the row retains the last confirmed values and `last_seen_at`. Device rows omit raw LAN addresses, identifiers, and pairing credentials. Neither integration supports device `PATCH` or physical power history.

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
