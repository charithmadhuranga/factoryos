# FactoryOS Dashboard Design

## 1. Product intent

The FactoryOS dashboard is an operator-facing monitoring and simulation console. It prioritizes situational awareness, alarm response, and transparent simulator control. It is not a safety-rated SCADA interface and must always identify machine controls and automation as simulator-only.

### UX principles

- **Operational clarity:** show what is happening, where, how severe it is, and when the data was last seen.
- **Freshness is part of the value:** all live values and statuses expose timestamp/quality; stale data is never styled as healthy.
- **Safe actions:** explain scope and expected effect, require confirmation for consequential simulator actions, and show request/acknowledgement/completion separately.
- **Progressive complexity:** simple automation mode is approachable; flow mode exposes explicit event wiring without changing runtime semantics.
- **Accessible status:** do not rely on color alone. Support keyboard navigation, visible focus, semantic labels, and readable contrast.
- **Consistent failure behavior:** never show success-shaped fallbacks when the API, broker, or data source is unavailable.

> **Implementation note (1.0):** the dashboard is implemented as a CSP-strict single-page app (`dashboard/`) using Server-Sent Events for realtime updates instead of FlowFuse Dashboard 2.0 and Socket.IO. See SPEC §13 (D1, D2) — pending maintainer decision. The page structure, states, and interaction rules in this document are implemented as written.

## 2. App shell and navigation

- Persistent left navigation on desktop; collapsible drawer on tablet. Header contains page title, selected factory/area context if applicable, global connection/freshness indicator, active alarm count, and signed-in user menu.
- Keep navigation grouped: **Monitor** (Overview, Machine Monitoring, Live Telemetry), **Analyze** (Historical Analytics, Energy, Production), **Respond** (Alarms, Maintenance, Automation), **Configure** (Devices, System Health, Users).
- Mark inaccessible routes as unavailable or omit them according to role; direct URL/API access must still be rejected server-side.
- Show a persistent banner when the instance is in simulation/demo mode. Never imply connection to real machinery.
- On loss of live connection, retain historical content only with a visible stale/offline label and timestamp; do not animate stale values as live.

## 3. Shared interaction and visual patterns

### Status and data freshness

Every live data card includes value, unit, quality/status, and last-updated time. Define a per-data-source staleness threshold; use the 30-second machine liveness default from the spec unless configured otherwise. Distinguish:

- **Healthy/current:** value and update time are current.
- **Stale:** last value remains visible, labeled stale with age; no healthy styling.
- **Bad/uncertain quality:** value is identified as bad/uncertain and excluded from normal aggregates unless explicitly requested.
- **Unavailable:** show unavailable, not zero or an invented value.

### Common page states

- **Loading:** stable skeleton or progress indication; preserve the page structure.
- **Empty:** explain why there is no data and offer a relevant filter reset or setup action.
- **Error:** concise error and retry action; preserve user filters when retrying.
- **Permission denied:** explain lack of access without exposing protected data.
- **No connection/stale:** persistent, accessible status with last successful update.

### Tables, charts, and filters

- Filters are server-validated and reflected in an understandable summary. Time range is explicit and bounded.
- Tables provide loading/empty/error states, stable sorting, and pagination for potentially large history.
- Charts label axes, units, selected period, and aggregation. Tooltips include exact timestamp, value, and quality. Provide a textual/table alternative for key metrics.
- Avoid plotting bad-quality points as normal readings; visually mark gaps.

## 4. Page definitions

### 4.1 Overview

Purpose: answer “is the simulated factory healthy and what needs attention?”

- KPI cards: machines online, active alarms by severity, production today, and energy today.
- Machine/area status grid with state, freshness, and highest active alarm.
- Recent alarm and event feed with links to the relevant machine/alarm.
- KPI timestamps and partial-data states; do not report missing production/energy data as zero.

### 4.2 Machine Monitoring

- Machine/area selector; identify machine ID, display name, type, and current state.
- Current sensor values with units, quality, freshness, and configured warning/critical bands.
- Temperature/vibration (or selected sensor) trend, RPM/load where applicable, operating hours, recent alarms/events.
- Simulator controls are permission-gated. Show confirmation, pending command ID, ACK, final completion/failure, and timeout/unknown outcome. Disable duplicate submissions while a request is pending.
- A timeout is not a failure or success unless a correlated result arrives; show an explicit unknown/pending-resolution state.

### 4.3 Live Telemetry

- Cross-machine stream with machine/sensor filters and pause/resume of rendering (not data collection).
- Clearly identify event time versus receive time when displayed; show quality and data age.
- Bound client-side buffering and allow export only through authorized, bounded server endpoints.

### 4.4 Historical Analytics

- Time-range, machine, sensor, and quality filters.
- Trend chart and min/average/max/sample-count summaries from server aggregates.
- State timezone used for display; store/query UTC. Reject excessive ranges or unsupported group intervals with a clear message.

### 4.5 Alarm Management

- Active alarms sorted by severity and age; filters for machine, severity, type, and status.
- Show observed value, configured threshold, triggered time, source freshness, acknowledgement identity/time, and transition history.
- Acknowledge and authorized resolve actions require confirmation and are audited. Acknowledgement must not visually imply resolution.
- Threshold/hysteresis/cooldown editor shows units, validation bounds, and the effective configuration.

### 4.6 Energy Monitoring

- kW, cumulative/delta kWh, voltage, current, and power factor with units and selected period.
- Area/machine comparison and time series; call out unavailable or stale power-meter values.
- Explain whether values are cumulative meter readings or computed deltas.

### 4.7 Production Monitoring

- Units, good units, scrap, downtime, utilization, line/shift summaries.
- Show source and reporting interval; handle partial shifts and missing records explicitly.

### 4.8 Maintenance

- Machine fault/event timeline and maintenance records.
- Create/update forms validate required fields and dates; mutation permissions are enforced server-side and actions audited.
- Distinguish planned, in-progress, and completed maintenance records.

### 4.9 Automation

The Automation page has a **Rules** list and a rule editor with **Simple** and **Flow** modes.

#### Rules list

- Search/filter by status, trigger type, owner, and last result.
- Each row shows name, enabled/draft/invalid status, trigger summary, action summary, last execution time/result, version, and owner.
- Actions: create, edit, duplicate, test/dry-run, enable/disable, inspect execution history. Permissions and confirmation apply to each operation.
- Surface failing rules and executor health; do not hide repeated failures behind a healthy enabled badge.

#### Simple mode (IFTTT-style)

Present a guided form:

1. **When:** select event source and scope (telemetry threshold, machine state, alarm transition, or offline).
2. **If:** optional conditions using supported fields/operators and units; include duration/debounce and cooldown when relevant.
3. **Then:** select one or more allowlisted actions, with validated parameters.
4. **Review:** human-readable “When … and … then …” summary, machine scope, permission/safety warning, and test option.

Inline validation explains missing or incompatible fields. Templates may prefill a rule but do not enable it. If the definition uses a capability unavailable in simple mode, direct the user to Flow mode without altering the definition.

#### Flow mode

- Canvas shows typed **Trigger**, **Condition/Filter**, **Delay/Debounce**, and **Action** nodes and explicit directed connections.
- Side panel edits the selected node's configuration; node labels summarize configuration and show errors inline.
- Provide zoom, pan, fit-to-view, selection, connect/disconnect, and deletion. Keyboard-accessible controls and a node-list/navigation alternative are required.
- Highlight disconnected, invalid, unreachable, and cyclic paths. Reject unsupported cycles at save/enable time; the runtime must also enforce a maximum execution depth.
- Provide a minimap or overview when the canvas exceeds the viewport. Keep save/test/enable controls outside the canvas.

#### Shared rule lifecycle

- Draft → validated → enabled/paused → disabled/archived. Saving a draft never changes the active version.
- Both editors use the same versioned declarative definition. Switching modes preserves all supported content. Complex flow-only rules remain flow-only.
- Validate trigger, condition, node connections, permissions, action parameters, rate/concurrency limits, and loop policy before enabling.
- Dry-run displays matched/skipped steps and a simulated result without sending commands or mutating operational state.
- Enabling a command-capable rule requires an explicit confirmation that the scope is simulator-only.
- Execution history shows triggering event/correlation ID, rule version, each action result, duration, and safe error detail. Do not render secrets or internal stack traces.

### 4.10 Device Management

- EdgeX device/service health, provisioning identity mapping, profile name, and last event.
- Configuration edits restricted to authorized engineers/admins and validated against the pinned EdgeX version.
- Clearly separate EdgeX health from simulator and application health.

### 4.11 System Health

- Components: broker, EdgeX services, normalized export, Node-RED, database, simulator, and automation executor.
- For each component show health state, last successful check, dependency/reason, and whether status is stale.
- Separate readiness from liveness. Display degraded state if optional dependencies fail; do not infer service health solely from container status.

### 4.12 User Management

- Admin-only user/role/status management and audit viewer.
- Never display password hashes, session tokens, or session contents.
- Role changes and deactivation are audited. Re-check authorization on existing socket connections after role/session changes.

## 5. Responsive and accessibility behavior

- Primary target: desktop operator console; support tablet widths without horizontal page overflow. At narrow widths, stack cards and make tables horizontally navigable with persistent row identifiers.
- All controls work by keyboard, have accessible names, and expose disabled/pending/error states to assistive technology.
- Use semantic headings and landmarks. Charts expose textual summaries or data tables.
- Color is supplementary: pair severity/state colors with labels/icons/patterns and ensure contrast.
- Respect reduced-motion preferences; do not use animation as the sole signal for alarms or data updates.

## 6. API and realtime UX contract

- API responses distinguish validation, authorization, not-found, conflict, dependency-unavailable, and server errors.
- Realtime updates include event identity, timestamp, and schema version. Client reconnect triggers an explicit resync; it must not assume missed events were delivered.
- Mutations return a request/correlation ID and an accepted/pending result when work is asynchronous. Final outcomes arrive via authenticated API/socket and are persisted for later retrieval.
- Client filters and pagination are never authorization controls; server handlers enforce access and query limits.

## 7. Design acceptance checklist

- Every page has loading, empty, error, stale/unavailable, and permission-denied behavior.
- Live telemetry exposes units, quality, timestamp, and machine identity.
- Alarm acknowledge is distinct from resolve.
- Machine commands show pending, ACK, result, and timeout/unknown distinctly.
- Simple rules can be opened in Flow mode without loss; flow-only rules remain explicit.
- Dry-run does not execute simulator commands or mutate state.
- Unauthorized API and socket access fail regardless of hidden/disabled UI controls.
- Dashboard remains usable with keyboard and at desktop/tablet widths.
