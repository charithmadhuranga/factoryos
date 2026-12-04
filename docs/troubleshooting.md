# Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| `make up` fails with `Set FACTORYOS_DB_APP_PASSWORD in .env` | `.env` predates the application runtime | `make bootstrap-upgrade` |
| `db-migrate` exits non-zero: *changed after it was applied* | A committed migration was edited | Revert the edit and add a new numbered migration |
| Dashboard shows **FactoryOS is not reachable** | `make status`; `make logs SERVICE=nodered` | Node-RED waits for the database and migrations; check `db-migrate` logs |
| Sign-in says *Too many failed attempts* | Account locked for 15 min after 5 failures | Wait, or an Administrator resets the password (this also clears the lock) |
| All machines **Stale** / **No data** | System health → `simulator`, `normalized-export`, `edgex-*` rows | Simulator not running (`COMPOSE_PROFILES=simulator`, `make demo-start-simulator`), EdgeX still starting (allow ~60 s), or a device was locked on the Devices page |
| Telemetry **rejected** in System health | Rejection reason (`UNIT_MISMATCH`, `UNKNOWN_SENSOR`, `FUTURE_TIMESTAMP`, …) | Fix the sending configuration; invalid data is never converted into readings |
| A command stays **Acknowledged** | The simulator accepted it but has not reported completion | Wait for completion or timeout (10 s). A timeout means the outcome is unknown; check the machine state |
| Command returns 503 | Broker unreachable from Node-RED | `make logs SERVICE=mosquitto`; the command is recorded as `PUBLISH_FAILED` |
| Cannot resolve an alarm (409) | The condition is still active | Threshold alarms resolve automatically once the value recovers past the hysteresis band; fault alarms need `RESET_FAULT` first |
| Rule won't publish (428) | The rule sends simulator commands | Confirm the simulator-only scope in the dialog (or send `confirm_simulator_commands: true`) |
| Rule won't publish (403 with `missing`) | Your role lacks an action's permission | Engineers cannot publish simulator-command rules; use an Administrator |
| Switching to Simple mode fails (`FLOW_ONLY`) | The graph branches, merges, or has several triggers | Keep editing in Flow mode; nothing was changed |
| Node-RED editor: login loops | The editor uses its own credentials (`NODERED_ADMIN_USER` / `.nodered-admin-password`) | These are separate from dashboard users by design |
| `edgex-core-metadata` / `edgex-core-data` log *password authentication failed for user "postgres"* | EdgeX 4 non-secure mode reads DB credentials from `Writable.InsecureSecrets.DB` in the **common** configuration | The config bootstrapper sets `ALL_SERVICES_WRITABLE_INSECURESECRETS_DB_SECRETDATA_*` and runs with `--overwrite`; after changing `EDGEX_POSTGRES_PASSWORD`, recreate `edgex-config-bootstrapper`, then restart the core services. If the EdgeX volume was created with another password, `docker compose down` and remove only the `edgex_database_data` volume (EdgeX re-provisions it) |
| `edgex-normalizer` logs *reading must contain a JSON object* | The exporter's reading shape | EdgeX 4 sends Object readings in `objectValue`; the normalizer reads it (and falls back to `value`). Rebuild `factoryos/edgex-bridge` if you run an older image |
| Commands end **Timed out** although the machine changed state; Node-RED logs `timeout exceeded when trying to connect` | Disk write latency on the host. Commit time: `\timing` in `psql`, or `vmstat 1` (`wa` column) | Seconds-long commits exhaust the connection pool. State and command results are retried with backoff (`*.persist_retry` in the logs) and results that arrive late are still recorded (`LATE_RESULT`). Move Docker's data root to faster storage, or reduce other disk load. First start of TimescaleDB on slow disks can take several minutes (the health check allows 5) |
| Docker Hub pulls time out | Network or registry issue | Retry `docker compose pull`; image tags are pinned, so retries are safe |
