#!/usr/bin/env node
"use strict";

// Generates nodered/flows.json. Run `npm run flows` after editing this file;
// tests fail if the committed flows.json differs from the generator output.
const fs = require("fs");
const path = require("path");

const BROKER = "fos_broker";
const nodes = [];

function tab(id, label, info) {
    nodes.push({ id, type: "tab", label, disabled: false, info });
    return id;
}

function add(node) {
    nodes.push({ wires: [], ...node });
    return node.id;
}

function comment(z, id, x, y, name, info = "") {
    // Node-RED positions a node by its centre; keep long labels fully on the canvas
    // (about 7.5 px per character plus the icon and padding).
    const halfWidth = Math.ceil((name.length * 7.5 + 50) / 2);
    return add({ id, type: "comment", z, name, info, x: Math.max(x, 20 + halfWidth), y });
}

function mqttIn(z, id, x, y, name, topic, wires) {
    return add({
        id, type: "mqtt in", z, name, topic, qos: "1", datatype: "auto-detect", broker: BROKER,
        nl: false, rap: true, rh: 0, inputs: 0, x, y, wires,
    });
}

function mqttOut(z, id, x, y, name) {
    return add({
        id, type: "mqtt out", z, name, topic: "", qos: "1", retain: "false", respTopic: "", contentType: "",
        userProps: "", correl: "", expiry: "", broker: BROKER, x, y, wires: [],
    });
}

function inject(z, id, x, y, name, topic, seconds, wires) {
    return add({
        id, type: "inject", z, name, props: [{ p: "topic", vt: "str" }], repeat: String(seconds), crontab: "",
        once: true, onceDelay: "5", topic, x, y, wires,
    });
}

function debug(z, id, x, y, name) {
    return add({
        id, type: "debug", z, name, active: true, tosidebar: false, console: false, tostatus: true,
        complete: "payload", targetType: "msg", statusVal: "payload.code", statusType: "msg", x, y, wires: [],
    });
}

function linkOut(z, id, x, y, name, links) {
    return add({ id, type: "link out", z, name, mode: "link", links, x, y });
}

function linkIn(z, id, x, y, name, links, wires) {
    return add({ id, type: "link in", z, name, links, x, y, wires });
}

function fos(z, id, type, x, y, name, wires = []) {
    return add({ id, type, z, name, x, y, wires });
}

// ---- Config ----------------------------------------------------------------
nodes.push({
    id: BROKER,
    type: "mqtt-broker",
    name: "FactoryOS broker (factoryos_app)",
    broker: "${MQTT_HOST}",
    port: "${MQTT_PORT}",
    clientid: "factoryos-nodered",
    autoConnect: true,
    usetls: false,
    protocolVersion: "4",
    keepalive: "30",
    cleansession: false,
    autoUnsubscribe: false,
    birthTopic: "",
    birthQos: "0",
    birthRetain: "false",
    birthPayload: "",
    birthMsg: {},
    closeTopic: "",
    closeQos: "0",
    closeRetain: "false",
    closePayload: "",
    closeMsg: {},
    willTopic: "",
    willQos: "0",
    willRetain: "false",
    willPayload: "",
    willMsg: {},
    userProps: "",
    sessionExpiry: "",
});

// ---- 1. Telemetry ingestion -------------------------------------------------
const ingestTab = tab("tab_ingest", "1 · Telemetry ingestion", "Normalized telemetry from the EdgeX normalizer is validated against contracts/v1/telemetry.schema.json and the provisioned machine mapping, then stored idempotently in TimescaleDB.");
comment(ingestTab, "c_ingest", 230, 40, "EdgeX normalizer → factory/telemetry/{machine_id} (QoS 1, at-least-once)", "Duplicates are dropped on event_id; only first-seen events continue to alarms and automation.");
mqttIn(ingestTab, "in_telemetry", 170, 120, "normalized telemetry", "factory/telemetry/+", [["ingest"]]);
fos(ingestTab, "ingest", "fos-ingest", 420, 120, "validate + persist", [["lo_telemetry"], ["dbg_rejected"]]);
linkOut(ingestTab, "lo_telemetry", 645, 100, "telemetry events", ["li_alarm_telemetry", "li_auto_events"]);
debug(ingestTab, "dbg_rejected", 670, 160, "rejected telemetry");

// ---- 2. Alarm engine --------------------------------------------------------
const alarmTab = tab("tab_alarms", "2 · Alarm engine", "Per-sensor thresholds with hysteresis and cooldown, bad-quality and stale-data conditions, and machine faults. Transitions are persisted before they are published.");
comment(alarmTab, "c_alarms", 250, 40, "Persist transition → publish factory/alarms/active + history → automation");
linkIn(alarmTab, "li_alarm_telemetry", 135, 120, "telemetry events", ["lo_telemetry"], [["alarms"]]);
linkIn(alarmTab, "li_alarm_state", 135, 170, "machine state", ["lo_state"], [["alarms"]]);
inject(alarmTab, "inj_stale", 150, 230, "stale-data check (5 s)", "stale_check", 5, [["alarms"]]);
fos(alarmTab, "alarms", "fos-alarms", 420, 170, "alarm engine", [["out_alarms"], ["lo_alarm_events"]]);
mqttOut(alarmTab, "out_alarms", 690, 140, "factory/alarms/*");
linkOut(alarmTab, "lo_alarm_events", 665, 200, "alarm + offline events", ["li_auto_events"]);

// ---- 3. Commands and machine state -----------------------------------------
const commandTab = tab("tab_commands", "3 · Commands & machine state", "Authorized commands from the API and automation are published to the simulator. ACK/COMPLETED/FAILED results are correlated by command_id; ACK is acceptance, not completion.");
comment(commandTab, "c_commands", 260, 40, "Simulator-only control path: API/automation → factory/machines/{id}/command | factory/simulator/profile");
mqttIn(commandTab, "in_state", 170, 120, "machine state + results", "factory/machines/+/state", [["commands"]]);
fos(commandTab, "commands", "fos-commands", 430, 120, "command mediator", [["out_commands"], ["lo_state"]]);
mqttOut(commandTab, "out_commands", 700, 90, "simulator commands");
linkOut(commandTab, "lo_state", 665, 150, "machine state", ["li_alarm_state", "li_auto_events"]);

// ---- 4. Automation runtime --------------------------------------------------
const autoTab = tab("tab_automation", "4 · Automation runtime", "Enabled, published rule versions are evaluated server-side. Execution is idempotent on rule + version + trigger event, rate limited, bounded in concurrency, and loop-protected.");
comment(autoTab, "c_auto", 230, 40, "Trigger → condition → delay → allowlisted action (simulator-only)");
linkIn(autoTab, "li_auto_events", 135, 120, "runtime events", ["lo_telemetry", "lo_alarm_events", "lo_state"], [["automation"]]);
fos(autoTab, "automation", "fos-automation", 390, 120, "automation executor");

// ---- 5. Health and heartbeats ---------------------------------------------
const healthTab = tab("tab_health", "5 · Health & heartbeats", "Health comes from dependency checks, per-machine heartbeats, and data freshness, not container state.");
comment(healthTab, "c_health", 220, 40, "Heartbeats, MQTT client status, EdgeX pings → factory/system/health/nodered");
mqttIn(healthTab, "in_heartbeat", 170, 120, "heartbeats", "factory/system/heartbeat/#", [["health"]]);
add({ id: "st_mqtt", type: "status", z: healthTab, name: "MQTT client status", scope: ["in_telemetry", "in_state", "in_heartbeat", "out_commands", "out_alarms", "out_health"], x: 170, y: 180, wires: [["health"]] });
inject(healthTab, "inj_health", 160, 240, "dependency checks (10 s)", "health_check", 10, [["health"]]);
fos(healthTab, "health", "fos-health", 430, 180, "health monitor", [["out_health"]]);
mqttOut(healthTab, "out_health", 690, 180, "factory/system/health/nodered");

// ---- 6. API and jobs -------------------------------------------------------
const apiTab = tab("tab_api", "6 · API & scheduled jobs", "The dashboard talks only to /api/v1 through Nginx. The Node-RED editor is not proxied.");
comment(apiTab, "c_api", 260, 40, "Authenticated REST + realtime stream at /api/v1 (sessions, CSRF, RBAC on every handler)",
    "Endpoints: auth, overview, machines, telemetry, commands, simulator profile, alarms, alarm config, notifications, automation, energy, production, maintenance, devices, system health, users, audit. See docs/api.md.");
fos(apiTab, "api", "fos-api", 170, 110, "authenticated API");
inject(apiTab, "inj_production", 170, 180, "production rollup (60 s)", "production", 60, [["jobs"]]);
inject(apiTab, "inj_housekeeping", 180, 230, "housekeeping (10 min)", "housekeeping", 600, [["jobs"]]);
fos(apiTab, "jobs", "fos-jobs", 440, 200, "scheduled jobs");

const output = `${JSON.stringify(nodes, null, 4)}\n`;
const target = path.join(__dirname, "..", "flows.json");
if (process.argv.includes("--check")) {
    const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
    if (current !== output) {
        console.error("nodered/flows.json is out of date. Run: npm --prefix nodered run flows");
        process.exit(1);
    }
} else {
    fs.writeFileSync(target, output);
    console.log(`Wrote ${nodes.length} nodes to ${target}`);
}
