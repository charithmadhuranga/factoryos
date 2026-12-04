# FactoryOS Implementation Plan

## Delivery approach

Build and verify the data path bottom-up, then add user-facing behavior. Each phase has a concrete exit gate; do not start dependent work on an unverified contract. Keep every phase deployable in the local simulation environment. The initial system remains simulation-only.

## Phase 0 — Repository and decision baseline

**Work**
- Establish directory layout, language/runtime versions, formatting/lint/test commands, and dependency policy.
- Confirm supported host platforms and local development assumptions.
- Pin EdgeX release and compatible service image versions; validate device service and application export configuration against official release configuration.
- Record MQTT topic/payload schemas, database ownership, API/socket authentication boundary, and automation-rule representation.
- Create `.env.example`, secret handling guidance, license/notice policy, and a threat/safety boundary checklist.

**Exit gate**
- A fresh checkout has documented commands and no unresolved choice that changes an external contract.
- No production credentials or secrets are present; simulator-only scope is explicit.

## Phase 1 — Compose infrastructure and operational baseline

**Work**
- Create Compose network, named volumes, pinned service images, health/readiness probes, and resource/logging defaults.
- Configure Mosquitto listener, per-client credentials, topic ACLs, persistence, and internal-only exposure.
- Configure TimescaleDB/PostgreSQL and initial migration framework.
- Configure Node-RED runtime and editor `adminAuth`; keep editor private and separate from dashboard identity.
- Configure Nginx routes and local-vs-TLS deployment profiles; expose only intended ports.
- Add secret validation, dependency reconnect expectations, and a startup smoke-test script.

**Verification**
- Start and stop from clean state; verify readiness and health transitions.
- Verify broker ACLs with allowed and denied clients; verify database and editor are not publicly exposed.
- Confirm missing secrets produce clear failures and volumes preserve expected data.

**Exit gate**
- Reproducible local stack with healthy core services, restricted ports, and documented configuration.

## Phase 2 — Data contracts and database foundation

**Work**
- Define versioned telemetry, heartbeat, command, state, alarm, and automation-event schemas.
- Implement versioned database migrations and seed roles/machine configuration.
- Create users/sessions, machines/devices/sensors, telemetry hypertable, alarms/transitions, machine events, maintenance, production/energy records, audit logs, automation rules, and automation execution records.
- Add stable source event IDs, idempotency constraints, query indexes, hourly aggregate, and configurable retention/compression policies.
- Define backup/restore and migration rollback/forward policy.

**Verification**
- Apply migrations repeatedly or through migration versioning on a clean database.
- Test constraints, foreign keys, duplicate event handling, representative bounded queries, aggregate refresh, retention/compression configuration, and backup restore.

**Exit gate**
- Schema and migrations support all required use cases without direct browser/database access.

## Phase 3 — Simulator and MQTT contracts

**Work**
- Implement simulator configuration, signal generation, machine state transitions, ten machine definitions, and six runtime profiles.
- Implement MQTT reconnect, QoS 1 publishing, per-machine liveness, graceful shutdown, and stable IDs.
- Implement command validation and immediate ACK followed by correlated completion/failure.
- Add deterministic profile/seed support and signal relationships (load, temperature, vibration, energy).

**Verification**
- Contract-test all published messages; verify each machine's expected measurements and units.
- Test invalid transitions, duplicate command delivery, broker outage/reconnect, sensor disconnection, profile changes, and graceful shutdown.

**Exit gate**
- Ten machines produce valid telemetry and state/heartbeat streams; commands only alter simulator state and produce correlated outcomes.

## Phase 4 — EdgeX provisioning and normalized export

**Work**
- Implement and validate device profiles and stable mapping for M001–M010.
- Configure MQTT Device Service and provisioning for the pinned EdgeX release.
- Implement explicit schema-validating ingress and normalization adapters around the EdgeX MQTT Device Service/Application Service contracts without changing the public telemetry schema.
- Confirm raw simulator payload to EdgeX resource/event conversion and normalized FactoryOS event output.
- Configure Application Service/export pipeline to an isolated EdgeX export topic; retain distinct identities for ingress, device service, export, and normalization.
- Add retry/queueing configuration, failure metrics/logs, and deployment documentation, including persistence and duplicate-delivery limits.

**Verification**
- Integration test from simulator publisher through Core Data to normalized output.
- Test malformed input, unknown device, duplicate data, EdgeX restart, and downstream broker/database outage behavior.

**Exit gate**
- Every configured machine traverses the EdgeX boundary and emits the documented normalized event contract.

## Phase 5 — Node-RED ingestion, persistence, and query APIs

**Work**
- Build clear flow tabs/subflows for normalized telemetry validation, persistence, projections, and health.
- Persist telemetry idempotently; derive energy/production records only from defined source semantics.
- Implement bounded historical/aggregate APIs with parameterized SQL and schema validation.
- Add authenticated realtime fan-out and reconnect/resync behavior; keep MQTT credentials server-side.
- Add structured logs and correlation IDs across incoming event, database write, and API update.

**Verification**
- Test valid/invalid payloads, duplicate event IDs, database outage/recovery, query limits, API validation/authorization, and realtime reconnect/resync.

**Exit gate**
- Normalized data is queryable, duplicate-safe, and visible through an authenticated data endpoint with freshness/quality intact.

## Phase 6 — Identity, RBAC, and audit foundation

**Work**
- Implement bcrypt login, PostgreSQL-backed sessions, logout/invalidation, CSRF protection, secure cookie options, and login rate limits.
- Protect HTTP and Socket.IO/WebSocket handshakes; enforce permission checks in server-side handlers.
- Define permission matrix for Administrator, Engineer, and Operator.
- Audit authentication, role changes, protected mutations, threshold changes, and command lifecycle.
- Add user-management APIs and admin-only editor separation.

**Verification**
- Test login throttling, expired sessions, CSRF, unauthenticated HTTP/socket access, each role's read/write permissions, and permission changes on existing sockets.

**Exit gate**
- Protected data and mutations are inaccessible without valid server-side authorization; audit events are attributable and secret-free.

## Phase 7 — Dashboard shell and monitoring pages

**Work**
- Implement responsive app shell, role-aware navigation, demo/simulation banner, shared status components, and page states.
- Build Overview, Machine Monitoring, Live Telemetry, and System Health pages.
- Add command submission and outcome display only after identity, permission checks, and command correlation are operational.
- Add accessible chart/table patterns, freshness handling, and empty/stale/offline states.

**Verification**
- Test desktop/tablet layouts, keyboard navigation, stale and disconnected streams, permissions, unavailable dependencies, and command timeout/late-result behavior.

**Exit gate**
- Operators can monitor all machines, distinguish stale data, and safely issue simulator-only commands with truthful outcomes.

## Phase 8 — Alarm lifecycle and management

**Work**
- Implement configurable per-sensor warning/critical thresholds, hysteresis, cooldown, data-quality handling, stale-device detection, and persisted transitions.
- Implement alarm notification events and active/history APIs.
- Build Alarm Management page with acknowledgement, resolution, filters, threshold configuration, and audit linkage.

**Verification**
- Test threshold crossing, hysteresis recovery, cooldown, duplicate event, bad quality, stale data, manual acknowledgement, recovery, and database/publish failure.

**Exit gate**
- Alarm state is persistent, explainable, duplicate-safe, and correctly distinguished from acknowledgement.

## Phase 9 — Event-driven automation runtime and editors

**Work**
- Define the versioned declarative rule schema and validation for trigger, conditions, debounce/delay, graph connections, and allowlisted actions.
- Implement server-side event evaluation, idempotent execution, concurrency/time limits, cooldown/rate limits, correlation, loop/depth prevention, and durable execution outcomes.
- Implement draft/validate/test/publish/enable/pause/disable lifecycle and permission/audit rules.
- Build Rules list and IFTTT-style Simple mode.
- Build Flow mode with typed trigger/condition/delay/action nodes, explicit edges, graph validation, node configuration, and flow-only compatibility.
- Implement reversible mode switching for simple-compatible definitions, dry-run with zero side effects, and confirmation for command-capable rules.

**Verification**
- Contract-test mode conversion; test malformed/disconnected/cyclic graphs, invalid actions, duplicate event delivery, feedback loop attempts, rate limits, dry-run side effects, unauthorized enable/action, and executor failure.
- Verify execution history accurately reports matched/skipped/succeeded/failed/timed-out steps.

**Exit gate**
- Both editors safely author the same rule model; simple rules round-trip through flow mode; enabled rules execute server-side with traceable, bounded outcomes.

## Phase 10 — Analytics and operational workflows

**Work**
- Build Historical Analytics, Energy Monitoring, Production Monitoring, Maintenance, and Device Management pages/APIs.
- Add server-side aggregation, explicit time zones, unit/source semantics, pagination, and role-restricted mutation operations.
- Surface EdgeX/device mapping health and profile configuration without exposing privileged internal services.

**Verification**
- Validate calculations against known fixtures; test missing/partial data, large ranges, pagination, permissions, and stale service status.

**Exit gate**
- Remaining dashboard pages use documented data semantics and handle missing or partial records without misleading KPIs.

## Phase 11 — Hardening, recovery, and release

**Work**
- Review authentication/session/CSRF/socket security, MQTT ACLs, Nginx routes/TLS, SQL access, input validation, and automation permissions.
- Add operational dashboards/logging, bounded retry/backoff, queue limits, resource limits, backup/restore, and recovery runbooks.
- Document install, upgrades/migrations, MQTT/API contracts, database schema, automation authoring, simulator profiles, and troubleshooting.
- Run complete clean-deployment and failure-recovery scenarios.

**Verification**
- Restore a backup into a clean environment; test broker/database/EdgeX/Node-RED restarts and outage recovery.
- Run lint, unit, contract, integration, and deployment smoke suites; resolve release-blocking failures.
- Confirm ports, credentials, editor, and simulator-only boundary match deployment profile.

**Exit gate**
- A documented release can be deployed, validated, operated, and restored without exposing privileged services or misrepresenting simulation/control status.

## Cross-phase dependencies

- Phase 0 precedes all implementation.
- Phase 1 establishes infrastructure required by Phases 2–5.
- Phase 2 contracts are prerequisites for simulator/EdgeX/database integrations and automation persistence.
- Phase 3 and Phase 4 must both pass before application ingestion is considered end-to-end.
- Phase 5 and Phase 6 precede dashboard mutations and realtime protected views.
- Phase 7 and Phase 8 share data/auth foundations; alarm management depends on Phase 8 runtime.
- Phase 9 depends on contracts, persistence, auth, event ingestion, and audit.
- Phase 10 depends on application query APIs and role enforcement.
- Phase 11 validates all prior deliverables and is required before shared deployment.
