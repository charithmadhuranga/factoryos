"use strict";

const crypto = require("crypto");
const db = require("./db");
const log = require("./log");
const registry = require("./registry");

const SEVERITY_RANK = { INFO: 0, WARNING: 1, CRITICAL: 2 };
const FAULT_STATES = new Set(["FAULT", "ESTOP"]);

// ---- Pure evaluation --------------------------------------------------------

function defined(value) {
    return value !== null && value !== undefined && Number.isFinite(Number(value));
}

/**
 * Returns the alarm level for a reading, applying hysteresis relative to the
 * currently open severity. A level is only cleared once the value has moved
 * past the limit by the hysteresis band.
 *
 * @returns {{severity: string, threshold: number, direction: "high"|"low"} | null}
 */
function classify(limits, value, currentSeverity = null) {
    if (!limits || limits.enabled === false || !Number.isFinite(value)) return null;
    const h = Math.max(0, Number(limits.hysteresis) || 0);
    const levels = [
        ["CRITICAL", "high", limits.critical_high],
        ["CRITICAL", "low", limits.critical_low],
        ["WARNING", "high", limits.warning_high],
        ["WARNING", "low", limits.warning_low],
    ];
    for (const [severity, direction, rawLimit] of levels) {
        if (!defined(rawLimit)) continue;
        const limit = Number(rawLimit);
        const held = currentSeverity && SEVERITY_RANK[currentSeverity] >= SEVERITY_RANK[severity];
        const trigger = direction === "high" ? value >= limit : value <= limit;
        const hold = held && (direction === "high" ? value > limit - h : value < limit + h);
        if (trigger || hold) return { severity, threshold: limit, direction };
    }
    return null;
}

/** True when a new alarm for a key must be suppressed because it recently resolved. */
function inCooldown(lastResolvedAt, cooldownSec, now = new Date()) {
    if (!lastResolvedAt || !cooldownSec) return false;
    return now.getTime() - new Date(lastResolvedAt).getTime() < cooldownSec * 1000;
}

function formatValue(value) {
    if (!Number.isFinite(value)) return String(value);
    return Math.abs(value) >= 100 ? value.toFixed(1) : value.toFixed(2);
}

function thresholdMessage(machineName, sensorName, value, unit, result) {
    const comparator = result.direction === "high" ? "≥" : "≤";
    const label = sensorName.replace(/_/g, " ");
    return `${machineName}: ${label} ${formatValue(value)} ${unit} ${comparator} ${result.severity.toLowerCase()} limit ${formatValue(result.threshold)} ${unit}`;
}

// ---- Stateful engine --------------------------------------------------------

class AlarmEngine {
    constructor({ publish, emit, staleTimeoutSec, now = () => new Date() }) {
        this.publish = publish; // (topic, payload) => void, called after commit
        this.emit = emit; // (alarmEvent) => void, after commit
        this.staleTimeoutSec = staleTimeoutSec;
        this.now = now;
        this.open = new Map(); // alarm_key -> alarm row
        this.lastResolved = new Map(); // alarm_key -> resolved_at
        this.lastSeen = new Map(); // machine_id -> Date of last normalized telemetry
        this.lastValueWrite = new Map();
        this.chains = new Map();
        this.startedAt = now();
        this.suppressed = 0;
    }

    async load() {
        const open = await db.query("SELECT * FROM alarms WHERE status <> 'RESOLVED'");
        this.open = new Map(open.rows.filter((row) => row.alarm_key).map((row) => [row.alarm_key, row]));
        const resolved = await db.query(
            `SELECT DISTINCT ON (alarm_key) alarm_key, resolved_at FROM alarms
              WHERE status = 'RESOLVED' AND alarm_key IS NOT NULL AND resolved_at > now() - interval '1 day'
              ORDER BY alarm_key, resolved_at DESC`,
        );
        this.lastResolved = new Map(resolved.rows.map((row) => [row.alarm_key, row.resolved_at]));
        const seen = await db.query("SELECT machine_id, last_telemetry_at FROM machines");
        for (const row of seen.rows) {
            if (row.last_telemetry_at) this.lastSeen.set(row.machine_id, new Date(row.last_telemetry_at));
        }
    }

    /** Serialises work per alarm key so concurrent deliveries cannot race. */
    serial(key, work) {
        const previous = this.chains.get(key) || Promise.resolve();
        const next = previous.catch(() => undefined).then(work);
        this.chains.set(key, next);
        // Cleanup must not create a second, unhandled rejection: callers handle `next`.
        const cleanup = () => {
            if (this.chains.get(key) === next) this.chains.delete(key);
        };
        next.then(cleanup, cleanup);
        return next;
    }

    async onTelemetry(event) {
        const machine = registry.machine(event.machine_id);
        if (!machine) return;
        this.lastSeen.set(event.machine_id, new Date(event.timestamp) > this.now() ? this.now() : new Date(event.timestamp));
        const work = [this.serial(`${event.machine_id}:stale`, () => this.resolveKey(`${event.machine_id}:stale`, "DATA_RESUMED"))];
        work.push(this.onMachineState({ machine_id: event.machine_id, machine_state: event.machine_state, event_id: null }));
        for (const [sensorName, measurement] of Object.entries(event.measurements)) {
            const sensorRow = registry.sensor(event.machine_id, sensorName);
            if (!sensorRow) continue;
            const qualityKey = `${event.machine_id}:${sensorName}:quality`;
            if (measurement.quality !== "GOOD") {
                work.push(this.serial(qualityKey, () => this.ensureOpen({
                    key: qualityKey,
                    machineId: event.machine_id,
                    sensorRow,
                    type: "BAD_QUALITY",
                    severity: "WARNING",
                    message: `${machine.name}: ${sensorName.replace(/_/g, " ")} reports ${measurement.quality} quality; readings are not trusted`,
                    value: null,
                    threshold: null,
                    sourceEventId: event.event_id,
                })));
                continue; // never evaluate thresholds on untrusted data
            }
            work.push(this.serial(qualityKey, () => this.resolveKey(qualityKey, "QUALITY_RESTORED")));
            const limits = registry.alarmLimits(sensorRow);
            if (limits.warning_high == null && limits.critical_high == null && limits.warning_low == null && limits.critical_low == null) continue;
            const key = `${event.machine_id}:${sensorName}:threshold`;
            work.push(this.serial(key, async () => {
                const current = this.open.get(key);
                const result = classify(limits, measurement.value, current ? current.severity : null);
                if (!result) return this.resolveKey(key, "CONDITION_CLEARED", { value: measurement.value });
                return this.ensureOpen({
                    key,
                    machineId: event.machine_id,
                    sensorRow,
                    type: "THRESHOLD",
                    severity: result.severity,
                    message: thresholdMessage(machine.name, sensorName, measurement.value, measurement.unit, result),
                    value: measurement.value,
                    threshold: result.threshold,
                    sourceEventId: event.event_id,
                    cooldownSec: limits.cooldown_sec,
                });
            }));
        }
        await Promise.all(work);
    }

    async onMachineState(event) {
        const machine = registry.machine(event.machine_id);
        if (!machine) return;
        const key = `${event.machine_id}:state`;
        return this.serial(key, () => {
            if (FAULT_STATES.has(event.machine_state)) {
                return this.ensureOpen({
                    key,
                    machineId: event.machine_id,
                    sensorRow: null,
                    type: "MACHINE_FAULT",
                    severity: "CRITICAL",
                    message: `${machine.name} is in ${event.machine_state}${event.reason ? ` (${event.reason.replace(/_/g, " ").toLowerCase()})` : ""}`,
                    value: null,
                    threshold: null,
                    sourceEventId: null,
                });
            }
            return this.resolveKey(key, "STATE_RECOVERED");
        });
    }

    /** Opens stale-data alarms for machines without fresh normalized telemetry. */
    async checkStale() {
        const now = this.now();
        const offline = [];
        for (const machineId of registry.machineIds()) {
            const lastSeen = this.lastSeen.get(machineId) || null;
            const reference = lastSeen || this.startedAt;
            const ageSec = (now.getTime() - reference.getTime()) / 1000;
            if (ageSec < this.staleTimeoutSec) continue;
            const key = `${machineId}:stale`;
            if (this.open.has(key)) continue;
            const machine = registry.machine(machineId);
            const opened = await this.serial(key, () => this.ensureOpen({
                key,
                machineId,
                sensorRow: null,
                type: "STALE_DATA",
                severity: "WARNING",
                message: lastSeen
                    ? `${machine.name}: no telemetry for ${Math.round(ageSec)} s (limit ${this.staleTimeoutSec} s)`
                    : `${machine.name}: no telemetry received since application start`,
                value: null,
                threshold: this.staleTimeoutSec,
                sourceEventId: null,
            }));
            if (opened) {
                offline.push({
                    event_id: `offline-${machineId}-${reference.getTime()}`,
                    machine_id: machineId,
                    last_seen_at: lastSeen ? lastSeen.toISOString() : null,
                    age_sec: Math.round(ageSec),
                    timestamp: now.toISOString(),
                });
            }
        }
        return offline;
    }

    async ensureOpen(spec) {
        const current = this.open.get(spec.key);
        const now = this.now();
        if (current) {
            const escalated = SEVERITY_RANK[spec.severity] > SEVERITY_RANK[current.severity];
            const deescalated = SEVERITY_RANK[spec.severity] < SEVERITY_RANK[current.severity];
            if (escalated || deescalated) {
                return this.changeSeverity(current, spec, escalated);
            }
            const lastWrite = this.lastValueWrite.get(spec.key) || 0;
            if (spec.value !== null && now.getTime() - lastWrite > 10000) {
                this.lastValueWrite.set(spec.key, now.getTime());
                await db.query(
                    "UPDATE alarms SET last_value = $2, last_seen_at = $3, updated_at = now() WHERE alarm_id = $1",
                    [current.alarm_id, spec.value, now],
                );
                current.last_value = spec.value;
                current.last_seen_at = now;
            }
            return null;
        }
        if (inCooldown(this.lastResolved.get(spec.key), spec.cooldownSec, now)) {
            this.suppressed += 1;
            return null;
        }
        const alarmId = crypto.randomUUID();
        const row = await db.tx(async (client) => {
            const sourceEventId = spec.sourceEventId
                ? (await client.query("SELECT 1 FROM ingested_events WHERE source_event_id = $1", [spec.sourceEventId])).rowCount ? spec.sourceEventId : null
                : null;
            const inserted = await client.query(
                `INSERT INTO alarms (alarm_id, machine_id, sensor_id, alarm_type, severity, message, value_recorded,
                                     status, triggered_at, source_event_id, alarm_key, sensor_name, threshold,
                                     last_value, last_seen_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8, $9, $10, $11, $12, $7, $8)
                 ON CONFLICT (alarm_key) WHERE status <> 'RESOLVED' DO NOTHING
                 RETURNING *`,
                [
                    alarmId,
                    spec.machineId,
                    spec.sensorRow ? spec.sensorRow.sensor_id : null,
                    spec.type,
                    spec.severity,
                    spec.message,
                    spec.value,
                    now,
                    sourceEventId,
                    spec.key,
                    spec.sensorRow ? spec.sensorRow.sensor_name : null,
                    spec.threshold,
                ],
            );
            if (inserted.rowCount === 0) return null;
            const transition = await client.query(
                `INSERT INTO alarm_transitions (alarm_id, transition, details_json, occurred_at, severity)
                 VALUES ($1, 'ACTIVE', $2::jsonb, $3, $4) RETURNING id`,
                [alarmId, JSON.stringify({ value: spec.value, threshold: spec.threshold, source_event_id: spec.sourceEventId }), now, spec.severity],
            );
            return { alarm: inserted.rows[0], transitionId: transition.rows[0].id };
        });
        if (!row) {
            // Another writer opened it first; adopt the persisted row.
            const existing = await db.query("SELECT * FROM alarms WHERE alarm_key = $1 AND status <> 'RESOLVED'", [spec.key]);
            if (existing.rows[0]) this.open.set(spec.key, existing.rows[0]);
            return null;
        }
        this.open.set(spec.key, row.alarm);
        this.announce(row.alarm, "ACTIVE", row.transitionId, null, now);
        return row.alarm;
    }

    async changeSeverity(current, spec, escalated) {
        const now = this.now();
        const reactivate = escalated && current.status === "ACKNOWLEDGED";
        const result = await db.tx(async (client) => {
            const updated = await client.query(
                `UPDATE alarms SET severity = $2, message = $3, threshold = $4, last_value = $5, last_seen_at = $6,
                        value_recorded = CASE WHEN $8 THEN $5 ELSE value_recorded END,
                        status = CASE WHEN $7 THEN 'ACTIVE' ELSE status END,
                        acknowledged_at = CASE WHEN $7 THEN NULL ELSE acknowledged_at END,
                        acknowledged_by = CASE WHEN $7 THEN NULL ELSE acknowledged_by END,
                        updated_at = now()
                  WHERE alarm_id = $1 AND status <> 'RESOLVED' RETURNING *`,
                [current.alarm_id, spec.severity, spec.message, spec.threshold, spec.value, now, reactivate, escalated],
            );
            if (updated.rowCount === 0) return null;
            const transition = await client.query(
                `INSERT INTO alarm_transitions (alarm_id, transition, details_json, occurred_at, severity)
                 VALUES ($1, $2, $3::jsonb, $4, $5) RETURNING id`,
                [
                    current.alarm_id,
                    updated.rows[0].status,
                    JSON.stringify({ severity_from: current.severity, severity_to: spec.severity, value: spec.value, reactivated: reactivate }),
                    now,
                    spec.severity,
                ],
            );
            return { alarm: updated.rows[0], transitionId: transition.rows[0].id };
        });
        if (!result) {
            this.open.delete(spec.key);
            return null;
        }
        this.open.set(spec.key, result.alarm);
        this.announce(result.alarm, result.alarm.status, result.transitionId, null, now);
        return result.alarm;
    }

    async resolveKey(key, reason, details = {}) {
        const current = this.open.get(key);
        if (!current) return null;
        return this.resolve(current, { reason, details });
    }

    async resolve(alarm, { reason, details = {}, user = null, note = null }) {
        const now = this.now();
        const result = await db.tx(async (client) => {
            const updated = await client.query(
                `UPDATE alarms SET status = 'RESOLVED', resolved_at = $2, resolved_by = $3, resolution = $4, updated_at = now()
                  WHERE alarm_id = $1 AND status <> 'RESOLVED' RETURNING *`,
                [alarm.alarm_id, now, user ? user.id : null, reason],
            );
            if (updated.rowCount === 0) return null;
            const transition = await client.query(
                `INSERT INTO alarm_transitions (alarm_id, transition, actor_user_id, details_json, occurred_at, severity)
                 VALUES ($1, 'RESOLVED', $2, $3::jsonb, $4, $5) RETURNING id`,
                [alarm.alarm_id, user ? user.id : null, JSON.stringify({ reason, note, ...details }), now, alarm.severity],
            );
            return { alarm: updated.rows[0], transitionId: transition.rows[0].id };
        });
        if (alarm.alarm_key) {
            this.open.delete(alarm.alarm_key);
            this.lastResolved.set(alarm.alarm_key, now);
        }
        if (!result) return null;
        this.announce(result.alarm, "RESOLVED", result.transitionId, user, now);
        return result.alarm;
    }

    async acknowledge(alarmId, user, note) {
        const now = this.now();
        const result = await db.tx(async (client) => {
            const updated = await client.query(
                `UPDATE alarms SET status = 'ACKNOWLEDGED', acknowledged_at = $2, acknowledged_by = $3, updated_at = now()
                  WHERE alarm_id = $1 AND status = 'ACTIVE' RETURNING *`,
                [alarmId, now, user.id],
            );
            if (updated.rowCount === 0) return null;
            const transition = await client.query(
                `INSERT INTO alarm_transitions (alarm_id, transition, actor_user_id, details_json, occurred_at, severity)
                 VALUES ($1, 'ACKNOWLEDGED', $2, $3::jsonb, $4, $5) RETURNING id`,
                [alarmId, user.id, JSON.stringify({ note: note || null }), now, updated.rows[0].severity],
            );
            return { alarm: updated.rows[0], transitionId: transition.rows[0].id };
        });
        if (!result) return null;
        if (result.alarm.alarm_key && this.open.has(result.alarm.alarm_key)) {
            this.open.set(result.alarm.alarm_key, result.alarm);
        }
        this.announce(result.alarm, "ACKNOWLEDGED", result.transitionId, user, now);
        return result.alarm;
    }

    announce(alarm, transition, transitionId, user, at) {
        const event = {
            schema_version: 1,
            event_id: `alarm-${alarm.alarm_id}-${transitionId}`,
            alarm_id: alarm.alarm_id,
            machine_id: alarm.machine_id,
            sensor_id: alarm.sensor_id || null,
            transition,
            severity: alarm.severity,
            message: alarm.message,
            value_recorded: alarm.last_value ?? alarm.value_recorded ?? null,
            occurred_by: user ? user.username : null,
            timestamp: new Date(at).toISOString(),
        };
        const extended = { ...event, alarm_type: alarm.alarm_type, status: alarm.status, sensor_name: alarm.sensor_name };
        try {
            this.publish(transition === "RESOLVED" ? "factory/alarms/history" : "factory/alarms/active", event);
            if (transition !== "RESOLVED") this.publish("factory/alarms/history", event);
        } catch (error) {
            log.error("alarm.publish_failed", { alarm_id: alarm.alarm_id, error });
        }
        this.emit(extended);
        log.info("alarm.transition", { alarm_id: alarm.alarm_id, key: alarm.alarm_key, transition, severity: alarm.severity });
    }

    stats() {
        const bySeverity = { WARNING: 0, CRITICAL: 0, INFO: 0 };
        for (const alarm of this.open.values()) bySeverity[alarm.severity] += 1;
        return { open: this.open.size, bySeverity, suppressed: this.suppressed };
    }
}

module.exports = { AlarmEngine, classify, inCooldown, thresholdMessage, SEVERITY_RANK };
