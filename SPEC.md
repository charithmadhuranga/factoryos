# FactoryOS System Specification

## 1. Purpose and scope

FactoryOS is a Docker-deployed industrial edge monitoring and simulation platform. It demonstrates a realistic path from simulated factory equipment through an edge middleware boundary to application storage, alarms, automation, and an authenticated operator dashboard.

The initial release is a **simulation and demonstration system**. It is not a safety system and must not be connected to production equipment or used to make safety decisions. Commands and automation only affect the simulator. Any future physical control integration requires a separately reviewed design, independent PLC/safety interlocks, and commissioning.

### Goals

- Simulate ten machines in four production areas with coherent, configurable telemetry.
- Ingest device data through Eclipse EdgeX Foundry rather than connecting the UI directly to simulated sensors.
- Persist normalized telemetry and operational records in TimescaleDB.
- Provide alarms, event-driven automation, user/role access control, and a responsive 12-page dashboard.
- Make data freshness, command outcomes, automation outcomes, and service health visible.
- Support repeatable local deployment, testing, backup, and recovery.

### Non-goals for the initial release

- Controlling real PLCs, actuators, or safety-rated equipment.
- Guaranteeing hard real-time behavior or exactly-once MQTT delivery.
- Multi-site tenancy, high availability, or cloud hosting.
- Arbitrary user-supplied code execution in automation rules.

## 2. Architecture and boundaries

### Components

1. **Simulator (`simulator/`)** — Python 3.12+ process producing telemetry, state, heartbeat, and command acknowledgements for ten configured machines.
2. **MQTT broker (`mosquitto/`)** — Eclipse Mosquitto 2.x; separates raw simulator, EdgeX ingress/export, normalized application, command, and health traffic through topic ACLs.
3. **EdgeX (`edgex/`)** — Pin an EdgeX Foundry 4.x release (target 4.0.2) and its compatible services. A validating bridge maps the stable FactoryOS raw event into the MQTT Device Service input shape; Core Data owns EdgeX device events. An Application Service exports those events, and a validating normalizer restores the public FactoryOS telemetry contract. EdgeX's internal message bus and persistence remain distinct from the FactoryOS application database.
4. **Application services (`nodered/`)** — Node-RED hosts ingestion/persistence, alarm processing, API and dashboard data flows, command mediation, and automation execution. FlowFuse Dashboard 2.0 is the UI framework, not the authorization boundary.
5. **Application database (`database/`)** — A pinned TimescaleDB/PostgreSQL version stores FactoryOS users, sessions, configuration, telemetry, alarms, audit records, and operational data.
6. **Reverse proxy (`nginx/`)** — Nginx routes the browser to the dashboard and API, terminates TLS in non-local deployments, and does not expose the Node-RED editor publicly.

### Data and authority boundaries

- The simulator is authoritative for simulated physical state; a command request is not proof that state changed. The simulator's completion result and subsequent state/telemetry are the evidence of outcome.
- EdgeX is authoritative for device abstraction and normalized device events. FactoryOS does not write application tables directly from simulator messages.
- TimescaleDB is authoritative for FactoryOS history, users, configuration, alarms, automation definitions, and audit records.
- Node-RED mediates all browser-originated API actions and simulator commands. Browser clients never publish directly to MQTT.
- MQTT QoS 1 is at-least-once delivery. Consumers must tolerate duplicates; storage writes and command handling must be idempotent where possible.

## 3. Runtime and deployment requirements

- Use a root `compose.yaml` (or `docker-compose.yml` if required by the chosen tooling) with explicit service versions; do not use `latest` for application dependencies.
- Keep secrets out of source control. `.env.example` contains names and safe placeholders only; deployment secrets are supplied outside the repository. Fail startup with a clear error when required secrets are absent.
- Local development may use HTTP and non-secure cookies only when bound to localhost. Any shared or production-like deployment requires HTTPS, secure cookies, strong credentials, and restricted network exposure.
- Put services on a private Compose network. Expose only the reverse proxy and explicitly documented local-development ports. Do not publish database, MQTT, EdgeX, or Node-RED editor ports by default.
- Add health checks and dependency readiness for critical services. `depends_on` is not a substitute for application reconnect/retry behavior.
- Persist database and broker state in named volumes. Use least-privilege service accounts and read-only mounts where feasible.
- Provide database migrations or ordered, idempotent initialization scripts. Schema changes must be safe to reapply or have explicit migration versioning.
- Pin EdgeX service images and use configuration compatible with the selected release. Verify profile schema, MQTT Device Service configuration, and Application Service export behavior against that release before relying on examples.

Required configuration keys are documented in `.env.example`: project name; PostgreSQL database/user/password/host/port; MQTT host/port/credentials; session secret; Node-RED editor credentials/hash; cookie security mode; simulator profile/interval; and pinned EdgeX version. Never commit generated bcrypt hashes for production credentials or operational secrets.

## 4. Factory model and simulator

### Machines

| ID | Area | Device | Measurements |
|---|---|---|---|
| M001 | Production Line A | Conveyor Motor 01 | rpm, temperature, vibration |
| M002 | Production Line A | Conveyor Motor 02 | rpm, temperature, vibration |
| M003 | Production Line B | Industrial Pump 01 | pressure, flow_rate, temperature |
| M004 | Production Line B | Industrial Pump 02 | pressure, flow_rate, temperature |
| M005 | Production Line B | Compressor 01 | pressure, temperature, current |
| M006 | Production Line A | CNC Machine 01 | rpm, vibration, temperature |
| M007 | Production Line A | CNC Machine 02 | rpm, vibration, temperature |
| M008 | Environment | Industrial Fan 01 | rpm, vibration, temperature |
| M009 | Power Distribution | Power Meter 01 | voltage, current, kw, kwh, power_factor |
| M010 | Environment | Environmental Unit | temperature, humidity, co2 |

Configuration defines machine identity, measurement units/ranges, nominal values, alarm thresholds, and area. Keep machine profiles and sensor definitions in configuration rather than duplicating them in code.

### Simulator behavior

Recommended modules: `main.py`; `core/signal_generator.py`; `core/simulator_base.py`; `core/mqtt_client.py`; `machines/`; `sensors/`; and `config/`.

- Model states: `RUNNING`, `IDLE`, `STOPPED`, `FAULT`, and `ESTOP`; define legal transitions and reject invalid commands with a failure acknowledgement.
- Model ramp-up/down, sensor noise, temperature/load relationships, cumulative operating hours, and deterministic profile effects. Use a seed option for repeatable tests.
- Profiles: `normal`, `heavy_load`, `overheating`, `vibration_fault`, `sensor_disconnection`, and `emergency_shutdown`. A profile change must be observable and must not silently bypass machine-state rules.
- Handle SIGINT/SIGTERM cleanly and reconnect after broker loss without crashing or flooding the broker.
- Publish per-machine heartbeat or include per-machine liveness in a documented heartbeat format; a single process heartbeat alone must not make all machines appear healthy.

## 5. MQTT and event contracts

Use QoS 1 for telemetry, alarms, commands, state/acknowledgements, profile controls, and health. Configure persistent sessions only where client identity and delivery semantics are deliberately defined. Topic ACLs must be role-specific: the simulator publishes raw telemetry/state/heartbeat and subscribes only to its command/profile topics; EdgeX ingress and export services have distinct broker identities; Node-RED consumes normalized data and alone publishes commands/profile controls; dashboard clients have no broker credentials.

| Topic | Producer | Consumer | Purpose |
|---|---|---|---|
| `factory/simulator/machine/{machine_id}/telemetry` | Simulator | EdgeX ingress bridge | Versioned raw simulator event |
| `factory/edgex/incoming/{device_id}/telemetry` | EdgeX ingress bridge | EdgeX MQTT Device Service | Device MQTT `Object` resource wrapper |
| `factory/edgex/export` | EdgeX Application Service | EdgeX normalizer | Serialized Core Data event |
| `factory/telemetry/{machine_id}` | EdgeX normalizer | Node-RED | Normalized application telemetry (unchanged public contract) |
| `factory/machines/{machine_id}/command` | Node-RED | Simulator | Authorized simulated control request |
| `factory/machines/{machine_id}/state` | Simulator | Node-RED | State and command lifecycle |
| `factory/simulator/profile` | Node-RED | Simulator | Validated factory-wide profile selection |
| `factory/system/heartbeat/{source}/{machine_id}` | Services/simulator | Node-RED | Component or machine liveness |
| `factory/system/health/{source}` | Services | Node-RED | Health snapshot |
| `factory/alarms/active` | Alarm service | Node-RED/dashboard consumers | Alarm open/update/ack/resolve event |
| `factory/alarms/history` | Alarm service | Node-RED/dashboard consumers | Alarm transition history |

If EdgeX version/configuration requires different device-service input topics or payload shape, implement an explicit adapter and document the mapping; do not silently change the public normalized contract.

### Payloads

Telemetry events include `event_id` (stable unique identifier), `machine_id`, `device_id`, UTC RFC 3339 `timestamp`, `machine_state`, optional `operating_hours`, and `measurements`. Each measurement has a numeric `value`, `unit`, and `quality` (`GOOD`, `BAD`, or `UNCERTAIN`). Include schema version where contracts may evolve. Reject malformed data with structured logs/metrics; do not transform invalid data into plausible readings. Machine sensor configuration defines nominal value and valid minimum/maximum bounds; profile simulation must remain within configured bounds while still allowing warning/critical thresholds to be exercised.

Example:

```json
{
  "schema_version": 1,
  "event_id": "sim-M001-000042",
  "machine_id": "M001",
  "device_id": "conveyor_motor_01",
  "timestamp": "2026-12-03T12:00:00Z",
  "machine_state": "RUNNING",
  "measurements": {
    "temperature": {"value": 54.2, "unit": "Cel", "quality": "GOOD"},
    "vibration": {"value": 2.4, "unit": "mm/s", "quality": "GOOD"},
    "rpm": {"value": 1450, "unit": "rpm", "quality": "GOOD"}
  }
}
```

Commands carry `command_id` (UUID), `machine_id`, `action`, typed `params`, authenticated `issued_by`, UTC `issued_at`, and optional expiry. Allowed actions are `START`, `STOP`, `RESET_FAULT`, and `SET_PROFILE`; validate action/parameters against a server-side allowlist. State replies include `command_id`, `status` (`ACK`, `COMPLETED`, or `FAILED`), machine state, timestamp, and a safe reason code on failure. ACK means accepted for processing, not physically executed. Node-RED tracks a bounded command timeout (initial default 10 seconds), shows a timeout as unknown outcome, and records request and outcome.

Heartbeat timestamps are generated by the source; receivers calculate freshness using their own clock and a documented tolerance. Duplicate event/command IDs must not cause duplicate side effects.

Factory-wide profile control uses `contracts/v1/simulator-profile.schema.json` and carries its own `command_id`, `issued_by`, and UTC `issued_at`. The simulator publishes correlated `ACK` and `COMPLETED`/`FAILED` results for each machine on that machine's state topic and a `STATE_CHANGED` event (validated by `contracts/v1/machine-state.schema.json`) when its state/profile changes. Profile command IDs are durably deduplicated with machine command IDs. Emergency shutdown latches machines in `ESTOP`; selecting another profile does not clear that state. An explicit `RESET_FAULT` after leaving the emergency profile is required before the simulator can be started again.

## 6. EdgeX device ingestion

- Define validated device profiles for the machine types in `edgex/device-profiles/`, including resource names, data types, units, read-only attributes, and commands only where supported.
- Provision M001–M010 with stable mapping between `machine_id`, `device_id`, EdgeX device name, and profile.
- Validate raw telemetry in an explicit ingress bridge and map `machine_id` to the provisioned EdgeX device name. The bridge publishes `{"telemetry": <original event>}` on `factory/edgex/incoming/{device_id}/telemetry`; the MQTT Device Service profile defines this as a read-only JSON `Object` resource.
- Export Core Data events through a supported EdgeX Application Service pipeline to `factory/edgex/export`. A separate normalizer validates the EdgeX event/device mapping and republishes the unchanged nested FactoryOS telemetry event on `factory/telemetry/{machine_id}`.
- Configure and document retry/queue behavior at each broker boundary. FactoryOS Mosquitto uses persistent sessions with a maximum offline queue of 1,000 messages/10 MiB per client; the named broker volume persists it. The ingress and normalizer bridges use persistent MQTT sessions, and EdgeX Application Service Store-and-Forward is enabled for export errors. QoS 1 is at-least-once, not exactly-once; consumers and downstream storage must handle duplicates. Messages published before a subscription exists, beyond queue limits, or outside Store-and-Forward retention may be lost; verify restart/recovery behavior against the pinned EdgeX release before relying on it operationally.
- Keep EdgeX internal message bus/database topics and credentials separate from FactoryOS application-facing topics and database.

## 7. Application data model

Use UTC `TIMESTAMPTZ`, foreign keys, explicit constraints, indexes based on actual queries, and parameterized SQL. Store monetary/decimal values with appropriate precision. Avoid unrestricted JSON for fields that need querying or validation.

Required entities:

- `roles`, `users`, `user_sessions`
- `machines`, `devices`, `sensors`
- `telemetry` hypertable with time, machine/device/sensor identity, numeric value, unit, quality, and stable source event ID
- `alarms` plus alarm transition/history records (or an equivalent append-only event table)
- `machine_events`, `maintenance`, `production_records`, `energy_records`, `audit_logs`
- `automation_rules` with stable ID, version, enabled state, definition JSON validated against a versioned schema, creator/updater, timestamps, and last execution metadata
- `automation_executions` with rule/version, triggering event ID, status, timestamps, result/error summary, and correlation ID

Use TimescaleDB hypertables for telemetry and high-volume event history only where the data/query lifecycle benefits. Add an hourly aggregate for min/avg/max and sample count. Define and document retention, compression, and aggregate refresh policies with defaults configurable for deployment. Data retention must not delete audit data or active alarm state unexpectedly.

All ingestion writes must be parameterized and idempotent on source event identity. Use bounded query ranges, pagination where needed, and server-side validation of filters and aggregation intervals.

## 8. Alarms and automation

### Alarm engine

- Configure warning/critical thresholds per sensor, not solely as hard-coded global values. Initial illustrative motor temperature defaults: warning 75°C and critical 90°C.
- Support hysteresis (a distinct clear threshold) and cooldown to avoid chatter and repeated notifications. Preserve every state transition.
- Treat stale data and bad-quality data as explicit communication/sensor conditions rather than as normal readings.
- Initial liveness timeout is 30 seconds; make it configurable. Determine liveness per machine and service.
- Alarm transitions: `ACTIVE`, `ACKNOWLEDGED`, `RESOLVED`. Acknowledgement does not clear an alarm; resolution is based on condition recovery or an authorized manual action, according to alarm type.
- Persist transitions before publishing notifications or expose retry/outbox semantics so a database failure cannot produce an untraceable alarm.

### Event-driven automation builder

The dashboard includes an event-driven, trigger/condition/action automation builder with two synchronized authoring modes:

1. **Simple mode (IFTTT-style):** guided form for “When [event/trigger] [matches condition], then [action]”, including machine/sensor selection, threshold/operator/value, optional duration/debounce, and one or more permitted actions. Use plain-language summaries, sensible templates, inline validation, and no visual programming concepts.
2. **Flow mode:** visual node canvas for composing triggers, filters/conditions, delay/debounce, and actions with explicit connections. Nodes have typed inputs/outputs and validated configuration. Include zoom/pan, selection, delete/undo where practical, and clear incomplete/invalid-node indicators.

Both modes edit the same versioned, declarative rule representation. Converting simple rules to flow mode must be lossless. Flow definitions that cannot be represented in simple mode remain flow-only; never silently simplify or discard nodes. Saving a draft must not enable execution. Publishing/enabling requires validation and explicit authorization; preserve prior versions and audit changes.

Initial trigger catalog: telemetry threshold crossing, machine state transition, alarm transition, and machine/service offline. Initial condition operators: equals/not-equals, greater/greater-or-equal, less/less-or-equal, and duration/debounce where relevant. Initial action catalog: create/acknowledge a notification, write an audit/event record, switch simulator profile, and request an allowlisted simulator command. The enabled actions are role-gated; hazardous or unrestricted actions are out of scope.

Runtime requirements:

- Evaluate normalized events server-side; never trust a browser to execute a rule or authorize an action.
- Enforce rule version, schema validation, machine/action allowlists, cooldown/rate limits, execution timeout, and bounded concurrency.
- Prevent feedback loops using event/rule correlation IDs, action-origin metadata, and loop/depth limits.
- Make repeated delivery idempotent using rule ID + version + triggering event ID (and action identity as needed).
- Record `matched`, `skipped`, `succeeded`, `failed`, and `timed_out` execution outcomes with actionable, non-secret error details.
- Provide dry-run/test against sample or recent data, but do not perform control actions in dry-run.
- Require confirmation for enabling a rule that can issue commands. Show the trigger, action, scope, and resulting simulator-only boundary before confirmation.
- Expose pause/disable, execution history, last-run result, and per-rule health. If the automation executor is unavailable, fail visibly and do not claim the action succeeded.

## 9. Authentication, authorization, and audit

- Protect Node-RED editor separately with `adminAuth`; do not expose it through the public reverse proxy.
- Authenticate application users using bcrypt password hashes and PostgreSQL-backed server sessions. Apply `HttpOnly`, `SameSite=Lax`, expiration, logout invalidation, and `Secure` cookies whenever TLS is enabled.
- Authenticate both HTTP API and Dashboard Socket.IO/WebSocket handshakes. Test unauthenticated access, expired sessions, and role changes on an existing socket.
- Enforce authorization in server-side API/flow handlers for every read and mutation. Hiding a widget is not authorization.
- Roles: **Administrator** (users, system settings, all simulator actions); **Engineer** (monitoring, analytics, alarms/configuration, automation, device config); **Operator** (monitoring, alarm acknowledgement, and specifically permitted simulator controls). Use permission checks rather than scattered role-name comparisons.
- Protect against CSRF for cookie-authenticated mutations; validate and constrain all input; use parameterized SQL; rate-limit login and sensitive actions; avoid logging secrets, session IDs, and passwords.
- Audit authentication events, user/role changes, threshold and automation edits, command requests/results, alarm acknowledgement/resolution, and security-relevant failures. Audit rows are append-only to application roles.

## 10. Dashboard scope

Build the 12 views and shared dashboard behavior in [DESIGN.md](./DESIGN.md):

1. Overview
2. Machine Monitoring
3. Live Telemetry
4. Historical Analytics
5. Alarm Management
6. Energy Monitoring
7. Production Monitoring
8. Maintenance
9. Automation (simple and flow builder)
10. Device Management
11. System Health
12. User Management

Every page must define loading, empty, stale, permission-denied, and error states. Live data must show its last-update time and quality. Historical charts must use bounded ranges and server-side aggregates. The layout must remain usable on desktop and tablet; critical status and alarm text may not rely on color alone.

## 11. Observability, reliability, and operations

- Structured logs include service, correlation/event ID, machine/rule/command ID where relevant, and outcome; redact credentials and personal data.
- Health endpoints distinguish process liveness from dependency readiness. Dashboard health is sourced from monitored checks/heartbeats, not merely container state.
- Reconnect with bounded exponential backoff and jitter; avoid tight retry loops.
- Define database backup and restore instructions and test restore in a clean environment.
- Document expected behavior during broker/database/EdgeX/Node-RED outages, queue limits, and data loss boundaries.
- Provide a safe simulator reset procedure and test data cleanup procedure.

## 12. Verification and release gates

The initial release is acceptable only when:

1. A clean checkout can start the documented local stack using example configuration without exposing privileged services.
2. Health/readiness checks become healthy, and a missing required secret causes a clear startup failure.
3. All ten configured machines publish schema-valid telemetry; EdgeX receives it and normalized events reach Node-RED.
4. Duplicate telemetry does not duplicate stored records; malformed payloads are rejected and observable.
5. A telemetry query returns the expected bounded time range and aggregate; retention/compression policies are verifiable.
6. Alarm threshold, hysteresis, cooldown, stale-data, and recovery behaviors pass automated tests.
7. Unauthorized users cannot access protected APIs, socket updates, or controls; each role is checked server-side.
8. Commands correlate request, ACK, completion/failure/timeout and never report ACK as completed execution.
9. Simple automation rules can be authored, validated, tested, enabled, executed, audited, and disabled. A rule created in simple mode opens correctly in flow mode. Flow-only rules are not lossy when reopened.
10. Automation duplicate delivery and feedback-loop tests do not cause repeated actions.
11. The UI displays loading/error/stale/empty/access-denied states and presents all required pages at the supported viewport sizes.
12. Backup restoration, broker/database reconnect, and simulator restart are exercised and documented.

Targeted lint, tests, configuration validation, and a clean deployment smoke test are run at each applicable phase. Security-sensitive configuration is reviewed before accepting a shared or production-like deployment.

## 13. Recorded implementation deviations (pending maintainer decision)

The 1.0 implementation departs from this specification in the points below. They are recorded here rather than silently redefining requirements; each needs a maintainer decision to either accept (and update the relevant section) or schedule rework.

| # | Requirement | Implementation | Rationale | Impact if accepted |
|---|---|---|---|---|
| D1 | §2: FlowFuse Dashboard 2.0 is the UI framework. | Dashboard is a dependency-free ES-module single-page app in `dashboard/`, served by Nginx; Node-RED serves only the `/api/v1` HTTP API. | Strict CSP (no inline script/style), server-side RBAC on every route, and the automation flow canvas needed full control of rendering and state. Authorization remains server-side, as required. | Update §2/§10 to name the SPA; no API impact. |
| D2 | §9: authenticate Dashboard Socket.IO/WebSocket handshakes. | Realtime updates use authenticated Server-Sent Events (`GET /api/v1/stream`). The session is re-validated every 10 s; events are filtered by permission; streams close on logout, deactivation, or role change. | One-directional updates suffice (all writes go through the HTTP API with CSRF protection); SSE passes through Nginx without upgrade handling. | Update §9 wording to "realtime stream"; acceptance test 7 applies to the SSE stream. |
| D3 | §4 machine table: CNC machines report rpm, vibration, temperature. | M006/M007 additionally report cumulative `parts_produced` and `parts_scrapped` counters (unit `count`). | Production KPIs (§10) need a measured source; deriving them in the application would invent data. | Update the §4 table and EdgeX profile documentation. |
| D4 | §5 machine-state contract. | Optional `reason` field (`PROFILE_CHANGED`, `VIBRATION_TRIP`, `COMMAND`, `LOCAL_ESTOP`) on state events. `LOCAL_ESTOP` is raised by the ESP32 device simulator's simulated E-stop input (`examples/esp32-factoryos-node`). | Explains simulator-initiated FAULT/ESTOP transitions in alarms and timelines. Backward compatible (optional, additive). | Note in §5 payloads. |
| D5 | §8 automation-rule representation. | Versioned contract `contracts/v1/automation-rule.schema.json` (one graph model for both editors). | Required by Phase 0 decision record; Simple mode is a validated subset of the graph. | Reference the contract from §8. |
| D6 | §4 simulator profiles. | Production scrap rate rises under `heavy_load` (×2), `overheating` (×4) and `vibration_fault` (×8); `vibration_fault` trips machines to FAULT after `fault_trip_after_sec` (default 120 s). | Makes demo scenarios observable end to end. | Note in §4 simulator behavior. |
