# Roost

Roost is a local-first smart-home server for future Android and Windows clients. The first slice runs simulated devices only and starts with an empty home.

## Run locally

Use Go 1.26 or newer. No Python, C compiler, or external database is required.

```sh
go run ./services/server -db roost.sqlite -port 8080
curl http://127.0.0.1:8080/healthz
```

`-port 0` lets the OS choose a free port; Roost prints the URL at startup. The API is unauthenticated and binds only to `127.0.0.1`. Do not expose it via a reverse proxy or tunnel. The visual prototype is not connected to this API yet.

## API v1

Requests with a JSON body use `Content-Type: application/json`. Successful mutations return the saved object. The provider catalog is a simulation catalog, not a compatibility list or a connected-account inventory.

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
