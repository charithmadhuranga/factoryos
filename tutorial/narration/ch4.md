# ch4

Normalized telemetry arrives at Node-RED, the application layer. Here is what happens to it.

The flows are generated from code and checked into the repository. There are six tabs: telemetry ingestion, the alarm engine, commands and machine state, the automation runtime, health and heartbeats, and the API with its scheduled jobs.

The nodes stay thin. The real logic lives in versioned JavaScript modules with their own unit tests, so the flows are wiring, not hidden code.

Ingestion starts with validation. Each event is checked against the telemetry schema and against the provisioned machine and device mapping.

An invalid event is rejected with an explicit reason code. The rejection is stored and shown on the system health page, so bad data is visible instead of silently dropped.

A valid event is written to TimescaleDB. The primary key includes the source event ID, so when MQTT delivers the same message twice, the second insert simply does nothing.

If the database is briefly unavailable, events are deferred and retried, rather than being lost or reported as stored.

The telemetry table is a Timescale hypertable. Chunks older than seven days are compressed, and data older than a year is dropped, both by policy.

An hourly continuous aggregate pre-computes minimum, mean and maximum values. Recent hours are filled in on the fly, so long range charts stay fast and still include the latest readings.

Every timestamp is stored in UTC. The dashboard converts to local time only when it displays it.
