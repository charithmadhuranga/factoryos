# Operations runbook

FactoryOS is a simulation and demonstration system. These procedures cover running it reliably; none of them connect real equipment.

## Services

| Service | Role | Exposed |
|---|---|---|
| `nginx` | Dashboard static files, `/api/` reverse proxy, security headers, TLS (prod overlay) | `HTTP_BIND_ADDRESS:HTTP_PORT` (default `127.0.0.1:8080`) |
| `nodered` | Application runtime: ingestion, alarms, commands, automation, health, API | Editor only: `NODERED_BIND_ADDRESS:NODERED_PORT` (loopback); none in prod |
| `db-migrate` | One-shot: versioned migrations, app role password, retention/compression policies | — |
| `timescaledb` | Application database (telemetry hypertable + relational data) | — |
| `mosquitto` | FactoryOS broker: per-client credentials and ACLs, persistence | — |
| `edgex-*` | EdgeX 4.0.2: keeper, config bootstrapper, core-metadata, core-data, device-mqtt, app-service (MQTT export), message bus, Postgres | — |
| `edgex-ingress-bridge`, `edgex-normalizer` | Contract adapters around EdgeX | — |
| `simulator` | Testing and demonstration data source (`COMPOSE_PROFILES=simulator`) | — |

Only Nginx (and, locally, the Node-RED editor on loopback) publish ports. The `backend` network is `internal`.

## Install and first start

```sh
make bootstrap      # unique secrets in .env, dashboard logins in .demo-credentials (0600)
make demo           # build, start with the simulator, print logins
```

Without the simulator: set `COMPOSE_PROFILES=` in `.env` and `make up`. Machines then show **No data** until a data source publishes raw telemetry.

With an ESP32 device simulator (`examples/esp32-factoryos-node`): `make esp32-stack-up` applies `compose.esp32.yaml`. Mosquitto gains a device-only listener on `ESP32_MQTT_PORT` (default 1884, account `factoryos_device`), and the bundled simulator stops simulating `ESP32_MACHINES` (`SIMULATOR_EXCLUDE_MACHINES`). Their saved simulator state is kept and resumes after `make esp32-stack-down`. While the overlay is on, factory-wide profile changes need the board online, because every registered machine must answer.

## Upgrades

1. `git pull`
2. `make bootstrap-upgrade` — adds keys introduced in `.env.example` (existing secrets are kept).
3. `make backup`
4. `docker compose build && make up` — `db-migrate` runs before Node-RED starts. Migrations are checksummed; a changed, already-applied migration stops the upgrade instead of drifting.

## Production overlay

`compose.prod.yaml` enables TLS at Nginx (`nginx/tls.conf`), secure cookies and HSTS. It removes the editor port and disables demo users:

```sh
cp /path/fullchain.pem /path/privkey.pem nginx/tls/
make prod-config && make prod-up
```

Before sharing a deployment:

- Set a strong `FACTORYOS_ADMIN_PASSWORD`. It is used only when the users table is empty, so change it afterwards in the dashboard.
- Set `FACTORYOS_SEED_DEMO_USERS=false`.
- Restrict `HTTP_BIND_ADDRESS`/`HTTPS_BIND_ADDRESS` to the intended interface.
- Docker administrators can read container environment variables; treat host access as privileged.

## Health and monitoring

- `make status` shows container state and the application readiness probe.
- Dashboard → **System health**. The Node-RED health monitor checks dependencies itself (database query, broker client, EdgeX `/api/v3/ping`, per-machine simulator heartbeats, normalized-data freshness, executor queue). It does not just report container status. A check older than 45 s is shown as stale.
- Logs are JSON (Node-RED app) and bounded by the json-file driver (10 MB × 5 per service). Secrets are redacted by key name. `make logs SERVICE=nodered`.

## Backup and restore

```sh
make backup                                         # backups/factoryos-<UTC stamp>.dump + .sha256
make restore BACKUP=backups/factoryos-….dump CONFIRM=yes
```

The backup is an online, TimescaleDB-aware `pg_dump` (custom format). Restore does the following:

1. Verifies the checksum.
2. Stops Node-RED.
3. Recreates the database, using `timescaledb_pre_restore()` / `post_restore()`.
4. Re-runs `db-migrate` to restore the application role password.
5. Starts Node-RED.

The EdgeX database holds only EdgeX's own metadata and readings. Re-provisioning recreates it from `edgex/device-service/devices/`, so it is not backed up.

The end-to-end restore test is `FACTORYOS_RUN_RESTORE_TEST=1 make e2e`. It is destructive.

After a migration, or a change to SQL in `nodered/lib`, run `make sql-check`. It asks the running database to `PREPARE` every runtime query without executing it. That catches type-inference errors such as `42P08 inconsistent types deduced`, which unit tests that use a fake database cannot detect.

## Failure behavior

| Failure | Behavior |
|---|---|
| TimescaleDB down | `/health/ready` returns 503. API returns `503 DEPENDENCY_UNAVAILABLE`. Telemetry is queued in memory (max 5,000 events, backoff) and retried; overflow is counted as `dropped` in System health. |
| Mosquitto down | Commands return `503` and are recorded as `PUBLISH_FAILED`. Clients reconnect automatically; QoS 1 persistent sessions resume delivery. |
| EdgeX service down | Telemetry stops; machines go `STALE` after 30 s and stale-data alarms open. The EdgeX app service store-and-forward retries exports. |
| Simulator stopped | Per-machine heartbeats go stale (15 s) and machines show last known state. |
| Node-RED restart | Sessions survive (stored in the database). Clients reconnect to the stream and resync. Pending commands past their deadline become `TIMED_OUT`; late results are still recorded (`LATE_RESULT`). |
| Duplicate MQTT delivery | Ingestion, alarm transitions and automation executions are idempotent by event id. |
