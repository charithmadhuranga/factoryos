"use strict";

const db = require("../db");
const errors = require("../errors");
const registry = require("../registry");
const v = require("./validate");

const QUALITIES = ["GOOD", "BAD", "UNCERTAIN"];

function freshness(lastSeen, staleSec, now = Date.now()) {
    if (!lastSeen) return { status: "UNAVAILABLE", age_sec: null, last_seen_at: null };
    const age = Math.max(0, (now - new Date(lastSeen).getTime()) / 1000);
    return { status: age <= staleSec ? "CURRENT" : "STALE", age_sec: Math.round(age), last_seen_at: new Date(lastSeen).toISOString() };
}

function utcDayStart(now = new Date()) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

async function machineList(staleSec) {
    const result = await db.query(
        `SELECT m.machine_id, m.name, m.production_line, m.machine_type, m.status, m.profile, m.operating_hours,
                m.last_telemetry_at, m.last_heartbeat_at, m.state_updated_at, d.device_id, d.edgex_device_name,
                (SELECT a.severity FROM alarms a WHERE a.machine_id = m.machine_id AND a.status <> 'RESOLVED'
                  ORDER BY CASE a.severity WHEN 'CRITICAL' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END, a.triggered_at
                  LIMIT 1) AS highest_alarm,
                (SELECT count(*)::int FROM alarms a WHERE a.machine_id = m.machine_id AND a.status <> 'RESOLVED') AS open_alarms,
                coalesce(json_agg(json_build_object(
                    'sensor_id', s.sensor_id, 'name', s.sensor_name, 'unit', s.unit, 'value', s.last_value,
                    'quality', s.last_quality, 'last_seen_at', s.last_seen_at,
                    'warning_low', s.min_warn, 'warning_high', s.max_warn,
                    'critical_low', s.min_crit, 'critical_high', s.max_crit,
                    'valid_min', s.valid_min, 'valid_max', s.valid_max
                ) ORDER BY s.sensor_name) FILTER (WHERE s.sensor_id IS NOT NULL), '[]') AS sensors
           FROM machines m
           LEFT JOIN devices d ON d.machine_id = m.machine_id
           LEFT JOIN sensors s ON s.machine_id = m.machine_id
          GROUP BY m.machine_id, d.device_id
          ORDER BY m.display_order, m.machine_id`,
    );
    const now = Date.now();
    return result.rows.map((row) => {
        const fresh = freshness(row.last_telemetry_at, staleSec, now);
        return {
            machine_id: row.machine_id,
            name: row.name,
            area: row.production_line,
            machine_type: row.machine_type,
            // A stale machine's last state is shown as last known, never as current.
            state: row.status,
            state_is_current: fresh.status === "CURRENT",
            profile: row.profile,
            operating_hours: row.operating_hours,
            device_id: row.device_id,
            edgex_device_name: row.edgex_device_name,
            freshness: fresh,
            heartbeat: freshness(row.last_heartbeat_at, staleSec, now),
            highest_alarm: row.highest_alarm,
            open_alarms: row.open_alarms,
            sensors: row.sensors.map((sensor) => ({ ...sensor, freshness: freshness(sensor.last_seen_at, staleSec, now) })),
        };
    });
}

module.exports = function routes(router, ctx, { guard }) {
    const staleSec = ctx.config.staleTimeoutSec;

    router.get("/v1/overview", guard("monitor.read", async (req, res) => {
        const machines = await machineList(staleSec);
        const dayStart = utcDayStart();
        const [alarms, production, energy, events, prodCoverage, notifications] = await Promise.all([
            db.query(`SELECT severity, status, count(*)::int AS count FROM alarms WHERE status <> 'RESOLVED' GROUP BY severity, status`),
            db.query(
                `SELECT sum(units_produced)::int AS units, sum(good_units)::int AS good, sum(scrap_units)::int AS scrap,
                        max(recorded_at) AS updated_at, count(*)::int AS records
                   FROM production_records WHERE period_start >= $1`,
                [dayStart],
            ),
            db.query(
                `SELECT sum(kwh_delta) AS kwh, count(*) FILTER (WHERE kwh_delta IS NULL)::int AS gaps, count(*)::int AS samples,
                        max(recorded_at) AS updated_at
                   FROM energy_records WHERE recorded_at >= $1`,
                [dayStart],
            ),
            db.query(
                `(SELECT 'alarm' AS kind, a.alarm_id::text AS id, a.machine_id, a.severity, a.message, a.status,
                         greatest(a.triggered_at, coalesce(a.updated_at, a.triggered_at)) AS at
                    FROM alarms a ORDER BY greatest(a.triggered_at, coalesce(a.updated_at, a.triggered_at)) DESC LIMIT 12)
                 UNION ALL
                 (SELECT 'event', e.event_id::text, e.machine_id, NULL, e.event_type || coalesce(': ' || (e.details_json->>'state'), ''), NULL, e.occurred_at
                    FROM machine_events e ORDER BY e.occurred_at DESC LIMIT 12)
                 ORDER BY at DESC LIMIT 15`,
            ),
            db.query("SELECT count(DISTINCT machine_id)::int AS machines FROM sensors WHERE sensor_name = 'parts_produced'"),
            db.query("SELECT count(*)::int AS count FROM notifications WHERE acknowledged_at IS NULL"),
        ]);
        const bySeverity = { CRITICAL: 0, WARNING: 0, INFO: 0 };
        let unacknowledged = 0;
        for (const row of alarms.rows) {
            bySeverity[row.severity] += row.count;
            if (row.status === "ACTIVE") unacknowledged += row.count;
        }
        const online = machines.filter((machine) => machine.freshness.status === "CURRENT").length;
        const p = production.rows[0];
        const e = energy.rows[0];
        res.json({
            generated_at: new Date().toISOString(),
            machines: {
                total: machines.length,
                online,
                stale: machines.filter((machine) => machine.freshness.status === "STALE").length,
                unavailable: machines.filter((machine) => machine.freshness.status === "UNAVAILABLE").length,
                running: machines.filter((machine) => machine.state === "RUNNING" && machine.state_is_current).length,
            },
            alarms: { open_by_severity: bySeverity, unacknowledged },
            notifications: { unacknowledged: notifications.rows[0].count },
            // Missing production/energy data is reported as null, never as zero.
            production_today: p.records
                ? { units: p.units, good: p.good, scrap: p.scrap, updated_at: p.updated_at, source: "Simulator part counters (CNC machines)", machines_reporting: prodCoverage.rows[0].machines }
                : null,
            energy_today: e.samples
                ? { kwh: e.kwh === null ? null : Number(Number(e.kwh).toFixed(3)), samples: e.samples, gaps: e.gaps, updated_at: e.updated_at, source: "Power Meter 01 cumulative kWh deltas" }
                : null,
            day_start_utc: dayStart.toISOString(),
            machine_grid: machines.map(({ sensors, ...machine }) => machine),
            feed: events.rows,
        });
    }));

    router.get("/v1/machines", guard("monitor.read", async (req, res) => {
        res.json({ machines: await machineList(staleSec), stale_timeout_sec: staleSec });
    }));

    router.get("/v1/machines/:id", guard("monitor.read", async (req, res) => {
        const machineId = v.machineId(req.params.id);
        const machine = (await machineList(staleSec)).find((item) => item.machine_id === machineId);
        if (!machine) throw errors.notFound("Machine");
        const [alarms, events, commands] = await Promise.all([
            db.query(
                `SELECT alarm_id, alarm_type, severity, status, message, sensor_name, threshold, last_value, triggered_at,
                        acknowledged_at, resolved_at
                   FROM alarms WHERE machine_id = $1 ORDER BY triggered_at DESC LIMIT 20`,
                [machineId],
            ),
            db.query(
                `SELECT event_id, event_type, details_json, triggered_by, occurred_at FROM machine_events
                  WHERE machine_id = $1 ORDER BY occurred_at DESC LIMIT 20`,
                [machineId],
            ),
            db.query(
                `SELECT command_id, action, status, reason_code, origin, issued_by_name, requested_at, acknowledged_at, completed_at,
                        result_machine_state
                   FROM commands WHERE machine_id = $1 OR (scope = 'FACTORY' AND requested_at > now() - interval '1 day')
                  ORDER BY requested_at DESC LIMIT 15`,
                [machineId],
            ),
        ]);
        res.json({ machine, alarms: alarms.rows, events: events.rows, commands: commands.rows });
    }));

    router.get("/v1/telemetry/latest", guard("monitor.read", async (req, res) => {
        const machineId = v.machineId(req.query.machine_id, { optional: true });
        const sensor = v.sensor(req.query.sensor, { optional: true });
        const limit = v.int(req.query.limit, "limit", { min: 1, max: 500, fallback: 200 });
        const params = [new Date(Date.now() - 15 * 60 * 1000)];
        let where = "time > $1 AND sensor_name <> 'operating_hours'";
        if (machineId) {
            params.push(machineId);
            where += ` AND machine_id = $${params.length}`;
        }
        if (sensor) {
            params.push(sensor);
            where += ` AND sensor_name = $${params.length}`;
        }
        params.push(limit);
        const result = await db.query(
            `SELECT t.time, t.source_event_id, t.machine_id, t.sensor_name, t.value, t.unit, t.quality, i.received_at
               FROM telemetry t LEFT JOIN ingested_events i ON i.source_event_id = t.source_event_id
              WHERE ${where.replace(/\b(time|machine_id|sensor_name)\b/g, "t.$1")}
              ORDER BY t.time DESC LIMIT $${params.length}`,
            params,
        );
        res.json({ rows: result.rows, window_minutes: 15 });
    }));

    router.get("/v1/telemetry/history", guard("analytics.read", async (req, res) => {
        const machineId = v.machineId(req.query.machine_id);
        const sensor = v.sensor(req.query.sensor);
        const span = v.range(req.query, { defaultHours: 6, maxDays: 366 });
        const interval = v.interval(req.query.interval, span);
        const qualities = req.query.quality ? String(req.query.quality).split(",").map((q) => v.oneOf(q, QUALITIES, "quality")) : ["GOOD"];
        const sensorRow = registry.sensor(machineId, sensor);
        if (!sensorRow && sensor !== "operating_hours") throw errors.notFound("Sensor");
        let rows;
        if (interval === "raw") {
            rows = (await db.query(
                `SELECT time AS bucket, value AS avg, value AS min, value AS max, 1 AS count, quality
                   FROM telemetry WHERE machine_id = $1 AND sensor_name = $2 AND time >= $3 AND time < $4
                    AND quality = ANY($5) ORDER BY time LIMIT ${v.MAX_POINTS}`,
                [machineId, sensor, span.from, span.to, qualities],
            )).rows;
        } else if (["1h", "1d"].includes(interval)) {
            // Hourly continuous aggregate (real-time for recent hours), rolled up for daily buckets.
            rows = (await db.query(
                `SELECT time_bucket($6::interval, bucket) AS bucket,
                        sum(avg_value * sample_count) / nullif(sum(sample_count), 0) AS avg,
                        min(min_value) AS min, max(max_value) AS max, sum(sample_count)::int AS count
                   FROM telemetry_hourly
                  WHERE machine_id = $1 AND sensor_name = $2 AND bucket >= $3 AND bucket < $4 AND quality = ANY($5)
                  GROUP BY 1 ORDER BY 1`,
                [machineId, sensor, span.from, span.to, qualities, interval === "1h" ? "1 hour" : "1 day"],
            )).rows;
        } else {
            rows = (await db.query(
                `SELECT time_bucket($6::interval, time) AS bucket, avg(value) AS avg, min(value) AS min, max(value) AS max,
                        count(*)::int AS count
                   FROM telemetry WHERE machine_id = $1 AND sensor_name = $2 AND time >= $3 AND time < $4 AND quality = ANY($5)
                  GROUP BY 1 ORDER BY 1`,
                [machineId, sensor, span.from, span.to, qualities, `${v.INTERVALS[interval].seconds} seconds`],
            )).rows;
        }
        const summary = (await db.query(
            `SELECT quality, min(value) AS min, avg(value) AS avg, max(value) AS max, count(*)::int AS count
               FROM telemetry WHERE machine_id = $1 AND sensor_name = $2 AND time >= $3 AND time < $4
              GROUP BY quality`,
            [machineId, sensor, span.from, span.to],
        )).rows;
        res.json({
            machine_id: machineId,
            sensor,
            unit: sensorRow ? sensorRow.unit : "h",
            from: span.from.toISOString(),
            to: span.to.toISOString(),
            interval,
            timezone: "UTC",
            qualities,
            limits: sensorRow ? registry.alarmLimits(sensorRow) : null,
            points: rows.map((row) => ({ t: row.bucket, avg: row.avg === null ? null : Number(row.avg), min: Number(row.min), max: Number(row.max), count: Number(row.count) })),
            summary_by_quality: summary.map((row) => ({ quality: row.quality, min: Number(row.min), avg: Number(row.avg), max: Number(row.max), count: row.count })),
        });
    }));

    router.get("/v1/telemetry/export.csv", guard("analytics.read", async (req, res) => {
        const machineId = v.machineId(req.query.machine_id);
        const sensor = v.sensor(req.query.sensor);
        const span = v.range(req.query, { defaultHours: 1, maxDays: 7 });
        const result = await db.query(
            `SELECT time, machine_id, sensor_name, value, unit, quality, source_event_id FROM telemetry
              WHERE machine_id = $1 AND sensor_name = $2 AND time >= $3 AND time < $4 ORDER BY time LIMIT 10001`,
            [machineId, sensor, span.from, span.to],
        );
        if (result.rowCount > 10000) throw errors.validation("Export exceeds 10,000 rows; narrow the time range.");
        const escape = (value) => `"${String(value).replace(/"/g, '""')}"`;
        const lines = ["time_utc,machine_id,sensor,value,unit,quality,source_event_id"];
        for (const row of result.rows) {
            lines.push([new Date(row.time).toISOString(), row.machine_id, row.sensor_name, row.value, row.unit, row.quality, row.source_event_id].map(escape).join(","));
        }
        res.set("Content-Type", "text/csv; charset=utf-8");
        res.set("Content-Disposition", `attachment; filename="${machineId}-${sensor}.csv"`);
        res.send(lines.join("\n"));
    }));
};

module.exports.freshness = freshness;
module.exports.machineList = machineList;
