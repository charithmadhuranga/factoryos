"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { classify, inCooldown, thresholdMessage } = require("../lib/alarms");

const motor = { warning_high: 75, critical_high: 90, hysteresis: 3, cooldown_sec: 60 };
const voltage = { critical_low: 360, warning_low: 380, warning_high: 420, critical_high: 440, hysteresis: 2 };

test("classifies warning and critical threshold crossings", () => {
    assert.equal(classify(motor, 60, null), null);
    assert.deepEqual(classify(motor, 75, null), { severity: "WARNING", threshold: 75, direction: "high" });
    assert.deepEqual(classify(motor, 91.2, null), { severity: "CRITICAL", threshold: 90, direction: "high" });
});

test("hysteresis holds an open alarm until the value clears the band", () => {
    assert.equal(classify(motor, 73, "WARNING").severity, "WARNING", "73 is within 75 - 3");
    assert.equal(classify(motor, 72, "WARNING"), null, "72 clears the band");
    assert.equal(classify(motor, 73, null), null, "no alarm opens below the limit");
});

test("critical de-escalates to warning only after its own hysteresis band", () => {
    assert.equal(classify(motor, 88, "CRITICAL").severity, "CRITICAL");
    assert.equal(classify(motor, 86.5, "CRITICAL").severity, "WARNING");
    assert.equal(classify(motor, 71, "CRITICAL"), null);
});

test("low limits use mirrored hysteresis", () => {
    assert.equal(classify(voltage, 379, null).severity, "WARNING");
    assert.equal(classify(voltage, 355, null).severity, "CRITICAL");
    assert.equal(classify(voltage, 381, "WARNING").severity, "WARNING", "381 < 380 + 2");
    assert.equal(classify(voltage, 382.5, "WARNING"), null);
    assert.equal(classify(voltage, 445, null).severity, "CRITICAL");
});

test("disabled limits and non-finite values never raise alarms", () => {
    assert.equal(classify({ ...motor, enabled: false }, 120, null), null);
    assert.equal(classify(motor, Number.NaN, null), null);
    assert.equal(classify(null, 100, null), null);
});

test("cooldown suppresses re-raising for the configured window", () => {
    const resolved = new Date("2026-12-04T10:00:00Z");
    assert.equal(inCooldown(resolved, 60, new Date("2026-12-04T10:00:30Z")), true);
    assert.equal(inCooldown(resolved, 60, new Date("2026-12-04T10:01:01Z")), false);
    assert.equal(inCooldown(null, 60), false);
    assert.equal(inCooldown(resolved, 0, new Date("2026-12-04T10:00:01Z")), false);
});

test("threshold messages carry value, unit, comparator, and limit", () => {
    const message = thresholdMessage("Conveyor Motor 01", "temperature", 91.234, "Cel", { severity: "CRITICAL", threshold: 90, direction: "high" });
    assert.match(message, /Conveyor Motor 01: temperature 91\.23 Cel ≥ critical limit 90\.00 Cel/);
});
