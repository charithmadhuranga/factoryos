"use strict";

const fs = require("fs");
const yaml = require("js-yaml");
const db = require("./db");
const log = require("./log");

// In-memory view of machines, devices, and sensor alarm configuration.
const state = {
    machines: new Map(), // machine_id -> machine row
    devices: new Map(), // device_id -> device row
    sensors: new Map(), // `${machine_id}:${sensor}` -> sensor row
    loadedAt: null,
};

const LIMIT_COLUMNS = {
    warning_low: "min_warn",
    critical_low: "min_crit",
    warning_high: "max_warn",
    critical_high: "max_crit",
};

function readMachinesConfig(path) {
    const document = yaml.load(fs.readFileSync(path, "utf8"));
    if (!document || document.schema_version !== 1 || !Array.isArray(document.machines)) {
        throw new Error("machines.yaml must be schema_version 1 with a machines list.");
    }
    return document.machines;
}

function readDevicesConfig(path) {
    const document = yaml.load(fs.readFileSync(path, "utf8"));
    const list = document && Array.isArray(document.deviceList) ? document.deviceList : [];
    const byName = new Map();
    for (const device of list) byName.set(device.name, device);
    return byName;
}

/**
 * Upserts configured machines/devices/sensors. Identity, units, and valid ranges
 * follow configuration; alarm limits are only seeded so engineer edits persist.
 */
async function seedFromConfig(machinesPath, devicesPath) {
    const machines = readMachinesConfig(machinesPath);
    const devices = fs.existsSync(devicesPath) ? readDevicesConfig(devicesPath) : new Map();
    await db.tx(async (client) => {
        let order = 0;
        for (const machine of machines) {
            order += 1;
            const temperature = machine.sensors.find((sensor) => sensor.name === "temperature");
            const vibration = machine.sensors.find((sensor) => sensor.name === "vibration");
            await client.query(
                `INSERT INTO machines (machine_id, name, production_line, machine_type, nominal_rpm, max_temp_c,
                                       max_vibration, metadata_json, display_order)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
                 ON CONFLICT (machine_id) DO UPDATE SET
                    name = EXCLUDED.name, production_line = EXCLUDED.production_line,
                    machine_type = EXCLUDED.machine_type, nominal_rpm = EXCLUDED.nominal_rpm,
                    max_temp_c = EXCLUDED.max_temp_c, max_vibration = EXCLUDED.max_vibration,
                    metadata_json = EXCLUDED.metadata_json, display_order = EXCLUDED.display_order,
                    updated_at = now()`,
                [
                    machine.machine_id,
                    machine.name,
                    machine.area,
                    machine.machine_type,
                    machine.nominal_rpm,
                    temperature && temperature.alarm ? temperature.alarm.critical_high ?? null : null,
                    vibration && vibration.alarm ? vibration.alarm.critical_high ?? null : null,
                    JSON.stringify({ production: machine.production || null }),
                    order,
                ],
            );
            const edgexDevice = devices.get(machine.device_id);
            await client.query(
                `INSERT INTO devices (device_id, machine_id, edgex_device_name, profile_name, protocol, metadata_json)
                 VALUES ($1, $2, $3, $4, 'mqtt', $5::jsonb)
                 ON CONFLICT (device_id) DO UPDATE SET
                    machine_id = EXCLUDED.machine_id, edgex_device_name = EXCLUDED.edgex_device_name,
                    profile_name = EXCLUDED.profile_name, metadata_json = EXCLUDED.metadata_json`,
                [
                    machine.device_id,
                    machine.machine_id,
                    edgexDevice ? edgexDevice.name : machine.device_id,
                    edgexDevice ? edgexDevice.profileName : "FactoryOS-Machine",
                    JSON.stringify({
                        description: edgexDevice ? edgexDevice.description : "",
                        command_topic: edgexDevice && edgexDevice.protocols && edgexDevice.protocols.mqtt
                            ? edgexDevice.protocols.mqtt.CommandTopic
                            : null,
                    }),
                ],
            );
            for (const sensor of machine.sensors) {
                const alarm = sensor.alarm || {};
                await client.query(
                    `INSERT INTO sensors (sensor_id, machine_id, device_id, sensor_name, unit, min_warn, max_warn,
                                          min_crit, max_crit, hysteresis, cooldown_sec, valid_min, valid_max, metadata_json)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
                     ON CONFLICT (sensor_id) DO UPDATE SET
                        unit = EXCLUDED.unit, valid_min = EXCLUDED.valid_min, valid_max = EXCLUDED.valid_max,
                        metadata_json = EXCLUDED.metadata_json`,
                    [
                        `${machine.machine_id}.${sensor.name}`,
                        machine.machine_id,
                        machine.device_id,
                        sensor.name,
                        sensor.unit,
                        alarm.warning_low ?? null,
                        alarm.warning_high ?? null,
                        alarm.critical_low ?? null,
                        alarm.critical_high ?? null,
                        alarm.hysteresis ?? 0,
                        alarm.cooldown_sec ?? 0,
                        sensor.minimum,
                        sensor.maximum,
                        JSON.stringify({ nominal: sensor.nominal, counter: sensor.name.startsWith("parts_") || sensor.name === "kwh" }),
                    ],
                );
            }
        }
    });
    log.info("registry.seeded", { machines: machines.length });
}

async function refresh() {
    const [machines, devices, sensors] = await Promise.all([
        db.query("SELECT * FROM machines ORDER BY display_order, machine_id"),
        db.query("SELECT * FROM devices"),
        db.query("SELECT * FROM sensors"),
    ]);
    state.machines = new Map(machines.rows.map((row) => [row.machine_id, row]));
    state.devices = new Map(devices.rows.map((row) => [row.device_id, row]));
    state.sensors = new Map(sensors.rows.map((row) => [`${row.machine_id}:${row.sensor_name}`, row]));
    state.loadedAt = new Date();
}

function machine(machineId) {
    return state.machines.get(machineId) || null;
}

function deviceForMachine(machineId) {
    for (const device of state.devices.values()) {
        if (device.machine_id === machineId) return device;
    }
    return null;
}

function sensor(machineId, sensorName) {
    return state.sensors.get(`${machineId}:${sensorName}`) || null;
}

function machineIds() {
    return [...state.machines.keys()];
}

function sensorsFor(machineId) {
    return [...state.sensors.values()].filter((row) => row.machine_id === machineId);
}

/** Converts a sensor row into the alarm limit shape used by the engine. */
function alarmLimits(row) {
    if (!row) return null;
    return {
        warning_low: row.min_warn,
        critical_low: row.min_crit,
        warning_high: row.max_warn,
        critical_high: row.max_crit,
        hysteresis: row.hysteresis || 0,
        cooldown_sec: row.cooldown_sec || 0,
        enabled: row.enabled,
    };
}

module.exports = {
    LIMIT_COLUMNS,
    alarmLimits,
    deviceForMachine,
    machine,
    machineIds,
    readMachinesConfig,
    refresh,
    seedFromConfig,
    sensor,
    sensorsFor,
    state,
};
