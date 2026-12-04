"use strict";

const contracts = require("./contracts");
const db = require("./db");
const log = require("./log");
const registry = require("./registry");

const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_RETRY_BUFFER = 5000;

/**
 * Validates a normalized telemetry event against the contract and the
 * provisioned machine/device mapping. Returns a rejection reason or null.
 */
function validateEvent(event, topicMachineId, now = Date.now()) {
    const contractError = contracts.check("telemetry", event);
    if (contractError) return { code: "SCHEMA_INVALID", detail: contractError };
    if (topicMachineId && event.machine_id !== topicMachineId) {
        return { code: "TOPIC_MISMATCH", detail: "machine_id does not match the topic" };
    }
    const machine = registry.machine(event.machine_id);
    if (!machine) return { code: "UNKNOWN_MACHINE", detail: event.machine_id };
    const device = registry.deviceForMachine(event.machine_id);
    if (!device || device.device_id !== event.device_id) {
        return { code: "DEVICE_MISMATCH", detail: "device_id is not provisioned for this machine" };
    }
    const eventTime = Date.parse(event.timestamp);
    if (!Number.isFinite(eventTime)) return { code: "BAD_TIMESTAMP", detail: "timestamp is not parseable" };
    if (eventTime - now > MAX_FUTURE_SKEW_MS) return { code: "FUTURE_TIMESTAMP", detail: "timestamp is in the future" };
    for (const [name, measurement] of Object.entries(event.measurements)) {
        const sensor = registry.sensor(event.machine_id, name);
        if (!sensor) return { code: "UNKNOWN_SENSOR", detail: `${name} is not configured for ${event.machine_id}` };
        if (sensor.unit !== measurement.unit) {
            return { code: "UNIT_MISMATCH", detail: `${name} expected ${sensor.unit}` };
        }
        if (!Number.isFinite(measurement.value)) return { code: "NON_FINITE_VALUE", detail: name };
    }
    return null;
}

class TelemetryIngestor {
    constructor() {
        this.stats = { accepted: 0, duplicates: 0, rejected: 0, retried: 0, dropped: 0, lastAcceptedAt: null };
        this.lastKwh = new Map(); // machine_id -> {total, time}
        this.retryQueue = [];
        this.retrying = false;
        this.rejectionWrites = { windowStart: 0, count: 0 };
    }

    async loadEnergyBaseline() {
        const result = await db.query(
            `SELECT DISTINCT ON (machine_id) machine_id, kwh_total, recorded_at
               FROM energy_records WHERE kwh_total IS NOT NULL
              ORDER BY machine_id, recorded_at DESC`,
        );
        for (const row of result.rows) {
            this.lastKwh.set(row.machine_id, { total: row.kwh_total, time: new Date(row.recorded_at) });
        }
    }

    /**
     * Ingests one event. Resolves {status: accepted|duplicate|rejected|deferred}.
     * Only accepted (first-seen) events are forwarded to alarms and automation.
     */
    async ingest(event, topic) {
        const topicMachineId = typeof topic === "string" ? topic.split("/")[2] : undefined;
        const rejection = event && typeof event === "object" ? validateEvent(event, topicMachineId) : { code: "NOT_AN_OBJECT", detail: "payload must be a JSON object" };
        if (rejection) {
            this.stats.rejected += 1;
            log.warn("telemetry.rejected", { topic, code: rejection.code, detail: rejection.detail, event_id: event && event.event_id });
            await this.recordRejection(topic, rejection, event && typeof event.event_id === "string" ? event.event_id : null);
            return { status: "rejected", reason: rejection };
        }
        try {
            const inserted = await this.persist(event);
            if (!inserted) {
                this.stats.duplicates += 1;
                return { status: "duplicate" };
            }
            this.stats.accepted += 1;
            this.stats.lastAcceptedAt = new Date();
            return { status: "accepted" };
        } catch (error) {
            if (db.isConnectionError(error)) {
                this.defer(event, topic);
                return { status: "deferred" };
            }
            this.stats.rejected += 1;
            log.error("telemetry.persist_failed", { event_id: event.event_id, error });
            return { status: "rejected", reason: { code: "PERSIST_FAILED", detail: error.code || "database error" } };
        }
    }

    async persist(event) {
        const eventTime = new Date(event.timestamp);
        return db.tx(async (client) => {
            const claimed = await client.query(
                `INSERT INTO ingested_events (source_event_id, event_type, machine_id, event_time)
                 VALUES ($1, 'telemetry', $2, $3) ON CONFLICT (source_event_id) DO NOTHING`,
                [event.event_id, event.machine_id, eventTime],
            );
            if (claimed.rowCount === 0) return false;

            const rows = Object.entries(event.measurements);
            if (typeof event.operating_hours === "number") {
                rows.push(["operating_hours", { value: event.operating_hours, unit: "h", quality: "GOOD" }]);
            }
            const values = [];
            const params = [];
            rows.forEach(([name, measurement], index) => {
                const base = index * 8;
                values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`);
                params.push(eventTime, event.event_id, event.machine_id, event.device_id, name, measurement.value, measurement.unit, measurement.quality);
            });
            await client.query(
                `INSERT INTO telemetry (time, source_event_id, machine_id, device_id, sensor_name, value, unit, quality)
                 VALUES ${values.join(", ")} ON CONFLICT DO NOTHING`,
                params,
            );

            for (const [name, measurement] of Object.entries(event.measurements)) {
                await client.query(
                    `UPDATE sensors SET last_value = $3, last_quality = $4, last_seen_at = $5
                      WHERE machine_id = $1 AND sensor_name = $2 AND (last_seen_at IS NULL OR last_seen_at <= $5)`,
                    [event.machine_id, name, measurement.value, measurement.quality, eventTime],
                );
            }
            await client.query(
                `UPDATE machines SET
                    status = CASE WHEN last_telemetry_at IS NULL OR last_telemetry_at <= $3 THEN $2 ELSE status END,
                    operating_hours = GREATEST(operating_hours, coalesce($4, operating_hours)),
                    last_telemetry_at = GREATEST(coalesce(last_telemetry_at, $3), $3),
                    updated_at = now()
                  WHERE machine_id = $1`,
                [event.machine_id, event.machine_state, eventTime, event.operating_hours ?? null],
            );
            await client.query(
                "UPDATE devices SET last_seen_at = GREATEST(coalesce(last_seen_at, $2), $2), status = 'UP' WHERE device_id = $1",
                [event.device_id, eventTime],
            );
            await this.recordEnergy(client, event, eventTime);
            return true;
        });
    }

    /**
     * Energy records come only from the power meter's cumulative kWh reading.
     * The delta is null when there is no baseline or the counter went backwards.
     */
    async recordEnergy(client, event, eventTime) {
        const m = event.measurements;
        if (!m.kwh || !m.kw) return;
        const good = (name) => (m[name] && m[name].quality === "GOOD" ? m[name].value : null);
        const total = good("kwh");
        const previous = this.lastKwh.get(event.machine_id);
        let delta = null;
        if (total !== null && previous && eventTime > previous.time && total >= previous.total) {
            delta = total - previous.total;
        }
        await client.query(
            `INSERT INTO energy_records (machine_id, voltage, current, kw, kwh_delta, power_factor, recorded_at, source_event_id, kwh_total)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (source_event_id) WHERE source_event_id IS NOT NULL DO NOTHING`,
            [event.machine_id, good("voltage"), good("current"), good("kw"), delta, good("power_factor"), eventTime, event.event_id, total],
        );
        if (total !== null && (!previous || eventTime > previous.time)) {
            this.lastKwh.set(event.machine_id, { total, time: eventTime });
        }
    }

    async recordRejection(topic, rejection, eventId) {
        // Bounded: at most 60 rejection rows per minute so malformed floods cannot fill the database.
        const now = Date.now();
        if (now - this.rejectionWrites.windowStart > 60000) this.rejectionWrites = { windowStart: now, count: 0 };
        if (this.rejectionWrites.count >= 60) return;
        this.rejectionWrites.count += 1;
        try {
            await db.query(
                "INSERT INTO ingest_rejections (topic, reason, source_event_id) VALUES ($1, $2, $3)",
                [String(topic || "").slice(0, 200), `${rejection.code}: ${rejection.detail}`.slice(0, 300), eventId ? eventId.slice(0, 200) : null],
            );
        } catch (error) {
            log.warn("telemetry.rejection_record_failed", { error });
        }
    }

    defer(event, topic) {
        if (this.retryQueue.length >= MAX_RETRY_BUFFER) {
            this.retryQueue.shift();
            this.stats.dropped += 1;
        }
        this.retryQueue.push({ event, topic });
        if (!this.retrying) this.drainRetries(1000);
    }

    drainRetries(delayMs) {
        this.retrying = true;
        const jitter = Math.floor(Math.random() * 250);
        setTimeout(async () => {
            while (this.retryQueue.length) {
                const next = this.retryQueue[0];
                try {
                    await this.persist(next.event);
                    this.retryQueue.shift();
                    this.stats.retried += 1;
                } catch (error) {
                    if (!db.isConnectionError(error)) {
                        this.retryQueue.shift();
                        log.error("telemetry.retry_failed", { event_id: next.event.event_id, error });
                        continue;
                    }
                    log.warn("telemetry.retry_waiting", { queued: this.retryQueue.length });
                    return this.drainRetries(Math.min(delayMs * 2, 30000));
                }
            }
            this.retrying = false;
        }, delayMs + jitter);
    }

    snapshot() {
        return { ...this.stats, queued: this.retryQueue.length };
    }
}

module.exports = { TelemetryIngestor, validateEvent };
