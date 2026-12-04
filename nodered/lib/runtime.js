"use strict";

const auth = require("./auth");
const configModule = require("./config");
const contracts = require("./contracts");
const db = require("./db");
const log = require("./log");
const rbac = require("./rbac");
const registry = require("./registry");
const { AlarmEngine } = require("./alarms");
const { AutomationEngine } = require("./automation/engine");
const { CommandService } = require("./commands");
const { HealthMonitor } = require("./health");
const { RealtimeHub } = require("./realtime");
const { TelemetryIngestor } = require("./telemetry");
const api = require("./api");

/**
 * Process-wide FactoryOS application runtime. Node-RED nodes call start() and
 * then use the services; publishers are registered by the nodes that own the
 * corresponding MQTT output wires.
 */
const runtime = {
    started: null,
    isReady: false,
    publishers: { command: null, alarm: null },
    services: {},

    start(RED) {
        if (!this.started) {
            this.started = this.boot(RED).catch((error) => {
                log.error("runtime.start_failed", { error });
                this.started = null;
                throw error;
            });
        }
        return this.started;
    },

    async boot(RED) {
        const config = configModule.get();
        contracts.load(config.contractsDir);
        db.init(config.db);
        await waitForDatabase();
        await syncRoles();
        await registry.seedFromConfig(config.machinesConfig, config.devicesConfig);
        await registry.refresh();
        await seedUsers(config);

        const realtime = new RealtimeHub({ idleMinutes: config.sessionIdleMinutes });
        const ingest = new TelemetryIngestor();
        await ingest.loadEnergyBaseline();

        const commands = new CommandService({
            timeoutSec: config.commandTimeoutSec,
            publish: (msg) => (this.publishers.command ? this.publishers.command(msg) : false),
            emit: (event) => realtime.broadcast("command", event),
        });
        const alarms = new AlarmEngine({
            staleTimeoutSec: config.staleTimeoutSec,
            publish: (topic, payload) => this.publishers.alarm && this.publishers.alarm(topic, payload),
            emit: (event) => {
                realtime.broadcast("alarm", event);
                if (this.publishers.alarmEvent) this.publishers.alarmEvent(event);
            },
        });
        await alarms.load();
        const settings = await loadSettings();
        const automation = new AutomationEngine({
            commands,
            alarms,
            emit: (type, payload) => realtime.broadcast(type, payload),
            maxDepth: settings["automation.max_depth"] || 3,
            maxPerMinute: settings["automation.max_executions_per_minute"] || 30,
            commandTimeoutSec: config.commandTimeoutSec,
        });
        await automation.reload();
        const health = new HealthMonitor({
            config,
            sources: { ingest, alarms, automation, machineCount: () => registry.machineIds().length },
            emit: (snapshot) => realtime.broadcast("health", snapshot),
        });

        const ctx = { config, realtime, ingest, commands, alarms, automation, health, ready: () => this.isReady };
        this.services = ctx;
        if (RED && RED.httpNode) {
            RED.httpNode.use("/", api.build(ctx));
            log.info("api.mounted", { root: RED.settings.httpNodeRoot || "/" });
        }
        this.isReady = true;
        log.info("runtime.ready", { machines: registry.machineIds().length, enabled_rules: automation.rules.size });
        return ctx;
    },
};

async function waitForDatabase() {
    let delay = 1000;
    for (let attempt = 1; ; attempt += 1) {
        try {
            await db.ping();
            await db.query("SELECT 1 FROM automation_rules LIMIT 1");
            return;
        } catch (error) {
            log.warn("runtime.waiting_for_database", { attempt, error: error.code || error.message });
            await new Promise((resolve) => setTimeout(resolve, delay + Math.floor(Math.random() * 500)));
            delay = Math.min(delay * 2, 30000);
        }
    }
}

async function syncRoles() {
    for (const [name, permissions] of Object.entries(rbac.ROLE_PERMISSIONS)) {
        await db.query(
            "UPDATE roles SET permissions_json = $2::jsonb WHERE name = $1",
            [name, JSON.stringify(Object.fromEntries(permissions.map((permission) => [permission, true])))],
        );
    }
}

async function loadSettings() {
    const result = await db.query("SELECT setting_key, setting_value FROM system_settings");
    return Object.fromEntries(result.rows.map((row) => [row.setting_key, row.setting_value]));
}

async function ensureUser({ username, password, role, displayName, email }) {
    const existing = await db.query("SELECT 1 FROM users WHERE lower(username) = lower($1)", [username]);
    if (existing.rowCount) return false;
    const policy = auth.validatePassword(password);
    if (policy) {
        log.error("bootstrap.user_password_rejected", { username, reason: policy });
        return false;
    }
    await db.query(
        `INSERT INTO users (username, email, display_name, password_hash, role_id)
         SELECT $1, $2, $3, $4, id FROM roles WHERE name = $5`,
        [username, email, displayName, await auth.hashPassword(password), role],
    );
    await db.query(
        `INSERT INTO audit_logs (username, action, resource_type, resource_id, payload_json)
         VALUES ('system', 'user.bootstrapped', 'user', $1, $2::jsonb)`,
        [username, JSON.stringify({ role })],
    );
    log.info("bootstrap.user_created", { username, role });
    return true;
}

async function seedUsers(config) {
    const count = await db.query("SELECT count(*)::int AS count FROM users");
    if (count.rows[0].count === 0) {
        if (!config.bootstrapAdmin.password) {
            log.error("bootstrap.admin_missing", { message: "No users exist and FACTORYOS_ADMIN_PASSWORD is not set; nobody can sign in." });
        } else {
            await ensureUser({ username: config.bootstrapAdmin.username, password: config.bootstrapAdmin.password, role: "Administrator", displayName: "Administrator", email: `${config.bootstrapAdmin.username}@factoryos.local` });
        }
    }
    if (config.demoUsers) {
        if (config.demoUsers.engineer) await ensureUser({ username: "engineer", password: config.demoUsers.engineer, role: "Engineer", displayName: "Demo Engineer", email: "engineer@factoryos.local" });
        if (config.demoUsers.operator) await ensureUser({ username: "operator", password: config.demoUsers.operator, role: "Operator", displayName: "Demo Operator", email: "operator@factoryos.local" });
    }
}

/** Bounded cleanup of short-lived records. Audit, alarm, and command history are retained. */
async function housekeeping() {
    const results = {};
    results.sessions = (await db.query("DELETE FROM user_sessions WHERE expire < now() - interval '7 days' OR revoked_at < now() - interval '7 days'")).rowCount;
    results.rejections = (await db.query("DELETE FROM ingest_rejections WHERE received_at < now() - interval '14 days'")).rowCount;
    // The dedupe ledger only needs to outlive realistic redelivery windows.
    results.ingested_events = (await db.query(
        `DELETE FROM ingested_events WHERE source_event_id IN (
            SELECT source_event_id FROM ingested_events WHERE received_at < now() - interval '7 days' LIMIT 50000)`,
    )).rowCount;
    log.info("housekeeping.completed", results);
    return results;
}

module.exports = { runtime, housekeeping };
