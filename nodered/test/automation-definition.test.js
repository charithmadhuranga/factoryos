"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { catalog, temperatureRule } = require("./helpers");
const definition = require("../lib/automation/definition");

const cat = catalog();
const codes = (result) => result.errors.map((error) => error.code);

test("a guided simple rule validates, is simple-compatible, and is summarised in plain language", () => {
    const result = definition.validate(temperatureRule(), cat);
    assert.equal(result.valid, true, JSON.stringify(result.errors));
    assert.equal(result.simple_compatible, true);
    assert.equal(result.command_capable, false);
    assert.deepEqual(result.required_permissions, ["automation.manage"]);
    assert.equal(result.summary, "When temperature is reported on M001 and value > 80 and this holds for 30 s, then notify (warning) “Motor hot”.");
});

test("simple → flow → simple conversion is lossless", () => {
    const rule = temperatureRule();
    const simple = definition.toSimple(rule);
    const rebuilt = definition.fromSimple(simple);
    assert.equal(definition.canonical(rebuilt), definition.canonical(rule));
    assert.deepEqual(definition.toSimple(rebuilt), simple);
});

test("fromSimple lays out new nodes and produces a valid rule", () => {
    const built = definition.fromSimple({
        trigger: { kind: "machine_state", config: { machine_ids: ["*"], states: ["FAULT"] } },
        conditions: [],
        delay: null,
        actions: [
            { kind: "create_notification", config: { severity: "CRITICAL", title: "Machine fault" } },
            { kind: "write_event", config: { event_type: "FAULT_SEEN" } },
        ],
        settings: {},
    });
    const result = definition.validate(built, cat);
    assert.equal(result.valid, true, JSON.stringify(result.errors));
    assert.equal(result.simple_compatible, true);
    assert.ok(built.nodes.every((node) => node.position));
});

test("branching graphs are flow-only and conversion to simple refuses rather than dropping nodes", () => {
    const rule = temperatureRule();
    rule.nodes.push({ id: "condition2", type: "condition", config: { field: "value", operator: "gt", value: 95 }, position: { x: 290, y: 200 } });
    rule.nodes.push({ id: "action2", type: "action", kind: "write_event", config: { event_type: "OVERTEMP" }, position: { x: 520, y: 200 } });
    rule.edges.push({ from: "trigger", to: "condition2" }, { from: "condition2", to: "action2" });
    const result = definition.validate(rule, cat);
    assert.equal(result.valid, true, JSON.stringify(result.errors));
    assert.equal(result.simple_compatible, false);
    assert.throws(() => definition.toSimple(rule), /FLOW_ONLY/);
    assert.match(result.summary, /^Flow rule:/);
});

test("cycles, dangling edges, unreachable nodes, and dead ends are rejected", () => {
    const cyclic = temperatureRule();
    cyclic.nodes.splice(2, 1, { id: "delay1", type: "delay", config: { mode: "debounce", seconds: 5 } });
    cyclic.edges.push({ from: "delay1", to: "condition1" });
    assert.ok(codes(definition.validate(cyclic, cat)).includes("CYCLE"));

    const dangling = temperatureRule();
    dangling.edges.push({ from: "delay1", to: "ghost" });
    assert.ok(codes(definition.validate(dangling, cat)).includes("DANGLING_EDGE"));

    const unreachable = temperatureRule();
    unreachable.nodes.push({ id: "orphan", type: "action", kind: "write_event", config: { event_type: "ORPHAN" } });
    assert.ok(codes(definition.validate(unreachable, cat)).includes("UNREACHABLE"));

    const deadEnd = temperatureRule();
    deadEnd.nodes.push({ id: "condition9", type: "condition", config: { field: "value", operator: "lt", value: 10 } });
    deadEnd.edges.push({ from: "trigger", to: "condition9" });
    assert.ok(codes(definition.validate(deadEnd, cat)).includes("DEAD_END"));
});

test("type-specific configuration errors are attributed to the offending node", () => {
    const rule = temperatureRule();
    rule.nodes[1].config = { field: "state", operator: "gt", value: "RUNNING" };
    const result = definition.validate(rule, cat);
    assert.equal(result.valid, false);
    assert.deepEqual(result.errors.map((error) => [error.code, error.node_id]), [["INVALID_FIELD", "condition1"]]);

    const badSensor = temperatureRule();
    badSensor.nodes[0].config = { machine_ids: ["M009"], sensor: "temperature" };
    assert.ok(codes(definition.validate(badSensor, cat)).includes("UNKNOWN_SENSOR"));

    const enumMismatch = temperatureRule();
    enumMismatch.nodes[1].config = { field: "quality", operator: "eq", value: "EXCELLENT" };
    assert.ok(codes(definition.validate(enumMismatch, cat)).includes("INVALID_VALUE"));
});

test("unsupported actions and invalid connections never validate", () => {
    const rule = temperatureRule();
    rule.nodes[3] = { id: "action1", type: "action", kind: "run_script", config: {} };
    assert.ok(codes(definition.validate(rule, cat)).includes("SCHEMA_INVALID"));

    const backwards = temperatureRule();
    backwards.edges.push({ from: "action1", to: "condition1" });
    const result = definition.validate(backwards, cat);
    assert.equal(result.valid, false);

    const ack = temperatureRule();
    ack.nodes[3] = { id: "action1", type: "action", kind: "acknowledge_alarm", config: {} };
    assert.ok(codes(definition.validate(ack, cat)).includes("INVALID_ACTION"));
});

test("command-capable rules require the matching simulator permission", () => {
    const rule = temperatureRule();
    rule.nodes[3] = { id: "action1", type: "action", kind: "machine_command", config: { action: "STOP", target: "trigger" } };
    const result = definition.validate(rule, cat);
    assert.equal(result.valid, true, JSON.stringify(result.errors));
    assert.equal(result.command_capable, true);
    assert.deepEqual(result.required_permissions, ["automation.manage", "simulator.control"]);
    assert.match(result.summary, /send STOP to the triggering machine \(simulator\)/);

    const profile = temperatureRule();
    profile.nodes[3] = { id: "action1", type: "action", kind: "set_profile", config: { profile: "normal" } };
    assert.ok(definition.validate(profile, cat).required_permissions.includes("simulator.profile"));
});
