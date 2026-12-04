# FactoryOS engineering skill

Use this guide when implementing or reviewing features for FactoryOS, a simulation-only industrial edge platform. First read [SPEC.md](./SPEC.md); use [DESIGN.md](./DESIGN.md) for dashboard work and [PLAN.md](./PLAN.md) for phase order.

## Relevant engineering disciplines

- **Industrial edge and protocol integration:** MQTT topic/payload design, QoS 1 duplicate handling, EdgeX device profiles, device provisioning, normalized event export, reconnect and store/forward limits.
- **Simulator and telemetry modeling:** Python simulator lifecycle, physically coupled values, deterministic test profiles, machine state transitions, heartbeats, and command outcomes.
- **Time-series data engineering:** PostgreSQL/TimescaleDB schema/migrations, hypertables, continuous aggregates, retention/compression, idempotent writes, and bounded queries.
- **Event-driven automation:** Declarative rule schemas, trigger-condition-action evaluation, rule versioning, execution history, dry runs, duplicate suppression, rate limits, and loop prevention.
- **Industrial dashboard UX:** Realtime status/freshness, alarm comprehension, historical analytics, accessible charts, command confirmation, and resilient states.
- **Application security and operations:** Session/RBAC enforcement, realtime-stream (SSE) authorization, CSRF, audit, broker ACLs, secret management, container health, backups, and recovery.

These are areas of practice, not permission to bypass the architecture or safety boundaries. The application is a simulator and demonstration system; all commands and rules must remain simulator-only.

## Workflow

1. Identify the affected data path and its authoritative component.
2. Inspect current contracts, configuration, migrations, tests, and prior implementations before coding.
3. Define or reuse a typed contract. Include stable identity, timestamp, quality, versioning, and failure semantics as appropriate.
4. Implement the smallest server-side change that preserves the component boundary.
5. Add focused tests for nominal behavior, invalid input, retries/duplicates, and authorization or outage behavior where applicable.
6. Validate from the lowest layer upward: unit → contract/config → integration → UI/deployment smoke test.
7. Update the relevant spec/design/operational docs and report checks actually performed.

## System-specific rules of practice

### MQTT and EdgeX

- Treat QoS 1 as at-least-once; deduplicate by stable event/command identity.
- Keep raw simulator topics distinct from normalized application topics.
- Use explicit, schema-validating adapters where EdgeX MQTT input/export shapes differ from FactoryOS contracts; preserve the original event ID, timestamp, units, quality, state, and measurements.
- Keep EdgeX internal messaging/persistence isolated from the FactoryOS broker and application database. Give ingress, device service, export, and normalization separate broker identities.
- Validate EdgeX configuration against the exact pinned release instead of copying incompatible examples.
- Give each broker client only the topic permissions it needs. Web clients do not receive broker credentials.

### Telemetry and persistence

- Use UTC timestamps and preserve measurement unit, quality, source ID, and machine/device identity.
- Reject malformed or unsupported measurements explicitly; do not fabricate defaults that look like real readings.
- Parameterize SQL, bound time ranges, and make retries safe.
- Separate immutable event history from current state/projections where auditability requires it.

### Automation

- Both the guided IFTTT-style editor and visual flow editor use the same validated, versioned declarative definition.
- Simple-to-flow conversion must preserve behavior. Keep unsupported complex graphs flow-only rather than dropping details.
- Publish/enable is distinct from draft save; enabling command-capable rules requires permission and confirmation.
- Evaluate only server-side, with a trigger/action allowlist, execution limits, cooldown/rate controls, correlation metadata, duplicate protection, and loop limits.
- Dry-run never sends commands or changes profiles. Persist execution outcome and expose failures.

### Dashboard and identity

- Treat the HTTP API and the authenticated realtime stream (`/api/v1/stream`) as separate protected entry points; test both.
- Enforce permissions in server handlers, not only in navigation or widget visibility.
- Present freshness, quality, timestamps, and command status. Use text/icon in addition to color.
- Make stale, disconnected, empty, loading, failure, and access-denied states explicit.

### Security and safety

- No real equipment control, arbitrary rule code, credentials in code, unauthenticated control routes, or public Node-RED editor.
- Require HTTPS and secure cookies outside localhost development.
- Do not log passwords, tokens, cookies, or sensitive session contents.
- ACK means accepted; only a correlated completion/result means completed.
- Keep audit history for control, auth, alarm, role, threshold, and automation changes.
