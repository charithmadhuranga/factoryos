"use strict";

const path = require("path");

const APP_ROOT = process.env.FACTORYOS_APP_ROOT || path.resolve(__dirname, "..");

function integer(name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}.`);
    }
    return value;
}

function required(name) {
    const value = process.env[name];
    if (!value) throw new Error(`Required environment variable ${name} is missing.`);
    return value;
}

function load() {
    return Object.freeze({
        appRoot: APP_ROOT,
        contractsDir: process.env.FACTORYOS_CONTRACTS_DIR || path.join(APP_ROOT, "contracts", "v1"),
        machinesConfig: process.env.FACTORYOS_MACHINES_CONFIG || path.join(APP_ROOT, "config", "machines.yaml"),
        devicesConfig: process.env.FACTORYOS_DEVICES_CONFIG || path.join(APP_ROOT, "config", "factoryos-devices.yml"),
        version: process.env.FACTORYOS_VERSION || "1.0.0",
        db: {
            host: process.env.POSTGRES_HOST || "timescaledb",
            port: integer("POSTGRES_PORT", 5432, { max: 65535 }),
            database: required("POSTGRES_DB"),
            user: process.env.FACTORYOS_DB_APP_USER || "factoryos_app",
            password: required("FACTORYOS_DB_APP_PASSWORD"),
            max: integer("FACTORYOS_DB_POOL_SIZE", 10, { max: 40 }),
        },
        cookieSecure: process.env.COOKIE_SECURE === "true",
        sessionTtlHours: integer("FACTORYOS_SESSION_TTL_HOURS", 12, { max: 168 }),
        sessionIdleMinutes: integer("FACTORYOS_SESSION_IDLE_MINUTES", 60, { max: 1440 }),
        commandTimeoutSec: integer("FACTORYOS_COMMAND_TIMEOUT_SEC", 10, { max: 120 }),
        staleTimeoutSec: integer("FACTORYOS_STALE_TIMEOUT_SEC", 30, { max: 3600 }),
        bootstrapAdmin: {
            username: process.env.FACTORYOS_ADMIN_USERNAME || "admin",
            password: process.env.FACTORYOS_ADMIN_PASSWORD || "",
        },
        demoUsers: process.env.FACTORYOS_SEED_DEMO_USERS === "true"
            ? {
                engineer: process.env.FACTORYOS_ENGINEER_PASSWORD || "",
                operator: process.env.FACTORYOS_OPERATOR_PASSWORD || "",
            }
            : null,
        edgex: {
            coreData: process.env.EDGEX_CORE_DATA_URL || "http://edgex-core-data:59880",
            coreMetadata: process.env.EDGEX_CORE_METADATA_URL || "http://edgex-core-metadata:59881",
            coreKeeper: process.env.EDGEX_CORE_KEEPER_URL || "http://edgex-core-keeper:59890",
            deviceMqtt: process.env.EDGEX_DEVICE_MQTT_URL || "http://edgex-device-mqtt:59982",
            appExport: process.env.EDGEX_APP_EXPORT_URL || "http://edgex-app-mqtt-export:59703",
        },
        simulatorEnabled: process.env.FACTORYOS_SIMULATOR_ENABLED !== "false",
    });
}

let cached;
module.exports = {
    get() {
        if (!cached) cached = load();
        return cached;
    },
    load,
    integer,
};
