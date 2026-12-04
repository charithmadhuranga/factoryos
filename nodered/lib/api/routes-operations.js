"use strict";

const http = require("http");
const audit = require("../audit");
const db = require("../db");
const errors = require("../errors");
const registry = require("../registry");
const { freshness } = require("./routes-monitor");
const v = require("./validate");

const MAINTENANCE_STATUS = ["PLANNED", "IN_PROGRESS", "COMPLETED", "CANCELLED"];
const MAINTENANCE_TYPES = ["PREVENTIVE", "CORRECTIVE", "INSPECTION", "CALIBRATION"];

/** Minimal JSON client for the EdgeX v3 REST API on the private network. */
function edgexRequest(baseUrl, method, path, body) {
    return new Promise((resolve, reject) => {
        const url = new URL(path, baseUrl);
        const payload = body ? JSON.stringify(body) : null;
        const request = http.request(url, {
            method,
            timeout: 4000,
            headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {},
        }, (response) => {
            let raw = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => {
                raw += chunk;
                if (raw.length > 2_000_000) request.destroy(new Error("response too large"));
            });
            response.on("end", () => {
                try {
                    resolve({ status: response.statusCode, body: raw ? JSON.parse(raw) : null });
                } catch {
                    resolve({ status: response.statusCode, body: null });
                }
            });
        });
        request.on("timeout", () => request.destroy(Object.assign(new Error("EdgeX request timed out"), { code: "ETIMEDOUT" })));
        request.on("error", reject);
        if (payload) request.write(payload);
        request.end();
    });
}

module.exports = function routes(router, ctx, { guard }) {
    const staleSec = ctx.config.staleTimeoutSec;

    // ---- Energy ---------------------------------------------------------------
    router.get("/v1/energy", guard("monitor.read", async (req, res) => {
        const span = v.range(req.query, { defaultHours: 6, maxDays: 90 });
        const interval = v.interval(req.query.interval, span);
        const bucket = interval === "raw" ? "1 minute" : `${v.INTERVALS[interval].seconds} seconds`;
        const meters = registry.machineIds().filter((id) => registry.sensor(id, "kwh"));
        const latest = await db.query(
            `SELECT s.machine_id, s.sensor_name, s.last_value, s.unit, s.last_quality, s.last_seen_at
               FROM sensors s WHERE s.machine_id = ANY($1) AND s.sensor_name IN ('kw', 'kwh', 'voltage', 'current', 'power_factor')`,
            [meters],
        );
        const series = await db.query(
            `SELECT time_bucket($4::interval, recorded_at) AS bucket, machine_id,
                    avg(kw) AS kw_avg, max(kw) AS kw_max, sum(kwh_delta) AS kwh, avg(voltage) AS voltage,
                    avg(current) AS current, avg(power_factor) AS power_factor,
                    count(*)::int AS samples, count(*) FILTER (WHERE kwh_delta IS NULL)::int AS gaps
               FROM energy_records WHERE machine_id = ANY($1) AND recorded_at >= $2 AND recorded_at < $3
              GROUP BY 1, 2 ORDER BY 1`,
            [meters, span.from, span.to, bucket],
        );
        const loads = await db.query(
            `SELECT s.machine_id, m.name, m.production_line AS area, s.last_value AS current_a, s.last_quality, s.last_seen_at
               FROM sensors s JOIN machines m ON m.machine_id = s.machine_id
              WHERE s.sensor_name = 'current' AND NOT (s.machine_id = ANY($1))`,
            [meters],
        );
        const total = series.rows.reduce((sum, row) => sum + (row.kwh === null ? 0 : Number(row.kwh)), 0);
        res.json({
            from: span.from.toISOString(),
            to: span.to.toISOString(),
            interval,
            timezone: "UTC",
            semantics: {
                kwh: "Delta of the power meter's cumulative kWh register between consecutive GOOD readings. Gaps (no baseline or counter reset) are excluded, not zero-filled.",
                kw: "Instantaneous active power reported by the meter, averaged per bucket.",
                area_breakdown: "Only one power meter (factory feed) is installed. Per-area energy is not measured; machine current draw is shown for context only.",
            },
            meters: meters.map((machineId) => ({
                machine_id: machineId,
                name: registry.machine(machineId).name,
                readings: latest.rows.filter((row) => row.machine_id === machineId).map((row) => ({
                    sensor: row.sensor_name, value: row.last_value, unit: row.unit, quality: row.last_quality, freshness: freshness(row.last_seen_at, staleSec),
                })),
            })),
            total_kwh: series.rows.length ? Number(total.toFixed(3)) : null,
            series: series.rows.map((row) => ({
                t: row.bucket,
                machine_id: row.machine_id,
                kw_avg: row.kw_avg === null ? null : Number(row.kw_avg),
                kw_max: row.kw_max === null ? null : Number(row.kw_max),
                kwh: row.kwh === null ? null : Number(row.kwh),
                voltage: row.voltage === null ? null : Number(row.voltage),
                current: row.current === null ? null : Number(row.current),
                power_factor: row.power_factor === null ? null : Number(row.power_factor),
                samples: row.samples,
                gaps: row.gaps,
            })),
            machine_loads: loads.rows.map((row) => ({ ...row, freshness: freshness(row.last_seen_at, staleSec) })),
        });
    }));

    // ---- Production -----------------------------------------------------------
    router.get("/v1/production", guard("monitor.read", async (req, res) => {
        const span = v.range(req.query, { defaultHours: 24, maxDays: 90 });
        const records = await db.query(
            `SELECT p.machine_id, m.name, p.production_line, p.shift, p.period_start, p.period_end, p.units_produced,
                    p.good_units, p.scrap_units, p.running_sec, p.downtime_sec, p.recorded_at, p.source,
                    (p.period_end > now()) AS partial
               FROM production_records p JOIN machines m ON m.machine_id = p.machine_id
              WHERE p.period_start >= $1 AND p.period_start < $2 ORDER BY p.period_start, p.machine_id`,
            [span.from, span.to],
        );
        const summarize = (rows) => {
            const units = rows.reduce((sum, row) => sum + row.units_produced, 0);
            const good = rows.reduce((sum, row) => sum + row.good_units, 0);
            const scrap = rows.reduce((sum, row) => sum + row.scrap_units, 0);
            const running = rows.reduce((sum, row) => sum + row.running_sec, 0);
            const downtime = rows.reduce((sum, row) => sum + row.downtime_sec, 0);
            return {
                units, good, scrap, running_sec: running, downtime_sec: downtime,
                yield_pct: units ? Number(((good / units) * 100).toFixed(1)) : null,
                utilization_pct: running + downtime ? Number(((running / (running + downtime)) * 100).toFixed(1)) : null,
                periods: rows.length, partial_periods: rows.filter((row) => row.partial).length,
            };
        };
        const group = (key) => {
            const map = new Map();
            for (const row of records.rows) {
                const k = row[key];
                if (!map.has(k)) map.set(k, []);
                map.get(k).push(row);
            }
            return [...map.entries()].map(([name, rows]) => ({ [key]: name, ...summarize(rows) }));
        };
        res.json({
            from: span.from.toISOString(),
            to: span.to.toISOString(),
            timezone: "UTC",
            source: "Hourly deltas of simulator part counters (parts_produced, parts_scrapped) and cumulative running hours. Only CNC machines report production.",
            reporting_interval: "1 hour; the current hour is partial",
            totals: records.rowCount ? summarize(records.rows) : null,
            by_machine: group("machine_id").map((row) => ({ ...row, name: registry.machine(row.machine_id) ? registry.machine(row.machine_id).name : row.machine_id })),
            by_shift: group("shift"),
            by_line: group("production_line"),
            records: records.rows,
        });
    }));

    // ---- Maintenance ----------------------------------------------------------
    router.get("/v1/maintenance", guard("maintenance.read", async (req, res) => {
        const machineId = v.machineId(req.query.machine_id, { optional: true });
        const status = v.oneOf(req.query.status, MAINTENANCE_STATUS, "status", { optional: true });
        const { size, offset, page } = v.page(req.query, { maxSize: 100, defaultSize: 50 });
        const result = await db.query(
            `SELECT mt.*, m.name AS machine_name, u.username AS performed_by_name, c.username AS created_by_name
               FROM maintenance mt JOIN machines m ON m.machine_id = mt.machine_id
               LEFT JOIN users u ON u.id = mt.performed_by LEFT JOIN users c ON c.id = mt.created_by
              WHERE ($1::text IS NULL OR mt.machine_id = $1) AND ($2::text IS NULL OR mt.status = $2)
              ORDER BY coalesce(mt.scheduled_at, mt.created_at) DESC LIMIT $3 OFFSET $4`,
            [machineId, status, size, offset],
        );
        res.json({ records: result.rows, page, page_size: size, types: MAINTENANCE_TYPES, statuses: MAINTENANCE_STATUS });
    }));

    const parseMaintenance = (body, partial = false) => {
        const out = {};
        if (!partial || body.machine_id !== undefined) {
            out.machine_id = v.machineId(body.machine_id);
            if (!registry.machine(out.machine_id)) throw errors.notFound("Machine");
        }
        if (!partial || body.maintenance_type !== undefined) out.maintenance_type = v.oneOf(body.maintenance_type, MAINTENANCE_TYPES, "maintenance_type");
        if (!partial || body.summary !== undefined) out.summary = v.text(body.summary, "summary", { min: 3, max: 200 });
        if (body.notes !== undefined) out.notes = v.text(body.notes, "notes", { max: 2000 });
        if (body.status !== undefined) out.status = v.oneOf(body.status, MAINTENANCE_STATUS, "status");
        if (body.scheduled_at !== undefined) out.scheduled_at = body.scheduled_at === null ? null : v.timestamp(body.scheduled_at, "scheduled_at");
        if (body.completed_at !== undefined) out.completed_at = body.completed_at === null ? null : v.timestamp(body.completed_at, "completed_at");
        if (body.cost !== undefined) out.cost = body.cost === null ? null : v.number(body.cost, "cost", { min: 0, max: 1e9 });
        if (out.scheduled_at && out.completed_at && out.completed_at < out.scheduled_at) {
            throw errors.validation("completed_at must not be before scheduled_at.");
        }
        if (out.status === "COMPLETED" && out.completed_at === undefined) out.completed_at = new Date();
        return out;
    };

    router.post("/v1/maintenance", guard("maintenance.manage", async (req, res) => {
        const data = parseMaintenance(v.body(req));
        const row = await db.tx(async (client) => {
            const inserted = await client.query(
                `INSERT INTO maintenance (machine_id, maintenance_type, summary, notes, status, scheduled_at, completed_at, cost, created_by, performed_by)
                 VALUES ($1, $2, $3, coalesce($4, ''), coalesce($5, 'PLANNED'), $6, $7, $8, $9, $9) RETURNING *`,
                [data.machine_id, data.maintenance_type, data.summary, data.notes ?? null, data.status ?? null, data.scheduled_at ?? null, data.completed_at ?? null, data.cost ?? null, req.session.user.id],
            );
            await audit.record({ client, user: req.session.user, action: "maintenance.created", resourceType: "maintenance", resourceId: inserted.rows[0].id, payload: { machine_id: data.machine_id, summary: data.summary }, ip: req.clientIp });
            return inserted.rows[0];
        });
        res.status(201).json({ record: row });
    }));

    router.patch("/v1/maintenance/:id", guard("maintenance.manage", async (req, res) => {
        const id = v.int(req.params.id, "id", { min: 1 });
        const data = parseMaintenance(v.body(req), true);
        const fields = Object.keys(data);
        if (!fields.length) throw errors.validation("No changes supplied.");
        const allowed = ["machine_id", "maintenance_type", "summary", "notes", "status", "scheduled_at", "completed_at", "cost"];
        const sets = fields.filter((field) => allowed.includes(field)).map((field, index) => `${field} = $${index + 2}`);
        const row = await db.tx(async (client) => {
            const updated = await client.query(
                `UPDATE maintenance SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`,
                [id, ...fields.map((field) => data[field])],
            );
            if (!updated.rowCount) throw errors.notFound("Maintenance record");
            await audit.record({ client, user: req.session.user, action: "maintenance.updated", resourceType: "maintenance", resourceId: id, payload: { changes: fields }, ip: req.clientIp });
            return updated.rows[0];
        });
        res.json({ record: row });
    }));

    router.get("/v1/machines/:id/timeline", guard("maintenance.read", async (req, res) => {
        const machineId = v.machineId(req.params.id);
        const span = v.range(req.query, { defaultHours: 24 * 7, maxDays: 90 });
        const result = await db.query(
            `SELECT * FROM (
                SELECT 'alarm' AS kind, triggered_at AS at, severity, message AS title, status AS detail FROM alarms
                 WHERE machine_id = $1 AND triggered_at >= $2 AND triggered_at < $3
                UNION ALL
                SELECT 'event', occurred_at, NULL, event_type, coalesce(details_json->>'state', details_json->>'message', '') FROM machine_events
                 WHERE machine_id = $1 AND occurred_at >= $2 AND occurred_at < $3
                UNION ALL
                SELECT 'maintenance', coalesce(completed_at, scheduled_at, created_at), NULL, summary, status FROM maintenance
                 WHERE machine_id = $1 AND coalesce(completed_at, scheduled_at, created_at) >= $2 AND coalesce(completed_at, scheduled_at, created_at) < $3
                UNION ALL
                SELECT 'command', requested_at, NULL, action, status FROM commands
                 WHERE machine_id = $1 AND requested_at >= $2 AND requested_at < $3
             ) timeline ORDER BY at DESC LIMIT 300`,
            [machineId, span.from, span.to],
        );
        res.json({ machine_id: machineId, from: span.from.toISOString(), to: span.to.toISOString(), items: result.rows });
    }));

    // ---- Devices (EdgeX) ------------------------------------------------------
    router.get("/v1/devices", guard("devices.read", async (req, res) => {
        const devices = await db.query(
            `SELECT d.device_id, d.machine_id, m.name AS machine_name, d.edgex_device_name, d.profile_name, d.protocol,
                    d.last_seen_at, d.metadata_json FROM devices d JOIN machines m ON m.machine_id = d.machine_id
              ORDER BY m.display_order`,
        );
        let edgexDevices = null;
        let edgexError = null;
        try {
            const response = await edgexRequest(ctx.config.edgex.coreMetadata, "GET", "/api/v3/device/all?limit=100");
            if (response.status === 200 && response.body && Array.isArray(response.body.devices)) {
                edgexDevices = new Map(response.body.devices.map((device) => [device.name, device]));
            } else {
                edgexError = `core-metadata returned HTTP ${response.status}`;
            }
        } catch (error) {
            edgexError = `core-metadata unavailable (${error.code || error.message})`;
        }
        const health = await db.query("SELECT * FROM service_health WHERE category = 'edgex' ORDER BY component");
        res.json({
            edgex_version: process.env.EDGEX_VERSION || "4.0.2",
            metadata_source: edgexDevices ? "EdgeX core-metadata (live)" : "FactoryOS provisioning records only",
            metadata_error: edgexError,
            devices: devices.rows.map((row) => {
                const live = edgexDevices ? edgexDevices.get(row.edgex_device_name) : null;
                return {
                    ...row,
                    data_freshness: freshness(row.last_seen_at, staleSec),
                    edgex: live
                        ? { provisioned: true, admin_state: live.adminState, operating_state: live.operatingState, service_name: live.serviceName, profile_name: live.profileName, labels: live.labels }
                        : { provisioned: edgexDevices ? false : null },
                    mapping_ok: live ? live.profileName === row.profile_name : null,
                };
            }),
            services: health.rows.map((row) => ({ ...row, stale: !row.last_check_at || Date.now() - new Date(row.last_check_at).getTime() > 60000 })),
        });
    }));

    router.post("/v1/devices/:id/admin-state", guard("devices.manage", async (req, res) => {
        const deviceId = String(req.params.id);
        if (!/^[a-z0-9_]{1,100}$/.test(deviceId)) throw errors.validation("Invalid device id.");
        const body = v.body(req);
        const adminState = v.oneOf(body.admin_state, ["LOCKED", "UNLOCKED"], "admin_state");
        if (body.confirm !== true) throw errors.validation("Confirm the EdgeX device state change.");
        const device = await db.query("SELECT * FROM devices WHERE device_id = $1", [deviceId]);
        if (!device.rowCount) throw errors.notFound("Device");
        let response;
        try {
            response = await edgexRequest(ctx.config.edgex.coreMetadata, "PATCH", "/api/v3/device", [
                { apiVersion: "v3", device: { name: device.rows[0].edgex_device_name, adminState } },
            ]);
        } catch (error) {
            throw errors.unavailable("edgex-core-metadata", "EdgeX core-metadata is unreachable; the device state was not changed.");
        }
        const itemStatus = Array.isArray(response.body) && response.body[0] ? response.body[0].statusCode : response.status;
        if (response.status >= 300 || itemStatus >= 300) {
            throw new errors.ApiError(502, "EDGEX_REJECTED", "EdgeX rejected the device update.", { status: itemStatus });
        }
        await audit.record({ user: req.session.user, action: "device.admin_state_changed", resourceType: "device", resourceId: deviceId, payload: { admin_state: adminState }, ip: req.clientIp });
        res.json({ device_id: deviceId, admin_state: adminState, note: "LOCKED devices stop producing EdgeX readings; telemetry from them will go stale." });
    }));

    // ---- System health --------------------------------------------------------
    router.get("/v1/system/health", guard("system.read", async (req, res) => {
        const result = await db.query("SELECT * FROM service_health ORDER BY category, component");
        const rejections = await db.query(
            `SELECT reason, topic, source_event_id, received_at FROM ingest_rejections ORDER BY received_at DESC LIMIT 20`,
        );
        const counts = await db.query(
            `SELECT (SELECT count(*)::int FROM ingest_rejections WHERE received_at > now() - interval '1 hour') AS rejections_1h,
                    (SELECT count(*)::int FROM ingested_events WHERE received_at > now() - interval '5 minutes') AS events_5m`,
        );
        const now = Date.now();
        res.json({
            checked_by: "Node-RED health monitor (dependency checks, heartbeats, and data freshness — not container status)",
            components: result.rows.map((row) => ({
                ...row,
                stale: !row.last_check_at || now - new Date(row.last_check_at).getTime() > 45000,
            })),
            ingest: { ...ctx.ingest.snapshot(), ...counts.rows[0] },
            realtime_clients: ctx.realtime.count(),
            recent_rejections: rejections.rows,
        });
    }));
};
