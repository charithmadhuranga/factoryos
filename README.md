<p align="center">
  <img src="./assets/factoryos-logo.svg" alt="FactoryOS" width="300">
</p>

<h1 align="center">FactoryOS</h1>

<p align="center">
  <strong>An industrial edge monitoring and automation platform, with a built-in factory simulator and an ESP32 device simulator.</strong><br>
  Telemetry flows from MQTT through EdgeX Foundry into a Node-RED application runtime, TimescaleDB, and an authenticated operator dashboard.
</p>

<p align="center">
  <a href="./SPEC.md"><img alt="Simulation only" src="https://img.shields.io/badge/scope-simulation--only-d97706?style=for-the-badge"></a>
  <a href="https://docs.edgexfoundry.org/4.0/"><img alt="EdgeX Foundry 4.0.2" src="https://img.shields.io/badge/EdgeX_Foundry-4.0.2-1683FF?style=for-the-badge"></a>
  <a href="https://nodered.org/"><img alt="Node-RED 4.0.9" src="https://img.shields.io/badge/Node--RED-4.0.9-8F0000?style=for-the-badge&logo=nodered&logoColor=white"></a>
  <a href="https://www.timescale.com/"><img alt="TimescaleDB 2.17" src="https://img.shields.io/badge/TimescaleDB-2.17-FDB515?style=for-the-badge"></a>
  <a href="https://docs.docker.com/compose/"><img alt="Docker Compose" src="https://img.shields.io/badge/Docker-Compose-2496ED?style=for-the-badge&logo=docker&logoColor=white"></a>
</p>
<p align="center">
  <a href="https://mosquitto.org/"><img alt="Eclipse Mosquitto 2.0" src="https://img.shields.io/badge/MQTT-Mosquitto_2.0-3C5280?style=for-the-badge&logo=eclipsemosquitto&logoColor=white"></a>
  <a href="./simulator"><img alt="Python 3.12 simulator" src="https://img.shields.io/badge/Simulator-Python_3.12-3776AB?style=for-the-badge&logo=python&logoColor=white"></a>
  <a href="./examples/esp32-factoryos-node"><img alt="ESP32 device simulator" src="https://img.shields.io/badge/Device-ESP32-E7352C?style=for-the-badge&logo=espressif&logoColor=white"></a>
  <a href="https://platformio.org/"><img alt="PlatformIO and Arduino" src="https://img.shields.io/badge/PlatformIO-Arduino-F5822A?style=for-the-badge&logo=platformio&logoColor=white"></a>
  <a href="./contracts/v1"><img alt="Versioned contracts v1" src="https://img.shields.io/badge/contracts-v1_JSON_Schema-6E56CF?style=for-the-badge"></a>
</p>

> [!WARNING]
> **FactoryOS is a simulation and demonstration system, not a safety-rated SCADA system.**
> Never connect it to real industrial equipment. Every command and automation action is simulator-only.

![FactoryOS overview dashboard](./docs/screenshots/dashboard-overview.png)

## Contents

- [What it does](#what-it-does)
- [Quick start](#quick-start)
- [Demonstration scenarios](#demonstration-scenarios)
- [ESP32 device simulator](#esp32-device-simulator)
- [Screenshots](#screenshots)
- [Architecture](#architecture)
- [Operating FactoryOS](#operating-factoryos)
- [Testing](#testing)
- [Safety and security](#safety-and-security)
- [Documentation](#documentation)
- [Repository map](#repository-map)

## What it does

| Capability | Details |
|---|---|
| **Live monitoring** | Ten simulated machines: state, freshness, and sensor gauges with alarm limits. Realtime updates over Server-Sent Events. |
| **Hardware-in-the-loop demo** | An ESP32 board can take over any of the machines (default M001) and simulate its sensors and actuators over MQTT, with the same contracts, EdgeX path, commands, and a simulated local E-stop button |
| **Analytics** | Historical trends from TimescaleDB with bounded aggregation, min/max bands, quality filtering, and CSV export |
| **Energy and production** | Power-meter kW/kWh with gaps excluded (not zero-filled); hourly part counts, yield, and utilization by machine and shift |
| **Alarms** | Threshold alarms with hysteresis and cooldown, data-quality, stale-data, and fault alarms; acknowledge/resolve lifecycle with an append-only history |
| **Simulator commands** | START / STOP / RESET_FAULT and factory profiles, tracked through *recorded → published → acknowledged → result*, whether the Python simulator or the ESP32 answers. An ACK is never reported as completion. |
| **Automation** | Server-side rules authored in a **Simple** (When → If → For → Then) or **Flow** (node canvas) editor, with validation, dry run, versioning, confirmation for command-capable rules, rate limits, and loop prevention |
| **EdgeX operations** | Device provisioning joined with live EdgeX core-metadata; lock/unlock devices; ping each EdgeX service |
| **Administration** | Users and roles (Administrator, Engineer, Operator) enforced on every API request, stream, and automation run; audit log; maintenance work orders |
| **Operations** | Health checks of real dependencies, backup/restore, a TLS production overlay, and JSON logs |

## Quick start

**Requirements:** Docker Engine with the Compose plugin (v2.24+), GNU Make, Python 3.12+, and `curl`. `make screenshots` also needs Node.js 22+ and Chromium.

```sh
make demo
```

`make demo` does the following:

1. Generates a private `.env` with unique secrets (`make bootstrap`).
2. Builds the FactoryOS images.
3. Starts the full stack with the simulator.
4. Waits for every health check, then prints the platform status and the sign-in details.

The first start takes a few minutes while images download and TimescaleDB initialises.

| URL | What | Sign in |
|---|---|---|
| <http://127.0.0.1:8080> | Operator dashboard | `make credentials`: Administrator, Engineer, and Operator logins generated for this machine |
| <http://127.0.0.1:1880> | Node-RED flow editor (loopback only) | Shown by `make credentials`. Separate from dashboard users by design |

Then run the guided tour:

```sh
make demo-tour
```

Stop with `make down` (data is kept). `make clean CONFIRM=yes` deletes all volumes.

Have an ESP32 dev board? Put your Wi-Fi details in `.env` and run `make esp32-demo`: the board takes over machine M001 ([details](#esp32-device-simulator)).

## Demonstration scenarios

The simulator is part of the platform: it is the test and demonstration data source. Scenarios drive it **through the same authenticated API the dashboard uses**, so they exercise the full path (API → MQTT → simulator → EdgeX → Node-RED → database → stream).

```sh
make demo-list                          # list scenarios
make demo-scenario SCENARIO=overheating # run one
make demo-tour                          # run the guided sequence
make demo-reset                         # back to normal, restart stopped machines
```

| Scenario | What you see |
|---|---|
| `status` | Machines, alarms, production, energy, and dependency health |
| `commands` | STOP/START with ACK vs completion tracking; a rejected command (`INVALID_STATE`) reported as **FAILED** |
| `overheating` | Temperatures cross warning and critical limits; alarms open, are acknowledged, and resolve on recovery |
| `vibration` | Vibration rises until a machine trips to FAULT. The operator resets and restarts it, and a corrective work order is opened |
| `sensor` | Sensors report BAD quality; data-quality alarms open and thresholds are not evaluated on untrusted data |
| `estop` | Factory-wide emergency stop and restart |
| `automation` | A rule is created, validated, dry-run, refused publishing until the simulator scope is confirmed (HTTP 428), then fires: it notifies and stops the machine |
| `rbac` | An Operator is refused profile changes, analytics, automation, and user management by the API (HTTP 403) |
| `reset` | Normal profile; stopped and faulted machines restarted |

Profiles can also be switched from **Overview → Simulator scenario**, and machines controlled from **Machines**.

## ESP32 device simulator

[`examples/esp32-factoryos-node`](./examples/esp32-factoryos-node) is PlatformIO/Arduino firmware that makes an ESP32 dev board simulate one or more registered machines (default M001) over MQTT. It uses the same contract as the bundled simulator, and its data goes through EdgeX to the dashboard. The board's BOOT button is a simulated local E-stop and its LED shows machine status. It is still a simulator: no pin drives external equipment.

```sh
# in .env: ESP32_WIFI_SSID=… and ESP32_WIFI_PASSWORD=…
make esp32-demo          # stack with the device listener → flash → serial monitor
make esp32-stack-down    # hand the machine back to the bundled simulator
```

| | |
|---|---|
| **The board's serial log** (`make esp32-monitor`), captured live by `make esp32-log-snapshot`: boot, saved state restored, Wi-Fi, NTP, MQTT, then a BOOT-button E-stop and recovery commands from the dashboard. The E-stop happened before the clock synced, so its event waited until timestamps were correct.<br>![ESP32 serial log](./docs/screenshots/esp32-serial-log.svg) | **M001 served by the ESP32:** live gauges, the E-stop and recovery in the command history and events, and the overheating profile applied to the board like any simulated machine<br>![ESP32 machine on the dashboard](./docs/screenshots/dashboard-esp32-machine.png) |

The opt-in overlay `compose.esp32.yaml` opens a device-only MQTT listener (port 1884, account `factoryos_device`, ACL-restricted to raw simulator topics). It is plain MQTT, so use it only on a trusted network. See the [example README](./examples/esp32-factoryos-node/README.md) for all `make esp32-*` targets, configuration, and troubleshooting.

## Screenshots

These are captured by `make screenshots` from a running stack in the **overheating** profile, with machine M001 served by an ESP32 board (`make esp32-stack-up`).

### Operator dashboard

| | |
|---|---|
| **Machine detail:** live gauges, 15-minute trend, simulator controls with the command tracker, command history, and events<br>![Machine detail](./docs/screenshots/dashboard-machine-detail.png) | **Alarms:** unacknowledged first, then by severity; acknowledge and resolve with notes<br>![Alarms](./docs/screenshots/dashboard-alarms.png) |
| **Analytics:** historical trends with alarm thresholds, quality filter, and CSV export<br>![Analytics](./docs/screenshots/dashboard-analytics.png) | **Live telemetry:** realtime readings with quality, event time, and receive time<br>![Live telemetry](./docs/screenshots/dashboard-live-telemetry.png) |
| **Energy:** active power with min/max bands; kWh per interval; gaps excluded<br>![Energy](./docs/screenshots/dashboard-energy.png) | **Production:** good vs scrap, shifts, and hourly records (current hour flagged partial)<br>![Production](./docs/screenshots/dashboard-production.png) |
| **Automation (Simple mode):** When → And if → For → Then, with safeguards<br>![Automation simple editor](./docs/screenshots/dashboard-automation-simple.png) | **Automation (Flow mode):** the same rule as a node graph, with an inspector and keyboard-accessible node list<br>![Automation flow editor](./docs/screenshots/dashboard-automation-flow.png) |
| **Devices (EdgeX):** provisioning joined with live core-metadata; lock/unlock<br>![Devices](./docs/screenshots/dashboard-devices-edgex.png) | **System health:** dependency checks, heartbeats, and data freshness, not container status<br>![System health](./docs/screenshots/dashboard-system-health.png) |
| **Maintenance:** work orders and a 7-day machine timeline<br>![Maintenance](./docs/screenshots/dashboard-maintenance.png) | **Roles:** the permission matrix enforced by the API<br>![Roles](./docs/screenshots/dashboard-roles.png) |

More: [alarm thresholds](./docs/screenshots/dashboard-alarm-thresholds.png) · [automation rules](./docs/screenshots/dashboard-automation-rules.png) · [sign-in](./docs/screenshots/login.png)

### Node-RED application flows

The application runtime is a versioned Node-RED project: the flows are generated from [`nodered/scripts/generate-flows.js`](./nodered/scripts/generate-flows.js). The FactoryOS nodes are thin wrappers over the unit-tested library in [`nodered/lib`](./nodered/lib), and each node's status shows live counters.

| | |
|---|---|
| **1 · Telemetry ingestion:** schema validation, idempotent persistence, rejections<br>![Telemetry ingestion flow](./docs/screenshots/nodered-1-1-telemetry-ingestion.png) | **2 · Alarm engine:** threshold, quality, stale, and fault alarms<br>![Alarm engine flow](./docs/screenshots/nodered-2-2-alarm-engine.png) |
| **3 · Commands and machine state:** simulator-only control path with correlated results<br>![Commands flow](./docs/screenshots/nodered-3-3-commands-and-machine-state.png) | **4 · Automation runtime:** allowlisted, rate-limited, loop-protected executor<br>![Automation flow](./docs/screenshots/nodered-4-4-automation-runtime.png) |
| **5 · Health and heartbeats:** dependency checks published to MQTT<br>![Health flow](./docs/screenshots/nodered-5-5-health-and-heartbeats.png) | **6 · API and scheduled jobs:** `/api/v1`, the realtime stream, production rollups, housekeeping<br>![API flow](./docs/screenshots/nodered-6-6-api-and-scheduled-jobs.png) |

## Architecture

```mermaid
flowchart LR
    SIM["Factory simulator<br/>10 machines · profiles"] -->|"raw telemetry · QoS 1"| MQTT["Mosquitto<br/>per-client ACLs"]
    ESP["ESP32 device simulator<br/>ESP32_MACHINES · BOOT = E-stop<br/>(opt-in overlay)"] -->|"device listener :1884<br/>raw telemetry · results"| MQTT
    MQTT -->|"commands · profiles"| ESP
    MQTT --> IN["Ingress adapter"] --> DM["EdgeX device-mqtt"] --> CD["EdgeX core-data"]
    CD --> APP["EdgeX app-service<br/>store-and-forward"] --> NORM["Normalizer<br/>contract validation"]
    NORM -->|"factory/telemetry/{id}"| MQTT
    MQTT --> NR["Node-RED runtime<br/>ingest · alarms · commands<br/>automation · health · API"]
    NR -->|"simulator-only commands"| MQTT
    NR <--> DB[("TimescaleDB<br/>telemetry hypertable<br/>+ relational data")]
    NR -->|"/api/v1 + SSE stream"| NGX["Nginx<br/>static dashboard · CSP · TLS"]
    NGX --> UI["Browser dashboard"]
    CD --> EDB[("EdgeX Postgres")]
```

- **Contracts are versioned** ([`contracts/v1`](./contracts/v1)): telemetry, machine state, command and command result, alarms, health, and automation rules. Adapters validate them at each boundary.
- **The browser never touches MQTT or a database.** Every write goes through authenticated, CSRF-protected, permission-checked handlers.
- **QoS 1 means at-least-once delivery.** Ingestion, alarm transitions, command results, and automation executions are idempotent by event ID.
- **Only Nginx is exposed.** The `backend` network is internal. The Node-RED editor is published on loopback for local development and removed in production. The opt-in ESP32 overlay adds a device-only MQTT listener, restricted to the raw simulator topics.
- **One source per machine.** With the ESP32 overlay on, the Python simulator skips `ESP32_MACHINES`, so every machine still has exactly one data source and factory commands get one result per machine.

## Operating FactoryOS

| Task | Command |
|---|---|
| Start / stop / restart | `make up` · `make down` · `make restart` |
| Status and readiness | `make status` |
| Logs | `make logs SERVICE=nodered` |
| Database migrations (also run on start) | `make migrate` |
| Backup / restore | `make backup` · `make restore BACKUP=backups/<file>.dump CONFIRM=yes` |
| Run without the simulator | Set `COMPOSE_PROFILES=` in `.env`, then `make up` |
| Production overlay (TLS, secure cookies, no editor port, no demo users) | `make prod-config` · `make prod-up` |
| Upgrade an existing `.env` with new settings | `make bootstrap-upgrade` |

See the [operations runbook](./docs/operations.md) for upgrades, production hardening, failure behaviour, and recovery, and [troubleshooting](./docs/troubleshooting.md) for common symptoms.

## Testing

```sh
python3 -m venv .venv && .venv/bin/python -m pip install -r requirements-dev.txt
make test-all      # Python contract/config/simulator/bridge tests + Node-RED runtime tests and flow check
```

Against a running stack (`make demo`):

```sh
make smoke         # landing page, API auth boundary, CSP, broker ACLs, editor authentication
make e2e           # end-to-end API tests: auth, CSRF, RBAC, command lifecycle, automation, EdgeX health
FACTORYOS_RUN_RESTORE_TEST=1 make e2e   # also a backup → restore round trip (destructive)
make sql-check     # PREPAREs every runtime SQL statement against the migrated schema
make esp32-test    # ESP32 firmware: host unit tests + its messages validated against contracts/v1
make demo-tour     # the scenarios above, with assertions
```

Focused broker integration tests start an isolated Mosquitto: `make test-mqtt`, `make test-simulator-mqtt`, `make test-edgex-bridge`.

## Safety and security

- **Simulation only.** No PLC, fieldbus, or actuator integration exists. Commands reach only the simulator, over ACL-restricted topics.
- **Authentication and authorization.**
  - Sessions are HttpOnly cookies, and only a SHA-256 of each token is stored.
  - Every non-GET request needs a CSRF token and a same-origin check.
  - Roles are re-read on every request, and permissions are checked again at each automation execution.
- **Automation is not arbitrary code.**
  - Rules use a validated, versioned schema with allowlisted triggers, conditions, and actions.
  - Command-capable rules require explicit confirmation of the simulator-only scope.
- **Secrets.**
  - `.env.example` holds no values; `make bootstrap` generates unique ones.
  - Logs redact secrets by key name.
  - Dashboard logins live in `.demo-credentials` (mode 0600, git-ignored).
- **Browser hardening.** Strict CSP (`script-src 'self'; style-src 'self'`, no inline code), `X-Frame-Options: DENY`, and HSTS in the TLS overlay.
- **Exposure.** Only Nginx publishes ports; data services and EdgeX are on an internal network. The opt-in ESP32 overlay also publishes a device-only MQTT listener (plain MQTT, for a trusted demo network).
- **Operator trust.** Docker administrators can read container environment variables, so treat host access as privileged. Shared deployments should use the [production overlay](./docs/operations.md#production-overlay). [PLAN.md](./PLAN.md) lists further hardening (MQTT TLS, EdgeX secure mode, external secrets, OIDC).

## Documentation

| Document | Purpose |
|---|---|
| [SPEC.md](./SPEC.md) | Requirements, architecture boundaries, contracts, acceptance criteria, and recorded implementation deviations |
| [DESIGN.md](./DESIGN.md) | Dashboard pages, interactions, and UI states |
| [PLAN.md](./PLAN.md) | Forward delivery plan and exit gates |
| [docs/api.md](./docs/api.md) | HTTP API and realtime stream reference |
| [docs/automation.md](./docs/automation.md) | Authoring rules, lifecycle, and safeguards |
| [docs/operations.md](./docs/operations.md) | Runbook: install, upgrade, production, backup/restore, failure behaviour |
| [docs/troubleshooting.md](./docs/troubleshooting.md) | Symptoms and fixes |
| [AGENTS.md](./AGENTS.md) · [SKILL.md](./SKILL.md) | Contributor rules and engineering workflow |

## Repository map

| Path | Responsibility |
|---|---|
| `compose.yaml`, `compose.prod.yaml`, `compose.esp32.yaml` | Stack definition (networks, health checks, pinned images), the TLS production overlay, and the opt-in ESP32 device listener overlay |
| `Makefile` | Demo, operations, and test entry points (`make help`) |
| `simulator/` | Ten-machine Python simulator: profiles, persisted state, command handling |
| `examples/esp32-factoryos-node/` | ESP32 (PlatformIO/Arduino) firmware that simulates selected machines over MQTT |
| `contracts/v1/` | Versioned JSON Schemas for MQTT events and automation rules |
| `edgex/` | EdgeX device profile and provisioning, and the ingress/normalizer adapters |
| `mosquitto/config/` | Broker authentication, persistence, and topic ACLs |
| `database/` | Versioned, checksummed migrations and the migration runner |
| `nodered/` | Application runtime: `lib/` (business logic), `nodes/` (Node-RED nodes), generated `flows.json`, tests |
| `dashboard/` | Static, build-free dashboard (ES modules, strict CSP) |
| `nginx/` | Reverse proxy, security headers, TLS configuration |
| `scripts/` | Bootstrap, demo scenarios, smoke tests, SQL check, backup/restore, screenshots |
| `docs/` | API, automation, operations, troubleshooting, screenshots |
| `tests/` | Python unit, contract, configuration, integration, and end-to-end tests |
