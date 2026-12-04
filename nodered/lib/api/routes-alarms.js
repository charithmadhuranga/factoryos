"use strict";

const audit = require("../audit");
const db = require("../db");
const errors = require("../errors");
const registry = require("../registry");
const alarmsLib = require("../alarms");
const v = require("./validate");

const SEVERITIES = ["INFO", "WARNING", "CRITICAL"];
const TYPES = ["THRESHOLD", "BAD_QUALITY", "STALE_DATA", "MACHINE_FAULT"];

module.exports = function routes(router, ctx, { guard }) {
    router.get("/v1/alarms", guard("monitor.read", async (req, res) => {
        const status = v.oneOf(req.query.status || "open", ["open", "ACTIVE", "ACKNOWLEDGED", "RESOLVED", "all"], "status");
        const severity = v.oneOf(req.query.severity, SEVERITIES, "severity", { optional: true });
        const type = v.oneOf(req.query.type, TYPES, "type", { optional: true });
        const machineId = v.machineId(req.query.machine_id, { optional: true });
        const span = status === "open" ? null : v.range(req.query, { defaultHours: 24, maxDays: 90 });
        const { size, offset, page } = v.page(req.query, { maxSize: 200, defaultSize: 50 });
        const params = [];
        const where = [];
        const add = (clause, value) => {
            params.push(value);
            where.push(clause.replace("?", `$${params.length}`));
        };
        if (status === "open") where.push("a.status <> 'RESOLVED'");
        else if (status !== "all") add("a.status = ?", status);
        if (severity) add("a.severity = ?", severity);
        if (type) add("a.alarm_type = ?", type);
        if (machineId) add("a.machine_id = ?", machineId);
        if (span) {
            add("a.triggered_at >= ?", span.from);
            add("a.triggered_at < ?", span.to);
        }
        params.push(size + 1, offset);
        const result = await db.query(
            `SELECT a.alarm_id, a.machine_id, m.name AS machine_name, a.sensor_name, a.alarm_type, a.severity, a.status,
                    a.message, a.value_recorded, a.last_value, a.threshold, a.triggered_at, a.acknowledged_at,
                    ua.username AS acknowledged_by, a.resolved_at, a.resolution, ur.username AS resolved_by,
                    s.unit, s.last_seen_at AS source_last_seen_at, m.last_telemetry_at
               FROM alarms a
               JOIN machines m ON m.machine_id = a.machine_id
               LEFT JOIN sensors s ON s.sensor_id = a.sensor_id
               LEFT JOIN users ua ON ua.id = a.acknowledged_by
               LEFT JOIN users ur ON ur.id = a.resolved_by
              ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
              ORDER BY CASE a.status WHEN 'ACTIVE' THEN 0 WHEN 'ACKNOWLEDGED' THEN 1 ELSE 2 END,
                       CASE a.severity WHEN 'CRITICAL' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END,
                       a.triggered_at ASC
              LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params,
        );
        const hasMore = result.rows.length > size;
        res.json({ alarms: result.rows.slice(0, size), page, page_size: size, has_more: hasMore });
    }));

    router.get("/v1/alarms/:id", guard("monitor.read", async (req, res) => {
        const alarmId = v.uuid(req.params.id, "alarm id");
        const alarm = await db.query(
            `SELECT a.*, m.name AS machine_name, s.unit FROM alarms a JOIN machines m ON m.machine_id = a.machine_id
               LEFT JOIN sensors s ON s.sensor_id = a.sensor_id WHERE a.alarm_id = $1`,
            [alarmId],
        );
        if (!alarm.rowCount) throw errors.notFound("Alarm");
        const transitions = await db.query(
            `SELECT t.id, t.transition, t.severity, t.details_json, t.occurred_at, u.username AS actor
               FROM alarm_transitions t LEFT JOIN users u ON u.id = t.actor_user_id
              WHERE t.alarm_id = $1 ORDER BY t.occurred_at, t.id`,
            [alarmId],
        );
        const audits = await db.query(
            `SELECT action, username, created_at, payload_json FROM audit_logs
              WHERE resource_type = 'alarm' AND resource_id = $1 ORDER BY created_at`,
            [alarmId],
        );
        res.json({ alarm: alarm.rows[0], transitions: transitions.rows, audit: audits.rows });
    }));

    router.post("/v1/alarms/:id/acknowledge", guard("alarms.acknowledge", async (req, res) => {
        const alarmId = v.uuid(req.params.id, "alarm id");
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const note = v.text(body.note, "note", { optional: true, max: 500 });
        const alarm = await ctx.alarms.acknowledge(alarmId, req.session.user, note);
        if (!alarm) {
            const current = await db.query("SELECT status FROM alarms WHERE alarm_id = $1", [alarmId]);
            if (!current.rowCount) throw errors.notFound("Alarm");
            throw errors.conflict("INVALID_ALARM_STATE", `Only active alarms can be acknowledged (current: ${current.rows[0].status}).`);
        }
        await audit.record({ user: req.session.user, action: "alarm.acknowledged", resourceType: "alarm", resourceId: alarmId, payload: { note }, ip: req.clientIp });
        res.json({ alarm });
    }));

    router.post("/v1/alarms/:id/resolve", guard("alarms.resolve", async (req, res) => {
        const alarmId = v.uuid(req.params.id, "alarm id");
        const body = v.body(req);
        const note = v.text(body.note, "note", { min: 3, max: 500 });
        const current = await db.query("SELECT * FROM alarms WHERE alarm_id = $1", [alarmId]);
        const alarm = current.rows[0];
        if (!alarm) throw errors.notFound("Alarm");
        if (alarm.status === "RESOLVED") throw errors.conflict("INVALID_ALARM_STATE", "The alarm is already resolved.");
        // Threshold alarms resolve on condition recovery; manual resolution is refused while the condition holds.
        if (alarm.alarm_type === "THRESHOLD") {
            const sensorRow = registry.sensor(alarm.machine_id, alarm.sensor_name);
            const stillActive = sensorRow && sensorRow.last_quality === "GOOD"
                && alarmsLib.classify(registry.alarmLimits(sensorRow), Number(sensorRow.last_value), null);
            if (stillActive) {
                throw errors.conflict("CONDITION_ACTIVE", "The threshold condition is still present; it resolves automatically when the value recovers.");
            }
        }
        if (alarm.alarm_type === "MACHINE_FAULT") {
            const machine = registry.machine(alarm.machine_id);
            if (machine && ["FAULT", "ESTOP"].includes(machine.status)) {
                throw errors.conflict("CONDITION_ACTIVE", "The machine is still faulted; reset the simulated fault first.");
            }
        }
        const resolved = await ctx.alarms.resolve(alarm, { reason: "MANUAL", user: req.session.user, note });
        if (!resolved) throw errors.conflict("INVALID_ALARM_STATE", "The alarm changed state; reload and try again.");
        await audit.record({ user: req.session.user, action: "alarm.resolved", resourceType: "alarm", resourceId: alarmId, payload: { note }, ip: req.clientIp });
        res.json({ alarm: resolved });
    }));

    router.get("/v1/alarm-config", guard("monitor.read", async (req, res) => {
        const machineId = v.machineId(req.query.machine_id, { optional: true });
        const result = await db.query(
            `SELECT s.sensor_id, s.machine_id, m.name AS machine_name, s.sensor_name, s.unit, s.min_warn AS warning_low,
                    s.max_warn AS warning_high, s.min_crit AS critical_low, s.max_crit AS critical_high, s.hysteresis,
                    s.cooldown_sec, s.enabled, s.valid_min, s.valid_max, s.updated_at, u.username AS updated_by
               FROM sensors s JOIN machines m ON m.machine_id = s.machine_id LEFT JOIN users u ON u.id = s.updated_by
              WHERE ($1::text IS NULL OR s.machine_id = $1) AND NOT coalesce((s.metadata_json->>'counter')::boolean, false)
              ORDER BY m.display_order, s.sensor_name`,
            [machineId],
        );
        res.json({ sensors: result.rows });
    }));

    router.put("/v1/alarm-config/:sensorId", guard("alarms.configure", async (req, res) => {
        const sensorId = String(req.params.sensorId);
        if (!/^M[0-9]{3}\.[a-z][a-z0-9_]{0,99}$/.test(sensorId)) throw errors.validation("Unknown sensor id format.");
        const body = v.body(req);
        const current = await db.query("SELECT * FROM sensors WHERE sensor_id = $1", [sensorId]);
        const sensor = current.rows[0];
        if (!sensor) throw errors.notFound("Sensor");
        const bounds = { min: sensor.valid_min, max: sensor.valid_max };
        const limits = {
            critical_low: v.number(body.critical_low, "critical_low", { optional: true, ...bounds }),
            warning_low: v.number(body.warning_low, "warning_low", { optional: true, ...bounds }),
            warning_high: v.number(body.warning_high, "warning_high", { optional: true, ...bounds }),
            critical_high: v.number(body.critical_high, "critical_high", { optional: true, ...bounds }),
        };
        const ordered = ["critical_low", "warning_low", "warning_high", "critical_high"].map((key) => limits[key]).filter((value) => value !== null);
        if (ordered.some((value, index) => index > 0 && value < ordered[index - 1])) {
            throw errors.validation("Limits must be ordered: critical low ≤ warning low < warning high ≤ critical high.");
        }
        const hysteresis = v.number(body.hysteresis, "hysteresis", { min: 0, max: Math.max(1, (sensor.valid_max - sensor.valid_min) / 4) });
        const cooldown = v.int(body.cooldown_sec, "cooldown_sec", { min: 0, max: 86400 });
        const enabled = v.bool(body.enabled, "enabled");
        const before = registry.alarmLimits(sensor);
        const updated = await db.tx(async (client) => {
            const row = await client.query(
                `UPDATE sensors SET min_crit = $2, min_warn = $3, max_warn = $4, max_crit = $5, hysteresis = $6, cooldown_sec = $7,
                        enabled = $8, updated_at = now(), updated_by = $9
                  WHERE sensor_id = $1 RETURNING *`,
                [sensorId, limits.critical_low, limits.warning_low, limits.warning_high, limits.critical_high, hysteresis, cooldown, enabled, req.session.user.id],
            );
            await audit.record({
                client,
                user: req.session.user,
                action: "alarm.threshold_changed",
                resourceType: "sensor",
                resourceId: sensorId,
                payload: { before, after: { ...limits, hysteresis, cooldown_sec: cooldown, enabled } },
                ip: req.clientIp,
            });
            return row.rows[0];
        });
        await registry.refresh();
        res.json({ sensor: updated });
    }));

    router.get("/v1/notifications", guard("monitor.read", async (req, res) => {
        const { size, offset, page } = v.page(req.query, { maxSize: 100, defaultSize: 20 });
        const result = await db.query(
            `SELECT n.*, r.name AS rule_name, u.username AS acknowledged_by_name FROM notifications n
               LEFT JOIN automation_rules r ON r.rule_id = n.rule_id LEFT JOIN users u ON u.id = n.acknowledged_by
              ORDER BY n.created_at DESC LIMIT $1 OFFSET $2`,
            [size, offset],
        );
        res.json({ notifications: result.rows, page, page_size: size });
    }));

    router.post("/v1/notifications/:id/acknowledge", guard("alarms.acknowledge", async (req, res) => {
        const id = v.uuid(req.params.id, "notification id");
        const result = await db.query(
            `UPDATE notifications SET acknowledged_at = now(), acknowledged_by = $2
              WHERE notification_id = $1 AND acknowledged_at IS NULL RETURNING *`,
            [id, req.session.user.id],
        );
        if (!result.rowCount) throw errors.conflict("INVALID_STATE", "Notification is missing or already acknowledged.");
        await audit.record({ user: req.session.user, action: "notification.acknowledged", resourceType: "notification", resourceId: id, ip: req.clientIp });
        res.json({ notification: result.rows[0] });
    }));
};
