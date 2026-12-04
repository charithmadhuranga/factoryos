"use strict";

const http = require("http");
const db = require("./db");
const log = require("./log");
const contracts = require("./contracts");

const HEARTBEAT_STALE_SEC = 15;

function httpPing(url, timeoutMs = 3000) {
    return new Promise((resolve) => {
        const started = Date.now();
        const request = http.get(url, { timeout: timeoutMs }, (response) => {
            response.resume();
            resolve({ ok: response.statusCode === 200, status: response.statusCode, latency_ms: Date.now() - started });
        });
        request.on("timeout", () => {
            request.destroy();
            resolve({ ok: false, error: "timeout" });
        });
        request.on("error", (error) => resolve({ ok: false, error: error.code || "unreachable" }));
    });
}

class HealthMonitor {
    constructor({ config, sources, emit, now = () => new Date() }) {
        this.config = config;
        this.sources = sources; // {ingest, alarms, automation, commands} providing stats()
        this.emit = emit;
        this.now = now;
        this.mqttConnected = false;
        this.mqttStatusText = "not connected";
        this.machineHeartbeats = new Map();
        this.lastSnapshot = [];
    }

    onMqttStatus(status) {
        // Node-RED's MQTT nodes report i18n keys as text; green fill means connected.
        const fill = status && status.fill;
        const text = status && status.text ? String(status.text).split(".").pop() : "";
        this.mqttConnected = fill === "green";
        this.mqttStatusText = text || (this.mqttConnected ? "connected" : "disconnected");
    }

    /** Validates and records a heartbeat from factory/system/heartbeat/{source}/{id}. */
    onHeartbeat(topic, payload) {
        const error = contracts.check("heartbeat", payload);
        if (error) {
            log.warn("heartbeat.rejected", { topic, reason: error });
            return false;
        }
        if (payload.machine_id) {
            // Receivers judge freshness on their own clock (SPEC §5).
            this.machineHeartbeats.set(payload.machine_id, { receivedAt: this.now(), status: payload.status, source: payload.source });
        }
        return true;
    }

    async persistHeartbeats() {
        const entries = [...this.machineHeartbeats.entries()];
        if (!entries.length) return;
        await db.query(
            `UPDATE machines m SET last_heartbeat_at = v.received_at
               FROM (SELECT unnest($1::text[]) AS machine_id, unnest($2::timestamptz[]) AS received_at) v
              WHERE m.machine_id = v.machine_id`,
            [entries.map(([id]) => id), entries.map(([, value]) => value.receivedAt)],
        );
    }

    async check() {
        const now = this.now();
        const components = [];
        const add = (component, category, status, reason, details = {}) =>
            components.push({ component, category, status, reason, details });

        // Database
        let dbOk = false;
        try {
            const latency = await db.ping();
            dbOk = true;
            add("timescaledb", "data", "HEALTHY", "Query succeeded", { latency_ms: latency, pool: db.status() });
        } catch (error) {
            add("timescaledb", "data", "UNHEALTHY", `Query failed: ${error.code || error.message}`.slice(0, 200), { pool: db.status() });
        }

        // Broker as seen by the application MQTT client
        add("mosquitto", "messaging", this.mqttConnected ? "HEALTHY" : "UNHEALTHY", this.mqttConnected ? "Application client connected" : `Application client ${this.mqttStatusText}`);

        // Normalized export path: freshness of EdgeX-normalized telemetry reaching the app
        const ingest = this.sources.ingest ? this.sources.ingest.snapshot() : null;
        const lastAccepted = ingest && ingest.lastAcceptedAt ? ingest.lastAcceptedAt : null;
        const exportAge = lastAccepted ? (now - lastAccepted) / 1000 : null;
        add(
            "normalized-export",
            "edgex",
            exportAge === null ? "UNKNOWN" : exportAge <= this.config.staleTimeoutSec ? "HEALTHY" : "UNHEALTHY",
            exportAge === null ? "No normalized telemetry received since start" : `Last normalized event ${Math.round(exportAge)} s ago`,
            { accepted: ingest ? ingest.accepted : 0, duplicates: ingest ? ingest.duplicates : 0, rejected: ingest ? ingest.rejected : 0, deferred_queue: ingest ? ingest.queued : 0, dropped: ingest ? ingest.dropped : 0 },
        );

        // EdgeX services expose /api/v3/ping
        const edgex = this.config.edgex;
        const pings = await Promise.all([
            ["edgex-core-keeper", edgex.coreKeeper],
            ["edgex-core-metadata", edgex.coreMetadata],
            ["edgex-core-data", edgex.coreData],
            ["edgex-device-mqtt", edgex.deviceMqtt],
            ["edgex-app-mqtt-export", edgex.appExport],
        ].map(async ([name, base]) => [name, await httpPing(`${base}/api/v3/ping`)]));
        for (const [name, result] of pings) {
            add(name, "edgex", result.ok ? "HEALTHY" : "UNHEALTHY", result.ok ? `Ping ${result.latency_ms} ms` : `Ping failed (${result.error || `HTTP ${result.status}`})`);
        }

        // Simulator liveness is per machine, never inferred from one process heartbeat.
        if (this.config.simulatorEnabled) {
            let fresh = 0;
            const stale = [];
            for (const [machineId, heartbeat] of this.machineHeartbeats) {
                if ((now - heartbeat.receivedAt) / 1000 <= HEARTBEAT_STALE_SEC) fresh += 1;
                else stale.push(machineId);
            }
            const expected = this.sources.machineCount ? this.sources.machineCount() : 0;
            const missing = expected - fresh;
            add(
                "simulator",
                "simulation",
                fresh === 0 ? "UNHEALTHY" : missing > 0 ? "DEGRADED" : "HEALTHY",
                fresh === 0 ? "No fresh machine heartbeats" : missing > 0 ? `${missing} machine heartbeat(s) stale` : `${fresh} machine heartbeats fresh`,
                { fresh, expected, stale },
            );
        }

        add("node-red", "application", "HEALTHY", "Flows running", { uptime_sec: Math.round(process.uptime()), rss_mb: Math.round(process.memoryUsage().rss / 1048576) });

        const automation = this.sources.automation ? this.sources.automation.stats() : null;
        if (automation) {
            const engine = this.sources.automation;
            const degraded = !dbOk || automation.queue > 150 || (engine.lastError && now - (engine.lastErrorAt || 0) < 60000);
            add("automation-executor", "application", !dbOk ? "UNHEALTHY" : degraded ? "DEGRADED" : "HEALTHY",
                !dbOk ? "Cannot persist executions while the database is unavailable" : `${automation.enabled_rules} enabled rule(s), queue ${automation.queue}`,
                automation);
        }
        const alarms = this.sources.alarms ? this.sources.alarms.stats() : null;
        if (alarms) {
            add("alarm-engine", "application", dbOk ? "HEALTHY" : "UNHEALTHY", dbOk ? `${alarms.open} open alarm(s)` : "Cannot persist alarm transitions", alarms);
        }

        this.lastSnapshot = components.map((component) => ({ ...component, last_check_at: now.toISOString() }));
        if (dbOk) {
            try {
                await this.persist(components, now);
                await this.persistHeartbeats();
            } catch (error) {
                log.warn("health.persist_failed", { error });
            }
        }
        this.emit(this.lastSnapshot);
        return this.lastSnapshot;
    }

    async persist(components, now) {
        for (const component of components) {
            await db.query(
                `INSERT INTO service_health (component, category, status, reason, details_json, last_check_at, last_ok_at)
                 VALUES ($1, $2, $3::text, $4, $5::jsonb, $6::timestamptz, CASE WHEN $3::text = 'HEALTHY' THEN $6::timestamptz ELSE NULL END)
                 ON CONFLICT (component) DO UPDATE SET
                    category = EXCLUDED.category, status = EXCLUDED.status, reason = EXCLUDED.reason,
                    details_json = EXCLUDED.details_json, last_check_at = EXCLUDED.last_check_at,
                    last_ok_at = CASE WHEN EXCLUDED.status = 'HEALTHY' THEN EXCLUDED.last_check_at ELSE service_health.last_ok_at END`,
                [component.component, component.category, component.status, component.reason, JSON.stringify(component.details || {}), now],
            );
        }
    }

    /** MQTT health snapshot payload for factory/system/health/nodered. */
    mqttSnapshot() {
        const worst = this.lastSnapshot.some((c) => c.status === "UNHEALTHY") ? "UNHEALTHY"
            : this.lastSnapshot.some((c) => c.status === "DEGRADED") ? "DEGRADED" : "HEALTHY";
        return {
            schema_version: 1,
            source: "nodered",
            service_name: "factoryos-app",
            timestamp: this.now().toISOString(),
            status: worst,
            details: Object.fromEntries(this.lastSnapshot.map((c) => [c.component, c.status])),
        };
    }
}

module.exports = { HealthMonitor, httpPing };
