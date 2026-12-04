"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { loadRegistryFromConfig } = require("./helpers");
const { validateEvent } = require("../lib/telemetry");
const v = require("../lib/api/validate");
const { shiftFor } = require("../lib/production");

loadRegistryFromConfig();

function telemetry(overrides = {}) {
    return {
        schema_version: 1,
        event_id: "sim-M001-boot-000000000001",
        machine_id: "M001",
        device_id: "conveyor_motor_01",
        timestamp: new Date().toISOString(),
        machine_state: "RUNNING",
        operating_hours: 1.5,
        measurements: {
            rpm: { value: 1450, unit: "rpm", quality: "GOOD" },
            temperature: { value: 58.2, unit: "Cel", quality: "GOOD" },
            vibration: { value: 2.4, unit: "mm/s", quality: "GOOD" },
        },
        ...overrides,
    };
}

test("valid normalized telemetry passes contract and mapping validation", () => {
    assert.equal(validateEvent(telemetry(), "M001"), null);
});

test("malformed or mismatched telemetry is rejected with an explicit reason", () => {
    assert.equal(validateEvent({ ...telemetry(), measurements: {} }, "M001").code, "SCHEMA_INVALID");
    assert.equal(validateEvent(telemetry(), "M002").code, "TOPIC_MISMATCH");
    assert.equal(validateEvent(telemetry({ machine_id: "M099" }), "M099").code, "UNKNOWN_MACHINE");
    assert.equal(validateEvent(telemetry({ device_id: "industrial_pump_01" }), "M001").code, "DEVICE_MISMATCH");
    assert.equal(validateEvent(telemetry({ timestamp: new Date(Date.now() + 3600e3).toISOString() }), "M001").code, "FUTURE_TIMESTAMP");
    const wrongUnit = telemetry();
    wrongUnit.measurements.temperature.unit = "F";
    assert.equal(validateEvent(wrongUnit, "M001").code, "UNIT_MISMATCH");
    const unknownSensor = telemetry();
    unknownSensor.measurements.pressure = { value: 1, unit: "kPa", quality: "GOOD" };
    assert.equal(validateEvent(unknownSensor, "M001").code, "UNKNOWN_SENSOR");
    const stringValue = telemetry();
    stringValue.measurements.rpm.value = "1450";
    assert.equal(validateEvent(stringValue, "M001").code, "SCHEMA_INVALID");
});

test("query ranges and aggregation intervals are bounded server-side", () => {
    const now = new Date();
    const hourAgo = new Date(now.getTime() - 3600e3).toISOString();
    assert.equal(v.interval(undefined, v.range({ from: hourAgo, to: now.toISOString() })), "1m");
    const month = v.range({ from: new Date(now.getTime() - 30 * 86400e3).toISOString(), to: now.toISOString() });
    assert.equal(v.interval("auto", month), "1h");
    assert.throws(() => v.interval("1m", month), /coarser interval/);
    assert.throws(() => v.interval("raw", month), /coarser interval/);
    assert.throws(() => v.interval("7m", month), /interval must be one of/);
    assert.throws(() => v.range({ from: now.toISOString(), to: hourAgo }), /earlier/);
    assert.throws(() => v.range({ from: "2020-01-01T00:00:00Z", to: now.toISOString() }, { maxDays: 90 }), /may not exceed 90 days/);
    assert.throws(() => v.range({ from: "yesterday" }), /ISO 8601/);
});

test("identifiers, pagination, and numbers are validated at the boundary", () => {
    assert.throws(() => v.machineId("M1; DROP TABLE"), /machine_id/);
    assert.throws(() => v.uuid("not-a-uuid"), /UUID/);
    assert.deepEqual(v.page({ page: "2", page_size: "10" }), { page: 2, size: 10, offset: 10 });
    assert.throws(() => v.page({ page_size: "5000" }), /page_size/);
    assert.throws(() => v.number(Number.POSITIVE_INFINITY, "x"), /finite/);
    assert.equal(v.number(null, "x", { optional: true }), null);
});

test("production shifts map UTC hours to configured shift starts", () => {
    const shifts = [{ name: "A", start_hour_utc: 6 }, { name: "B", start_hour_utc: 14 }, { name: "C", start_hour_utc: 22 }];
    assert.equal(shiftFor(new Date("2026-12-04T05:00:00Z"), shifts), "C");
    assert.equal(shiftFor(new Date("2026-12-04T06:00:00Z"), shifts), "A");
    assert.equal(shiftFor(new Date("2026-12-04T14:30:00Z"), shifts), "B");
    assert.equal(shiftFor(new Date("2026-12-04T23:00:00Z"), shifts), "C");
});

test("committed flows.json matches the generator and every wire and link resolves", () => {
    execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "generate-flows.js"), "--check"]);
    const flows = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "flows.json"), "utf8"));
    const ids = new Set(flows.map((node) => node.id));
    for (const node of flows) {
        for (const target of (node.wires || []).flat()) assert.ok(ids.has(target), `${node.id} → ${target}`);
        for (const target of node.links || []) assert.ok(ids.has(target), `${node.id} link → ${target}`);
        for (const target of node.scope || []) assert.ok(ids.has(target), `${node.id} scope → ${target}`);
    }
    const broker = flows.find((node) => node.type === "mqtt-broker");
    assert.equal(broker.credentials, undefined, "broker credentials are never committed");
    assert.ok(flows.filter((node) => node.type === "mqtt in").every((node) => node.qos === "1"));
    const commandTopics = flows.filter((node) => node.type === "mqtt in").map((node) => node.topic);
    assert.ok(!commandTopics.some((topic) => topic.includes("command")), "Node-RED does not subscribe to command topics");
});
