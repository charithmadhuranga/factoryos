"use strict";

const path = require("path");
const contracts = require("../lib/contracts");
const registry = require("../lib/registry");

contracts.load(path.join(__dirname, "..", "..", "contracts", "v1"));

/** Loads the real machine configuration into the in-memory registry without a database. */
function loadRegistryFromConfig() {
    const machines = registry.readMachinesConfig(path.join(__dirname, "..", "..", "simulator", "config", "machines.yaml"));
    registry.state.machines = new Map();
    registry.state.devices = new Map();
    registry.state.sensors = new Map();
    for (const machine of machines) {
        registry.state.machines.set(machine.machine_id, { machine_id: machine.machine_id, name: machine.name, status: "RUNNING", profile: "normal" });
        registry.state.devices.set(machine.device_id, { device_id: machine.device_id, machine_id: machine.machine_id });
        for (const sensor of machine.sensors) {
            const alarm = sensor.alarm || {};
            registry.state.sensors.set(`${machine.machine_id}:${sensor.name}`, {
                sensor_id: `${machine.machine_id}.${sensor.name}`,
                machine_id: machine.machine_id,
                sensor_name: sensor.name,
                unit: sensor.unit,
                min_warn: alarm.warning_low ?? null,
                max_warn: alarm.warning_high ?? null,
                min_crit: alarm.critical_low ?? null,
                max_crit: alarm.critical_high ?? null,
                hysteresis: alarm.hysteresis ?? 0,
                cooldown_sec: alarm.cooldown_sec ?? 0,
                enabled: true,
            });
        }
    }
    return machines;
}

function catalog() {
    loadRegistryFromConfig();
    const machines = new Set(registry.machineIds());
    const sensors = new Map();
    for (const id of machines) sensors.set(id, new Set(registry.sensorsFor(id).map((row) => row.sensor_name)));
    return { machines, sensors };
}

/** A simple-mode rule: temperature on M001 > 80 for 30 s → notify. */
function temperatureRule(overrides = {}) {
    return {
        schema_version: 1,
        nodes: [
            { id: "trigger", type: "trigger", kind: "telemetry", config: { machine_ids: ["M001"], sensor: "temperature" }, position: { x: 60, y: 80 } },
            { id: "condition1", type: "condition", config: { field: "value", operator: "gt", value: 80 }, position: { x: 290, y: 80 } },
            { id: "delay1", type: "delay", config: { mode: "duration", seconds: 30 }, position: { x: 520, y: 80 } },
            { id: "action1", type: "action", kind: "create_notification", config: { severity: "WARNING", title: "Motor hot" }, position: { x: 750, y: 80 } },
        ],
        edges: [
            { from: "trigger", to: "condition1" },
            { from: "condition1", to: "delay1" },
            { from: "delay1", to: "action1" },
        ],
        settings: { cooldown_sec: 0 },
        ...overrides,
    };
}

function telemetryEvent(machineId, sensor, value, extra = {}) {
    return {
        kind: "telemetry",
        event_id: `evt-${machineId}-${sensor}-${Math.random().toString(16).slice(2)}`,
        machine_id: machineId,
        sensor,
        fields: { value, quality: "GOOD", machine_state: "RUNNING" },
        origin: null,
        ...extra,
    };
}

module.exports = { catalog, loadRegistryFromConfig, telemetryEvent, temperatureRule };
