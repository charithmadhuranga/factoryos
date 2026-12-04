"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { catalog, telemetryEvent, temperatureRule } = require("./helpers");
const db = require("../lib/db");
const { DelayState, evaluate, toRuntimeEvents } = require("../lib/automation/evaluate");
const { AutomationEngine, Limiter } = require("../lib/automation/engine");
const rbac = require("../lib/rbac");

catalog();

test("conditions gate the path and duration delays fire once after the hold period", () => {
    const rule = temperatureRule();
    const state = new DelayState();
    const run = (value, now) => evaluate(rule, telemetryEvent("M001", "temperature", value), { ruleKey: "r@1", delayState: state, now });
    assert.equal(run(70, 0).actions.length, 0);
    const first = run(85, 1000);
    assert.equal(first.actions.length, 0);
    assert.equal(first.steps.find((step) => step.node_id === "delay1").result, "pending");
    assert.equal(run(86, 20000).actions.length, 0);
    const fired = run(87, 31000);
    assert.equal(fired.actions.length, 1);
    assert.equal(run(88, 40000).actions.length, 0, "a held duration fires once");
    run(60, 41000); // condition fails → duration resets
    assert.equal(run(90, 42000).actions.length, 0);
    assert.equal(run(90, 73000).actions.length, 1);
});

test("trigger scope, sensor, and debounce are respected", () => {
    const rule = temperatureRule();
    rule.nodes[2] = { id: "delay1", type: "delay", config: { mode: "debounce", seconds: 10 } };
    const state = new DelayState();
    const options = (now) => ({ ruleKey: "r@1", delayState: state, now });
    assert.equal(evaluate(rule, telemetryEvent("M002", "temperature", 99), options(0)).matched, false);
    assert.equal(evaluate(rule, telemetryEvent("M001", "vibration", 99), options(0)).matched, false);
    assert.equal(evaluate(rule, telemetryEvent("M001", "temperature", 99), options(0)).actions.length, 1);
    assert.equal(evaluate(rule, telemetryEvent("M001", "temperature", 99), options(5000)).actions.length, 0);
    assert.equal(evaluate(rule, telemetryEvent("M001", "temperature", 99), options(10001)).actions.length, 1);
});

test("dry runs report would-run actions without touching delay state", () => {
    const rule = temperatureRule();
    const state = new DelayState();
    const result = evaluate(rule, telemetryEvent("M001", "temperature", 95), { ruleKey: "r@1", delayState: state, dryRun: true });
    assert.equal(result.actions.length, 1);
    assert.equal(result.steps.find((step) => step.node_id === "delay1").result, "would_wait");
    assert.equal(result.steps.find((step) => step.node_id === "action1").result, "would_run");
    assert.equal(state.since.size + state.firedAt.size, 0);
});

test("telemetry events are split per sensor with stable event identity", () => {
    const events = toRuntimeEvents("telemetry", {
        event_id: "sim-M001-x-1",
        machine_id: "M001",
        machine_state: "RUNNING",
        measurements: { temperature: { value: 80, unit: "Cel", quality: "GOOD" }, rpm: { value: 1400, unit: "rpm", quality: "BAD" } },
    });
    assert.deepEqual(events.map((event) => event.event_id), ["sim-M001-x-1:temperature", "sim-M001-x-1:rpm"]);
    assert.equal(events[1].fields.quality, "BAD");
});

test("the limiter bounds concurrency and refuses work when its queue is full", async () => {
    const limiter = new Limiter(1, 1);
    let release;
    const blocker = new Promise((resolve) => { release = resolve; });
    assert.equal(limiter.run(() => blocker), true);
    assert.equal(limiter.run(() => undefined), true);
    assert.equal(limiter.run(() => undefined), false);
    release();
});

// ---- Engine with an in-memory database stand-in -----------------------------

function fakeDatabase() {
    const executions = new Map();
    const notifications = [];
    const original = db.query;
    db.query = async (sql, params = []) => {
        if (sql.includes("INSERT INTO automation_executions")) {
            const key = `${params[1]}|${params[2]}|${params[3]}`;
            if (executions.has(key)) return { rows: [], rowCount: 0 };
            const row = { execution_id: params[0], correlation_id: params[4], status: params[5], started_at: new Date(), error_code: params[7] };
            executions.set(key, row);
            return { rows: [row], rowCount: 1 };
        }
        if (sql.includes("UPDATE automation_executions")) {
            for (const row of executions.values()) if (row.execution_id === params[0]) Object.assign(row, { status: params[1], error_code: params[2] });
            return { rows: [], rowCount: 1 };
        }
        if (sql.includes("UPDATE automation_rules")) return { rows: [{ consecutive_failures: 0 }], rowCount: 1 };
        if (sql.includes("INSERT INTO notifications")) {
            notifications.push(params);
            return { rows: [], rowCount: 1 };
        }
        throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    };
    return { executions, notifications, restore: () => { db.query = original; } };
}

function engineWithRule(rule, { publisherRole = "Engineer", commands } = {}) {
    const emitted = [];
    const engine = new AutomationEngine({
        commands: commands || { request: async () => { throw new Error("no commands expected"); } },
        alarms: { acknowledge: async () => null },
        emit: (type, payload) => emitted.push({ type, payload }),
        maxDepth: 3,
        maxPerMinute: 30,
    });
    engine.rules.set("11111111-1111-4111-8111-111111111111", {
        rule: { rule_id: "11111111-1111-4111-8111-111111111111", name: "Hot motor", published_version: 2 },
        definition: rule,
        publisher: { id: 7, username: "engineer", active: true, permissions: rbac.permissionsForRole(publisherRole) },
    });
    return { engine, emitted };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function instantRule(settings = {}) {
    const rule = temperatureRule({ settings });
    rule.nodes.splice(2, 1);
    rule.edges = [{ from: "trigger", to: "condition1" }, { from: "condition1", to: "action1" }];
    return rule;
}

test("duplicate delivery of the same trigger event executes actions once", async () => {
    const fake = fakeDatabase();
    try {
        const { engine } = engineWithRule(instantRule());
        const payload = { event_id: "sim-M001-dup-1", machine_id: "M001", machine_state: "RUNNING", measurements: { temperature: { value: 95, unit: "Cel", quality: "GOOD" } } };
        engine.onEvent("telemetry", payload);
        engine.onEvent("telemetry", payload);
        await settle();
        assert.equal(fake.notifications.length, 1);
        assert.equal(engine.counters.duplicates, 1);
        assert.equal([...fake.executions.values()][0].status, "SUCCEEDED");
    } finally {
        fake.restore();
    }
});

test("cooldown and per-minute rate limits skip executions and record why", async () => {
    const fake = fakeDatabase();
    try {
        const { engine } = engineWithRule(instantRule({ cooldown_sec: 300 }));
        for (let index = 0; index < 3; index += 1) {
            engine.onEvent("telemetry", { event_id: `sim-M001-cd-${index}`, machine_id: "M001", machine_state: "RUNNING", measurements: { temperature: { value: 95, unit: "Cel", quality: "GOOD" } } });
        }
        await settle();
        assert.equal(fake.notifications.length, 1);
        const statuses = [...fake.executions.values()].map((row) => `${row.status}:${row.error_code || ""}`);
        assert.ok(statuses.includes("SKIPPED:COOLDOWN"), statuses.join(","));

        const limited = engineWithRule(instantRule({ max_executions_per_minute: 2 }));
        for (let index = 0; index < 4; index += 1) {
            limited.engine.onEvent("telemetry", { event_id: `sim-M001-rl-${index}`, machine_id: "M001", machine_state: "RUNNING", measurements: { temperature: { value: 95, unit: "Cel", quality: "GOOD" } } });
        }
        await settle();
        assert.equal(limited.engine.counters.skipped, 2);
    } finally {
        fake.restore();
    }
});

test("events caused by the same rule or beyond the depth limit do not re-trigger it", async () => {
    const fake = fakeDatabase();
    try {
        const rule = {
            schema_version: 1,
            nodes: [
                { id: "t", type: "trigger", kind: "machine_state", config: { machine_ids: ["*"], states: ["STOPPED"] } },
                { id: "a", type: "action", kind: "create_notification", config: { severity: "INFO", title: "Stopped" } },
            ],
            edges: [{ from: "t", to: "a" }],
        };
        const { engine } = engineWithRule(rule);
        engine.onEvent("machine_state", { event_id: "s1", machine_id: "M001", state: "STOPPED", origin: { rule_id: "11111111-1111-4111-8111-111111111111", depth: 1, execution_id: "x" } });
        engine.onEvent("machine_state", { event_id: "s2", machine_id: "M002", state: "STOPPED", origin: { rule_id: "other", depth: 3, execution_id: "y" } });
        engine.onEvent("machine_state", { event_id: "s3", machine_id: "M003", state: "STOPPED", origin: null });
        await settle();
        const codes = [...fake.executions.values()].map((row) => row.error_code || row.status).sort();
        assert.deepEqual(codes, ["LOOP_DEPTH", "SELF_TRIGGER", "SUCCEEDED"]);
        assert.equal(fake.notifications.length, 1);
    } finally {
        fake.restore();
    }
});

test("command actions wait for the correlated outcome and report timeouts truthfully", async () => {
    const fake = fakeDatabase();
    try {
        const rule = instantRule();
        rule.nodes[2] = { id: "action1", type: "action", kind: "machine_command", config: { action: "STOP", target: "trigger" } };
        const requests = [];
        const commands = {
            request: async (request) => {
                requests.push(request);
                return { command_id: "c-1", status: "PENDING" };
            },
            waitForOutcome: async () => null, // no result arrives
        };
        const { engine, emitted } = engineWithRule(rule, { publisherRole: "Operator", commands });
        engine.commandTimeoutMs = 10;
        engine.onEvent("telemetry", { event_id: "sim-M001-cmd-1", machine_id: "M001", machine_state: "RUNNING", measurements: { temperature: { value: 95, unit: "Cel", quality: "GOOD" } } });
        await settle();
        assert.equal(requests[0].machineId, "M001");
        assert.equal(requests[0].origin, "AUTOMATION");
        const final = emitted.find((event) => event.type === "automation_execution");
        assert.equal(final.payload.status, "TIMED_OUT");
    } finally {
        fake.restore();
    }
});

test("an Engineer-published rule cannot execute simulator commands", async () => {
    const fake = fakeDatabase();
    try {
        const rule = instantRule();
        rule.nodes[2] = { id: "action1", type: "action", kind: "machine_command", config: { action: "STOP", target: "trigger" } };
        const { engine, emitted } = engineWithRule(rule, { publisherRole: "Engineer" });
        engine.onEvent("telemetry", { event_id: "sim-M001-perm-1", machine_id: "M001", machine_state: "RUNNING", measurements: { temperature: { value: 95, unit: "Cel", quality: "GOOD" } } });
        await settle();
        const final = emitted.find((event) => event.type === "automation_execution");
        assert.equal(final.payload.status, "FAILED");
        assert.equal(final.payload.error_code, "PUBLISHER_NOT_AUTHORIZED");
    } finally {
        fake.restore();
    }
});
