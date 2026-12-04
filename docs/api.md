# FactoryOS HTTP API (v1)

Base path: `/api/v1`, served by Node-RED (`httpNodeRoot: /api`) behind Nginx. The browser and scripts use only this API; nothing outside the backend network can reach MQTT or the databases.

## Conventions

- **Authentication:** `POST /auth/login` sets an `HttpOnly`, `SameSite=Lax` session cookie (`fos_session`, `Secure` when `COOKIE_SECURE=true`). The server stores only a SHA-256 of the token. Sessions expire after 12 h, or after 60 min idle.
- **CSRF:** every non-GET request needs `X-CSRF-Token: <csrf_token from login/session>` and, if an `Origin` header is sent, it must match the host.
- **Authorization:** each route requires a permission (table below), checked on every request. The role is re-read from the database on every request, so changes take effect immediately.
- **Errors** are always structured:

  ```json
  { "error": { "code": "PERMISSION_DENIED", "message": "Your role does not permit this action.", "details": { "permission": "simulator.profile" }, "request_id": "…" } }
  ```

  | HTTP | Codes |
  |---|---|
  | 400 | `VALIDATION_FAILED`, `MALFORMED_JSON` |
  | 401 | `UNAUTHENTICATED`, `INVALID_CREDENTIALS` |
  | 403 | `PERMISSION_DENIED`, `CSRF_REJECTED` |
  | 404 | `NOT_FOUND` |
  | 409 | `CONFLICT`, `VERSION_CONFLICT`, `CONDITION_ACTIVE`, `INVALID_ALARM_STATE`, `FLOW_ONLY`, `INVALID_RULE_STATE`, `LAST_ADMINISTRATOR` |
  | 413 | `PAYLOAD_TOO_LARGE` (bodies are limited to 256 kB) |
  | 423 | `ACCOUNT_LOCKED` (5 failed logins locks the account for 15 min) |
  | 428 | `CONFIRMATION_REQUIRED` (command-capable automation) |
  | 429 | `RATE_LIMITED` (`details.retry_after_sec`) |
  | 502 / 503 | `EDGEX_REJECTED`, `DEPENDENCY_UNAVAILABLE` (`details.dependency`) |

- **Time:** all timestamps are UTC RFC 3339. Ranges use `from` / `to` query parameters. Ranges and aggregation intervals are bounded on the server (`raw` ≤ 6 h, `1m` ≤ 2 d, `5m` ≤ 7 d, `15m` ≤ 21 d, `1h` ≤ 90 d, `1d` ≤ 366 d; at most 2,000 points).
- **Missing data** is returned as `null`, never as zero.
- **Asynchronous work** (commands) returns `202 Accepted`. An ACK only means the simulator accepted the command; follow it with `GET /commands/{id}` or the `command` stream event until the status is `COMPLETED`, `FAILED` or `TIMED_OUT`. `TIMED_OUT` means the outcome is unknown.

## Permissions by role

| Permission | Administrator | Engineer | Operator |
|---|:-:|:-:|:-:|
| `monitor.read` | ✓ | ✓ | ✓ |
| `analytics.read` | ✓ | ✓ | |
| `alarms.acknowledge` | ✓ | ✓ | ✓ |
| `alarms.resolve`, `alarms.configure` | ✓ | ✓ | |
| `simulator.control` (START/STOP/RESET_FAULT) | ✓ | | ✓ |
| `simulator.profile` (factory profile) | ✓ | | |
| `automation.read` | ✓ | ✓ | ✓ |
| `automation.manage` | ✓ | ✓ | |
| `devices.read`, `devices.manage` | ✓ | ✓ | |
| `maintenance.read` | ✓ | ✓ | ✓ |
| `maintenance.manage` | ✓ | ✓ | |
| `system.read` | ✓ | ✓ | |
| `users.manage`, `audit.read` | ✓ | | |

## Endpoints

### Health and session

| Method & path | Permission | Notes |
|---|---|---|
| `GET /health/live` | public | Process is up |
| `GET /health/ready` | public | `200 {status:"ready"}` when the database answers and the runtime has initialised; otherwise `503` |
| `POST /auth/login` | public | `{username, password}` → `{user, csrf_token}`; requires `Content-Type: application/json` and a same-origin `Origin` header |
| `POST /auth/logout` | session | Revokes the session |
| `GET /auth/session` | session | Current user and CSRF token |
| `POST /auth/password` | session | `{current_password, new_password}`; signs out the user's other sessions |
| `GET /meta` | session | Version, profiles, stale and command timeouts, permission catalog |
| `GET /stream` | `monitor.read` | Server-Sent Events (see below) |

### Monitoring

| Method & path | Permission | Notes |
|---|---|---|
| `GET /overview` | `monitor.read` | KPIs, machine grid, activity feed; `production_today` / `energy_today` are `null` when no data exists yet |
| `GET /machines` | `monitor.read` | Machines with sensors, limits, last values, `freshness` (`CURRENT` / `STALE` / `UNAVAILABLE`) |
| `GET /machines/{id}` | `monitor.read` | Machine plus recent alarms, events, commands |
| `GET /telemetry/latest` | `monitor.read` | `machine_id`, `sensor`, `limit` ≤ 500; the last 15 minutes |
| `GET /telemetry/history` | `analytics.read` | `machine_id`, `sensor`, `from`, `to`, `interval` (`auto`/`raw`/`1m`/`5m`/`15m`/`1h`/`1d`), `quality` (default `GOOD`) |
| `GET /telemetry/export.csv` | `analytics.read` | Raw rows, ≤ 7 days, ≤ 10,000 rows |
| `GET /energy` | `monitor.read` | Power-meter series with stated semantics; gaps are excluded |
| `GET /production` | `monitor.read` | Hourly records; totals and breakdowns by machine, shift and line; current-hour records are flagged `partial` |

### Commands (simulator only)

| Method & path | Permission | Notes |
|---|---|---|
| `POST /machines/{id}/commands` | per action (`simulator.control`) | `{action: START\|STOP\|RESET_FAULT, confirm: true}` → `202`; limited to 20 per minute per user |
| `POST /simulator/profile` | `simulator.profile` | `{profile, confirm: true}` → `202` |
| `GET /simulator` | `monitor.read` | Current profile and recent changes |
| `GET /commands`, `GET /commands/{id}` | `monitor.read` | Lifecycle and correlated results (`ACK`, `COMPLETED`, `FAILED`) |

### Alarms and notifications

| Method & path | Permission | Notes |
|---|---|---|
| `GET /alarms` | `monitor.read` | `status=open\|ACTIVE\|ACKNOWLEDGED\|RESOLVED\|all`, `severity`, `type`, `machine_id`, range, paging |
| `GET /alarms/{id}` | `monitor.read` | Includes append-only transitions and audit |
| `POST /alarms/{id}/acknowledge` | `alarms.acknowledge` | `{note?}`; the alarm stays open |
| `POST /alarms/{id}/resolve` | `alarms.resolve` | `{note}`; returns `409 CONDITION_ACTIVE` while a threshold or fault condition persists |
| `GET /alarm-config` | `monitor.read` | Per-sensor limits, hysteresis, cooldown |
| `PUT /alarm-config/{machine.sensor}` | `alarms.configure` | Validated ordering and bounds; audited with before and after values |
| `GET /notifications`, `POST /notifications/{id}/acknowledge` | `monitor.read` / `alarms.acknowledge` | Created by automation |

### Automation

| Method & path | Permission | Notes |
|---|---|---|
| `GET /automation/catalog` | `automation.read` | Triggers, fields, operators, actions (with `allowed` for the caller), machines and sensors |
| `GET /automation/rules` | `automation.read` | `status`, `q`; includes validation summary and 24 h execution counts |
| `POST /automation/validate` | `automation.read` | `{definition}` → `{valid, errors[{code,message,node_id}], summary, simple_compatible, command_capable, required_permissions}` |
| `POST /automation/convert` | `automation.read` | `{to:"simple", definition}` or `{to:"flow", simple}`; `409 FLOW_ONLY` when not representable |
| `POST /automation/rules` | `automation.manage` | Creates a draft (v1) |
| `GET /automation/rules/{id}` | `automation.read` | Current draft, published definition, versions |
| `PUT /automation/rules/{id}` | `automation.manage` | New draft version; `base_version` is required (optimistic locking → `409 VERSION_CONFLICT`) |
| `POST /automation/rules/{id}/dry-run` | `automation.read` | `{definition?, sample?}`; no side effects, nothing persisted except an audit entry |
| `POST /automation/rules/{id}/publish` | `automation.manage` + every action permission | `{version, confirm_simulator_commands?}` → `428` until confirmed for command-capable rules |
| `POST /automation/rules/{id}/pause\|resume\|disable\|archive` | `automation.manage` | Lifecycle transitions |
| `POST /automation/rules/{id}/duplicate` | `automation.manage` | |
| `GET /automation/executions`, `GET /automation/rules/{id}/executions` | `automation.read` | Outcomes: `MATCHED`, `SKIPPED` (with reason), `SUCCEEDED`, `FAILED`, `TIMED_OUT` |

### Operations and administration

| Method & path | Permission | Notes |
|---|---|---|
| `GET/POST /maintenance`, `PATCH /maintenance/{id}` | `maintenance.read` / `maintenance.manage` | Work orders |
| `GET /machines/{id}/timeline` | `maintenance.read` | Alarms, events, commands and maintenance |
| `GET /devices` | `devices.read` | Provisioning joined with live EdgeX core-metadata |
| `POST /devices/{id}/admin-state` | `devices.manage` | `{admin_state: LOCKED\|UNLOCKED, confirm: true}` through the EdgeX API |
| `GET /system/health` | `system.read` | Dependency checks, heartbeats, ingest counters, recent rejections |
| `GET /roles`, `GET/POST /users`, `PATCH /users/{id}` | `users.manage` | Password hashes are never returned; the last active Administrator is protected |
| `POST /users/{id}/reset-password`, `POST /users/{id}/revoke-sessions` | `users.manage` | |
| `GET /audit` | `audit.read` | Append-only; `action` prefix, `username`, range, paging |

## Realtime stream (`GET /api/v1/stream`)

The stream uses Server-Sent Events. Each event's `data` is JSON. Missed events are **not replayed**: after `hello` (sent on every connect and reconnect), a client must reload its state over HTTP.

| Event | Permission | Payload |
|---|---|---|
| `hello` | — | `{server_time, user, resync:true}` |
| `telemetry` | `monitor.read` | Normalized telemetry event (contract `telemetry.schema.json`) |
| `machine` | `monitor.read` | `{machine_id, state, previous_state, …}` |
| `alarm` | `monitor.read` | Alarm transition (`ACTIVE` / `ACKNOWLEDGED` / `RESOLVED`, severity change) |
| `command` | `monitor.read` | Command lifecycle updates |
| `notification` | `monitor.read` | Automation notification |
| `health` | `system.read` | Health snapshot |
| `automation_execution`, `automation_rule` | `automation.read` | Execution outcome, rule status change |
| `session_ended`, `permissions_changed` | — | Stream closes; the client must sign in again or refetch the session |
