"use strict";

const { indexGraph } = require("./definition");

/**
 * Normalises an incoming runtime event into the field set conditions can test.
 * Telemetry events are split per sensor before evaluation.
 */
function triggerMatches(trigger, event) {
    if (trigger.kind !== event.kind) return false;
    const c = trigger.config || {};
    const scope = c.machine_ids || [];
    if (!scope.includes("*") && !scope.includes(event.machine_id)) return false;
    switch (trigger.kind) {
        case "telemetry":
            return c.sensor === event.sensor;
        case "machine_state":
            return !c.states || !c.states.length || c.states.includes(event.fields.state);
        case "alarm_transition":
            return (!c.transitions || !c.transitions.length || c.transitions.includes(event.fields.transition))
                && (!c.severities || !c.severities.length || c.severities.includes(event.fields.severity));
        case "offline":
            return true;
        default:
            return false;
    }
}

function compare(operator, actual, expected) {
    if (actual === undefined || actual === null) return false;
    switch (operator) {
        case "eq": return actual === expected;
        case "ne": return actual !== expected;
        case "gt": return typeof actual === "number" && actual > expected;
        case "gte": return typeof actual === "number" && actual >= expected;
        case "lt": return typeof actual === "number" && actual < expected;
        case "lte": return typeof actual === "number" && actual <= expected;
        default: return false;
    }
}

/**
 * In-memory store for duration/debounce state, keyed by rule version, node, and
 * event scope (machine + sensor). Dry runs use a throwaway store.
 */
class DelayState {
    constructor() {
        this.since = new Map();
        this.firedAt = new Map();
    }
    clearRule(ruleKey) {
        for (const map of [this.since, this.firedAt]) {
            for (const key of map.keys()) if (key.startsWith(`${ruleKey}|`)) map.delete(key);
        }
    }
}

/**
 * Walks the rule graph from triggers matching `event`.
 * Returns {matched, steps: [...], actions: [node...]}. Pure apart from `delayState`.
 * In dry-run mode durations are reported as satisfied-if-held rather than waited for.
 */
function evaluate(definition, event, { ruleKey, delayState, now = Date.now(), dryRun = false }) {
    const graph = indexGraph(definition);
    const triggers = definition.nodes.filter((node) => node.type === "trigger" && triggerMatches(node, event));
    const steps = [];
    const actions = new Map();
    if (!triggers.length) return { matched: false, steps, actions: [] };
    const scopeKey = `${event.machine_id}:${event.sensor || ""}`;

    const resetDescendantDelays = (startId) => {
        const stack = [...graph.outgoing.get(startId)];
        const seen = new Set();
        while (stack.length) {
            const id = stack.pop();
            if (seen.has(id)) continue;
            seen.add(id);
            const node = graph.nodes.get(id);
            if (node.type === "delay" && node.config.mode === "duration") {
                delayState.since.delete(`${ruleKey}|${id}|${scopeKey}`);
                delayState.firedAt.delete(`${ruleKey}|${id}|${scopeKey}`);
            }
            stack.push(...graph.outgoing.get(id));
        }
    };

    const visited = new Set();
    const queue = triggers.map((trigger) => {
        steps.push({ node_id: trigger.id, type: "trigger", result: "matched" });
        visited.add(trigger.id);
        return trigger.id;
    });
    while (queue.length) {
        const id = queue.shift();
        for (const nextId of graph.outgoing.get(id)) {
            if (visited.has(nextId)) continue;
            const node = graph.nodes.get(nextId);
            if (node.type === "condition") {
                const actual = event.fields[node.config.field];
                const ok = compare(node.config.operator, actual, node.config.value);
                steps.push({ node_id: node.id, type: "condition", result: ok ? "passed" : "failed", actual: actual ?? null });
                if (!ok) {
                    resetDescendantDelays(node.id);
                    continue;
                }
            } else if (node.type === "delay") {
                const key = `${ruleKey}|${node.id}|${scopeKey}`;
                const windowMs = node.config.seconds * 1000;
                if (node.config.mode === "duration") {
                    if (dryRun) {
                        steps.push({ node_id: node.id, type: "delay", result: "would_wait", seconds: node.config.seconds });
                    } else {
                        if (!delayState.since.has(key)) delayState.since.set(key, now);
                        const heldMs = now - delayState.since.get(key);
                        if (heldMs < windowMs) {
                            steps.push({ node_id: node.id, type: "delay", result: "pending", held_sec: Math.floor(heldMs / 1000) });
                            continue;
                        }
                        if (delayState.firedAt.has(key)) {
                            steps.push({ node_id: node.id, type: "delay", result: "already_fired" });
                            continue;
                        }
                        delayState.firedAt.set(key, now);
                        steps.push({ node_id: node.id, type: "delay", result: "held", held_sec: Math.floor(heldMs / 1000) });
                    }
                } else {
                    const last = delayState.firedAt.get(key);
                    if (last !== undefined && now - last < windowMs) {
                        steps.push({ node_id: node.id, type: "delay", result: "debounced" });
                        continue;
                    }
                    if (!dryRun) delayState.firedAt.set(key, now);
                    steps.push({ node_id: node.id, type: "delay", result: "passed" });
                }
            } else if (node.type === "action") {
                actions.set(node.id, node);
                steps.push({ node_id: node.id, type: "action", result: dryRun ? "would_run" : "reached" });
            }
            visited.add(nextId);
            queue.push(nextId);
        }
    }
    return { matched: true, steps, actions: [...actions.values()] };
}

/** Converts bus events into evaluable runtime events. Telemetry yields one per sensor. */
function toRuntimeEvents(kind, payload) {
    switch (kind) {
        case "telemetry":
            return Object.entries(payload.measurements || {}).map(([sensor, measurement]) => ({
                kind,
                event_id: `${payload.event_id}:${sensor}`,
                machine_id: payload.machine_id,
                sensor,
                fields: { value: measurement.value, quality: measurement.quality, machine_state: payload.machine_state },
                origin: null,
                timestamp: payload.timestamp,
            }));
        case "machine_state":
            return [{
                kind,
                event_id: payload.event_id,
                machine_id: payload.machine_id,
                fields: { state: payload.state, previous_state: payload.previous_state },
                origin: payload.origin || null,
                timestamp: payload.timestamp,
            }];
        case "alarm_transition":
            return [{
                kind,
                event_id: payload.event_id,
                machine_id: payload.machine_id,
                alarm_id: payload.alarm_id,
                fields: {
                    severity: payload.severity,
                    transition: payload.transition,
                    alarm_type: payload.alarm_type,
                    value: payload.value_recorded,
                },
                origin: payload.origin || null,
                timestamp: payload.timestamp,
            }];
        case "offline":
            return [{
                kind,
                event_id: payload.event_id,
                machine_id: payload.machine_id,
                fields: { age_sec: payload.age_sec },
                origin: null,
                timestamp: payload.timestamp,
            }];
        default:
            return [];
    }
}

module.exports = { DelayState, compare, evaluate, toRuntimeEvents, triggerMatches };
