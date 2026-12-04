"use strict";

const db = require("./db");
const log = require("./log");

/** Shift name for an hour bucket, using UTC start hours from system settings. */
function shiftFor(date, shifts) {
    const hour = date.getUTCHours();
    const ordered = [...shifts].sort((a, b) => a.start_hour_utc - b.start_hour_utc);
    let current = ordered[ordered.length - 1];
    for (const shift of ordered) if (hour >= shift.start_hour_utc) current = shift;
    return current.name;
}

/**
 * Derives hourly production records from the simulator's cumulative
 * parts_produced/parts_scrapped counters and running time from cumulative
 * operating_hours. Counter resets fall back to in-bucket deltas.
 */
async function aggregate({ hoursBack = 2, now = new Date() } = {}) {
    const settings = await db.query("SELECT setting_value FROM system_settings WHERE setting_key = 'production.shifts'");
    const shifts = settings.rows[0] ? settings.rows[0].setting_value : [{ name: "A", start_hour_utc: 0 }];
    const start = new Date(now);
    start.setUTCMinutes(0, 0, 0);
    start.setUTCHours(start.getUTCHours() - hoursBack + 1);
    const result = await db.query(
        `WITH buckets AS (
            SELECT generate_series($1::timestamptz, date_trunc('hour', $2::timestamptz), interval '1 hour') AS bucket
         ), producers AS (
            SELECT DISTINCT machine_id FROM sensors WHERE sensor_name = 'parts_produced'
         ), stats AS (
            SELECT p.machine_id, b.bucket, s.sensor_name,
                   max(t.value) AS last_value,
                   min(t.value) AS first_value,
                   (SELECT t2.value FROM telemetry t2
                     WHERE t2.machine_id = p.machine_id AND t2.sensor_name = s.sensor_name
                       AND t2.time < b.bucket AND t2.time > b.bucket - interval '1 day' AND t2.quality = 'GOOD'
                     ORDER BY t2.time DESC LIMIT 1) AS baseline
              FROM producers p
              CROSS JOIN buckets b
              CROSS JOIN (VALUES ('parts_produced'), ('parts_scrapped'), ('operating_hours')) AS s(sensor_name)
              JOIN telemetry t ON t.machine_id = p.machine_id AND t.sensor_name = s.sensor_name
                              AND t.time >= b.bucket AND t.time < b.bucket + interval '1 hour' AND t.quality = 'GOOD'
             GROUP BY p.machine_id, b.bucket, s.sensor_name
         )
         SELECT machine_id, bucket, sensor_name,
                CASE WHEN baseline IS NOT NULL AND baseline <= last_value THEN last_value - baseline
                     ELSE last_value - first_value END AS delta
           FROM stats`,
        [start, now],
    );
    const rows = new Map();
    for (const row of result.rows) {
        const key = `${row.machine_id}|${new Date(row.bucket).toISOString()}`;
        if (!rows.has(key)) rows.set(key, { machine_id: row.machine_id, bucket: new Date(row.bucket), produced: 0, scrapped: 0, runningSec: 0 });
        const entry = rows.get(key);
        if (row.sensor_name === "parts_produced") entry.produced = Math.max(0, Math.round(row.delta));
        if (row.sensor_name === "parts_scrapped") entry.scrapped = Math.max(0, Math.round(row.delta));
        if (row.sensor_name === "operating_hours") entry.runningSec = Math.max(0, Math.round(row.delta * 3600));
    }
    for (const entry of rows.values()) {
        const periodEnd = new Date(entry.bucket.getTime() + 3600 * 1000);
        const elapsedSec = Math.max(0, Math.round((Math.min(now.getTime(), periodEnd.getTime()) - entry.bucket.getTime()) / 1000));
        const scrap = Math.min(entry.scrapped, entry.produced);
        await db.query(
            `INSERT INTO production_records (machine_id, production_line, shift, units_produced, good_units, scrap_units,
                                             downtime_sec, recorded_at, period_start, period_end, running_sec, source)
             SELECT $1::text, m.production_line, $2, $3, $4, $5, $6, now(), $7, $8, $9, 'SIMULATOR_COUNTER'
               FROM machines m WHERE m.machine_id = $1::text
             ON CONFLICT (machine_id, period_start) WHERE period_start IS NOT NULL DO UPDATE SET
                units_produced = EXCLUDED.units_produced, good_units = EXCLUDED.good_units,
                scrap_units = EXCLUDED.scrap_units, downtime_sec = EXCLUDED.downtime_sec,
                running_sec = EXCLUDED.running_sec, recorded_at = now()`,
            [
                entry.machine_id,
                shiftFor(entry.bucket, shifts),
                entry.produced,
                entry.produced - scrap,
                scrap,
                Math.max(0, elapsedSec - entry.runningSec),
                entry.bucket,
                periodEnd,
                Math.min(entry.runningSec, elapsedSec || entry.runningSec),
            ],
        );
    }
    log.debug("production.aggregated", { records: rows.size });
    return rows.size;
}

module.exports = { aggregate, shiftFor };
