<p align="center">
  <img src="./assets/factoryos-logo.svg" alt="FactoryOS" width="300">
</p>

<h1 align="center">FactoryOS</h1>

<p align="center">
  <strong>A simulation-first industrial edge monitoring platform.</strong><br>
  Explore machine telemetry through MQTT and EdgeX Foundry, with a clear path to an authenticated operator dashboard.
</p>

<p align="center">
  <a href="./SPEC.md"><img alt="Simulation only" src="https://img.shields.io/badge/scope-simulation--only-d97706?style=for-the-badge"></a>
  <a href="https://www.python.org/"><img alt="Python 3.12" src="https://img.shields.io/badge/python-3.12-3776AB?style=for-the-badge&logo=python&logoColor=white"></a>
  <a href="https://docs.edgexfoundry.org/4.0/"><img alt="EdgeX Foundry 4.0.2" src="https://img.shields.io/badge/EdgeX_Foundry-4.0.2-1683FF?style=for-the-badge"></a>
  <a href="https://docs.docker.com/compose/"><img alt="Docker Compose" src="https://img.shields.io/badge/Docker-Compose-2496ED?style=for-the-badge&logo=docker&logoColor=white"></a>
</p>

> [!WARNING]
> **FactoryOS is a simulator and demonstration system—not a safety-rated SCADA system.**
> Never connect it to real industrial equipment. Commands and automation are simulator-only.

## Overview

FactoryOS demonstrates an industrial telemetry path from ten simulated machines, through MQTT and EdgeX Foundry, toward application processing and an operator dashboard. It is being built phase by phase; the current delivery includes local infrastructure, the simulator, versioned message contracts, and EdgeX ingestion/export configuration with explicit telemetry adapters.

### Architecture

```mermaid
flowchart LR
    SIM["10-machine simulator"] -->|"Raw telemetry · QoS 1"| MQTT["FactoryOS MQTT broker"]
    MQTT --> IN["Validated ingress adapter"]
    IN --> DM["EdgeX MQTT Device Service"]
    DM --> CD["EdgeX Core Data"]
    CD --> APP["EdgeX Application Service"]
    APP --> NORM["Validated EdgeX normalizer"]
    NORM -->|"FactoryOS telemetry contract"| MQTT
    MQTT --> NR["Node-RED application processing<br/>(planned)"]
    NR --> DB["TimescaleDB application data<br/>(planned)"]
    DB --> UI["Authenticated dashboard<br/>(planned)"]
    CD --> EDB["EdgeX PostgreSQL"]

    classDef implemented fill:#e6fffa,stroke:#0f766e,color:#134e4a
    classDef planned fill:#f1f5f9,stroke:#64748b,color:#334155,stroke-dasharray:5 5
    class SIM,MQTT,IN,DM,CD,APP,NORM,EDB implemented
    class NR,DB,UI planned
```

The adapters preserve the public FactoryOS telemetry schema while translating to and from the MQTT Device Service and EdgeX Application Service message shapes. EdgeX's internal persistence remains separate from the FactoryOS application database.

## Current delivery

| Area | Status |
|---|---|
| Local infrastructure | Mosquitto, TimescaleDB, authenticated Node-RED editor, and localhost-only Nginx |
| Simulator | Ten machines, deterministic profiles, persisted state, telemetry, heartbeats, and correlated command results |
| Contracts and database | Versioned MQTT schemas and initial PostgreSQL/TimescaleDB migrations |
| EdgeX integration | 4.0.2 service configuration, device profile/provisioning, ACL-scoped MQTT adapters, and broker-level integration tests |
| Application and dashboard | Planned: authenticated APIs, Node-RED ingestion, operator pages, alarms, and automation |

The EdgeX adapters have been tested against a live MQTT broker. Building the bridge images and validating the complete EdgeX container-to-container path remain outstanding; Docker image downloads were blocked by registry CDN DNS resolution in the current environment.

## Quick start

### Requirements

- Docker Engine with the Compose plugin
- Python 3.12+
- GNU Make
- `curl`

### Start locally

```sh
make bootstrap
make smoke
```

`make bootstrap` creates a private `.env` and `.nodered-admin-password` for local development. The Node-RED editor demo login is `admin` / `admin`; keep the service bound to loopback and never reuse these credentials in a shared or production deployment. `make smoke` validates Compose, starts the services, applies database migrations, and checks local health and authentication boundaries.

After startup:

- Nginx landing page: <http://127.0.0.1:8080>
- Node-RED editor: <http://127.0.0.1:1880> (local demo login: `admin` / `admin`)
- No FactoryOS dashboard is available yet.

Useful lifecycle commands:

```sh
make config       # Validate Compose configuration
make up           # Start services
make migrate      # Apply application database migrations
make down         # Stop services; preserve named volumes
make help         # List all available Make targets
```

To intentionally remove local database and broker data, use `docker compose down -v`. This deletes persistent state.

## Development and tests

Install the pinned developer dependencies, then run the standard suite:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
make test
```

The suite covers message contracts, simulator behavior and persistence, bootstrap secret handling, Compose and ACL configuration, EdgeX adapter mapping, Node-RED settings, and database migration invariants.

Live integration targets start and remove an isolated MQTT broker:

```sh
make test-mqtt MOSQUITTO_TEST_IMAGE=eclipse-mosquitto:2
make test-simulator-mqtt MOSQUITTO_TEST_IMAGE=eclipse-mosquitto:2
make test-edgex-bridge MOSQUITTO_TEST_IMAGE=eclipse-mosquitto:2
```

`make integration` runs the full Compose smoke suite. It requires the Docker images to be available and leaves the stack running; stop it with `make down`.

## Telemetry flow and MQTT topics

| Topic | Producer | Purpose |
|---|---|---|
| `factory/simulator/machine/{machine_id}/telemetry` | Simulator | Versioned raw telemetry |
| `factory/edgex/incoming/{device_id}/telemetry` | Ingress adapter | MQTT Device Service input |
| `factory/edgex/export` | EdgeX Application Service | Serialized Core Data event |
| `factory/telemetry/{machine_id}` | EdgeX normalizer | Validated FactoryOS telemetry for application consumers |
| `factory/machines/{machine_id}/command` | Authorized server-side application | Simulator-only command |
| `factory/machines/{machine_id}/state` | Simulator | State and correlated command lifecycle |
| `factory/system/heartbeat/{source}/{machine_id}` | Simulator/services | Machine or service liveness |

MQTT uses QoS 1, so duplicate delivery is possible. FactoryOS Mosquitto persists broker state and bounds each offline client queue to 1,000 messages or 10 MiB. Consumers must preserve event identity and tolerate duplicates.
EdgeX Application Service Store-and-Forward is enabled; its behavior across process restart still needs a full EdgeX failure/recovery test.

### Simulator settings

The simulator reads the ten machine definitions and sensor ranges from [`simulator/config/machines.yaml`](./simulator/config/machines.yaml). Configure these values in `.env`:

- `SIMULATOR_PROFILE` — initial profile, used only when no state has been persisted
- `SIMULATOR_INTERVAL_MS` — telemetry sample interval
- `SIMULATOR_SEED` — optional deterministic seed

Machine and factory profile command outcomes are recorded in `/state/command-ledger.sqlite3`. Machine state, profile, operating hours, energy, and ramp state persist in `/state/simulator-state.sqlite3`.

## Safety and security

- The system is simulator-only; no real PLC or physical actuator path is implemented.
- Browser clients do not receive MQTT credentials or direct database access.
- MQTT clients have separate credentials and topic ACLs.
- The Node-RED editor is bound to loopback and is not proxied through Nginx.
- `.env.example` contains empty secret fields. Generate local values with `make bootstrap`; do not reuse development credentials in shared deployments.
- The local Compose stack is not production-ready. TLS, application login/RBAC, and production secret handling are still planned. Docker administrators can inspect container environment variables.

## Project documentation

| Document | Purpose |
|---|---|
| [SPEC.md](./SPEC.md) | Requirements, architecture boundaries, contracts, and acceptance criteria |
| [DESIGN.md](./DESIGN.md) | Dashboard pages, interactions, and UI states |
| [PLAN.md](./PLAN.md) | Dependency-ordered implementation phases |
| [AGENTS.md](./AGENTS.md) | Repository-specific contributor instructions |
| [SKILL.md](./SKILL.md) | Reusable FactoryOS engineering workflow |
| [Makefile](./Makefile) | Common development, deployment, and test commands |

## Repository map

| Path | Responsibility |
|---|---|
| `compose.yaml` | Local infrastructure and isolated networks |
| `simulator/` | Ten-machine Python simulator and configuration |
| `contracts/v1/` | Versioned MQTT event schemas |
| `edgex/` | EdgeX services, device profile/provisioning, and telemetry adapters |
| `mosquitto/config/` | Broker authentication, persistence, and topic ACLs |
| `database/migrations/` | Ordered application database migrations |
| `nodered/` | Node-RED editor authentication and runtime configuration |
| `nginx/` | Local landing page and health endpoint |
| `scripts/` | Bootstrap, migration, configuration, and smoke-test helpers |
