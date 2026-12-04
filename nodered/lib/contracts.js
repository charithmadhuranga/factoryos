"use strict";

const fs = require("fs");
const path = require("path");
const Ajv2020 = require("ajv/dist/2020");
const addFormats = require("ajv-formats");

const SCHEMAS = {
    telemetry: "telemetry.schema.json",
    heartbeat: "heartbeat.schema.json",
    command: "command.schema.json",
    commandResult: "command-result.schema.json",
    machineState: "machine-state.schema.json",
    simulatorProfile: "simulator-profile.schema.json",
    alarmTransition: "alarm-transition.schema.json",
    automationEvent: "automation-event.schema.json",
    automationRule: "automation-rule.schema.json",
};

const PROFILES = [
    "normal",
    "heavy_load",
    "overheating",
    "vibration_fault",
    "sensor_disconnection",
    "emergency_shutdown",
];

let validators = null;

function load(contractsDir) {
    const ajv = new Ajv2020({ allErrors: false, strict: false });
    addFormats(ajv);
    const compiled = {};
    for (const [name, file] of Object.entries(SCHEMAS)) {
        const schema = JSON.parse(fs.readFileSync(path.join(contractsDir, file), "utf8"));
        compiled[name] = ajv.compile(schema);
    }
    validators = compiled;
    return compiled;
}

function describe(errors) {
    if (!errors || errors.length === 0) return "invalid";
    const error = errors[0];
    const location = error.instancePath || "/";
    return `${location} ${error.message}`.slice(0, 300);
}

/** Returns null when valid, otherwise a short, non-secret description. */
function check(name, value) {
    if (!validators) throw new Error("Contracts are not loaded.");
    const validate = validators[name];
    if (!validate) throw new Error(`Unknown contract ${name}.`);
    return validate(value) ? null : describe(validate.errors);
}

module.exports = { load, check, PROFILES };
