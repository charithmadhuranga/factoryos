# Agent and contributor instructions

## Before changing the system

- Read [SPEC.md](./SPEC.md), [DESIGN.md](./DESIGN.md), [PLAN.md](./PLAN.md), and the relevant subsystem configuration before implementing a feature.
- Treat the spec's simulation-only boundary as mandatory. Do not add pathways to real PLCs or physical actuators.
- Search for an existing contract, helper, migration, flow, or test before adding a parallel implementation.
- Keep changes scoped. Update the MQTT/API/data contract and directly related docs/tests when changing behavior.

## Architecture rules

- Preserve the boundary: simulator → MQTT raw topics → EdgeX → normalized topics → Node-RED application processing → TimescaleDB/API/dashboard.
- Do not let browser code connect to MQTT or access the database directly. Route writes through authenticated server-side handlers.
- Do not confuse Node-RED editor authentication with application authentication. Enforce authorization on every API, socket, automation, and command action.
- MQTT QoS 1 is at-least-once. Make ingestion and automation idempotent; correlate commands by ID.
- Treat ACK as acceptance, not completion. Do not claim a command or automation action succeeded until its actual result is known.
- Do not execute arbitrary user code in automation. Use the validated, versioned rule schema and allowlisted nodes/actions.
- Keep secrets out of source, logs, examples, and test fixtures. Do not expose internal service ports by default.

## Implementation practices

- Follow the repository's existing language, formatting, naming, and test patterns. Pin runtime and service versions.
- Validate inputs at trust boundaries and use parameterized SQL. Return explicit, structured errors; never silently convert invalid data to success or a plausible reading.
- Store event and operational timestamps in UTC. Include quality and source identity in telemetry.
- Make migrations/init scripts repeatable or version them explicitly. Do not make destructive schema changes without a migration and recovery path.
- For dashboard work, implement loading, empty, stale, error, and permission-denied states. Communicate status with text as well as color.
- For automation work, implement server-side validation, dry-run without control effects, audit history, rate limits, duplicate suppression, and loop prevention.
- Add focused tests for introduced behavior, including failure paths and authorization; prefer contract tests at service boundaries.
- Update docs alongside behavior changes. Keep `PLAN.md` as a forward implementation plan, not a record of completed work.

## Validation

Run the narrowest applicable checks first: formatter/linter, unit tests, contract/config validation, then integration or deployment smoke tests. Report exact commands and any environmental limitation. Do not claim a deployment or test passed unless it was run.

## Documentation ownership

- `SPEC.md`: requirements and acceptance criteria.
- `DESIGN.md`: dashboard structure, interaction, and UI states.
- `PLAN.md`: dependency-ordered delivery phases and exit gates.
- `SKILL.md`: reusable system-specific engineering workflow and domain constraints.

If implementation evidence conflicts with a requirement, do not silently redefine the requirement. Record the mismatch and resolve it with the maintainer before changing an external contract.
