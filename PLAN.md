# FactoryOS Implementation Plan

## Delivery approach

Work proceeds in dependency order, and each phase has a concrete exit gate. Every phase must stay deployable with `make demo`. The system remains **simulation-only**: no phase adds a pathway to real PLCs or physical actuators. The simulator stays in place as the platform's testing and demonstration data source.

The baseline to build on is the 1.0 platform:

- Compose stack with EdgeX 4.0.2 and the contract adapters.
- Node-RED application runtime and its `/api/v1` API.
- TimescaleDB schema at migration 003.
- CSP-strict dashboard with the Simple and Flow automation editors.
- RBAC, audit, backup/restore, the TLS production overlay, and API-driven demo scenarios.

## Phase A — Decisions and release verification

**Work**
- Resolve the recorded deviations in [SPEC.md §13](./SPEC.md) (D1–D6) with the maintainer. Update SPEC/DESIGN wording, or schedule rework for any that are rejected.
- Run the full release gate on a clean host:
  1. `make bootstrap` and `make demo`
  2. `make test-all`
  3. `make smoke`
  4. `make e2e`
  5. `FACTORYOS_RUN_RESTORE_TEST=1 make e2e`
  6. `make demo-tour`
- Run failure and recovery drills from [docs/operations.md](./docs/operations.md): stop and restart TimescaleDB, Mosquitto, each EdgeX service, and Node-RED while the simulator runs, and record the observed recovery times.
- Verify EdgeX Application Service store-and-forward across an app-service restart while the broker is down.

**Exit gate**
- Every deviation is accepted or has a scheduled rework item.
- The release gate and recovery drills pass on a clean checkout, with results recorded in the release notes.

## Phase B — Automated browser and accessibility testing

**Work**
- Add browser end-to-end tests (headless Chromium over the DevTools protocol, reusing `scripts/screenshots.mjs` plumbing). Cover sign-in, every page's loading/empty/stale/error/permission-denied states, command confirmation and the tracker, alarm acknowledge/resolve, and Simple ↔ Flow round trips.
- Run an accessibility audit (keyboard-only operation of the flow canvas, focus order, contrast, screen-reader labels, and the 200 % zoom/tablet layout). Fix issues in place.
- Add dashboard JavaScript linting (ESLint, pinned) to `make test-all`.

**Exit gate**
- Browser tests run in CI against `make demo`. There are no critical accessibility findings, and lint is clean.

## Phase C — Observability and capacity

**Work**
- Expose Prometheus metrics: ingest rate/lag/rejections, deferred-queue depth, alarm transitions, automation executions by status, command latency (ACK and completion), SSE client count, and DB pool usage. Scrape them only from the internal network.
- Add load tests with configurable machine count and interval. Find the sustained ingest rate and SSE fan-out limit, and set resource limits and queue bounds from the measurements.
- Document retention and compression sizing per sample rate.

**Exit gate**
- Capacity numbers are documented with the test harness. Alerts are defined for queue saturation, export staleness, and executor failure rates.

## Phase D — Security hardening for shared deployments

**Work**
- Enable MQTT TLS between services, and run EdgeX secure mode with its secret store; keep simulator-only ACLs.
- Integrate an external secret source (Docker secrets or a vault) in place of `.env` for production profiles.
- Add optional OIDC sign-in mapped to FactoryOS roles; local accounts stay as break-glass.
- Run a threat-model review and an external dependency/image vulnerability scan in CI. Pin image digests.

**Exit gate**
- The production profile starts with no plaintext secrets in Compose environment variables, and security review findings are closed or accepted.

## Phase E — Product extensions (simulation scope)

**Work**
- Add a configurable factory model (machine count, areas, sensors) with migration-safe registry updates. Generate EdgeX provisioning from the same configuration.
- Add shift calendar configuration in the UI, plus OEE (availability × performance × quality) from existing counters with documented semantics.
- Add notification channels (email/webhook) as allowlisted automation actions, with rate limits and an audit trail.
- Add a rule template library and rule import/export, validated against `automation-rule.schema.json`.

**Exit gate**
- Each extension ships with contract updates, API docs, tests, and demo-scenario coverage.

## Cross-phase dependencies

- Phase A precedes all others; it fixes the requirements baseline.
- Phase B depends on Phase A's accepted dashboard technology decision (D1/D2).
- Phase C informs the resource limits used by Phase D's production profile.
- Phase D precedes any deployment shared beyond a single trusted host.
- Phase E items depend on Phases A–C. Notification channels (E) depend on the secret handling from Phase D.
