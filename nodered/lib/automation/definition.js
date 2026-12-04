"use strict";

const contracts = require("../contracts");
const rbac = require("../rbac");

const TRIGGER_KINDS = ["telemetry", "machine_state", "alarm_transition", "offline"];
const ACTION_KINDS = ["create_notification", "acknowledge_alarm", "write_event", "set_profile", "machine_command"];
const COMMAND_ACTIONS = new Set(["set_profile", "machine_command"]);
const MAX_PATH_LENGTH = 12;

const MACHINE_STATES = ["RUNNING", "IDLE", "STOPPED", "FAULT", "ESTOP"];
const QUALITIES = ["GOOD", "BAD", "UNCERTAIN"];
const SEVERITIES = ["INFO", "WARNING", "CRITICAL"];
const TRANSITIONS = ["ACTIVE", "ACKNOWLEDGED", "RESOLVED"];
const ALARM_TYPES = ["THRESHOLD", "BAD_QUALITY", "STALE_DATA", "MACHINE_FAULT"];

// Fields a condition may test, per trigger kind, with their value type.
const TRIGGER_FIELDS = Object.freeze({
    telemetry: {
        value: { type: "number", label: "value" },
        quality: { type: "enum", values: QUALITIES, label: "quality" },
        machine_state: { type: "enum", values: MACHINE_STATES, label: "machine state" },
    },
    machine_state: {
        state: { type: "enum", values: MACHINE_STATES, label: "new state" },
        previous_state: { type: "enum", values: MACHINE_STATES, label: "previous state" },
    },
    alarm_transition: {
        severity: { type: "enum", values: SEVERITIES, label: "severity" },
        transition: { type: "enum", values: TRANSITIONS, label: "transition" },
        alarm_type: { type: "enum", values: ALARM_TYPES, label: "alarm type" },
        value: { type: "number", label: "recorded value" },
    },
    offline: {
        age_sec: { type: "number", label: "seconds since last data" },
    },
});

const OPERATORS = {
    eq: { label: "=", types: ["number", "enum"] },
    ne: { label: "≠", types: ["number", "enum"] },
    gt: { label: ">", types: ["number"] },
    gte: { label: "≥", types: ["number"] },
    lt: { label: "<", types: ["number"] },
    lte: { label: "≤", types: ["number"] },
};

// Edges allowed between node types; actions are terminal.
const ALLOWED_EDGES = {
    trigger: new Set(["condition", "delay", "action"]),
    condition: new Set(["condition", "delay", "action"]),
    delay: new Set(["condition", "delay", "action"]),
    action: new Set(),
};

function issue(code, message, nodeId) {
    return nodeId ? { code, message, node_id: nodeId } : { code, message };
}

function indexGraph(definition) {
    const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
    const outgoing = new Map(definition.nodes.map((node) => [node.id, []]));
    const incoming = new Map(definition.nodes.map((node) => [node.id, []]));
    for (const edge of definition.edges) {
        if (outgoing.has(edge.from) && incoming.has(edge.to)) {
            outgoing.get(edge.from).push(edge.to);
            incoming.get(edge.to).push(edge.from);
        }
    }
    return { nodes, outgoing, incoming };
}

/** Trigger kinds that can reach a node (conditions are typed against them). */
function upstreamTriggerKinds(graph, nodeId) {
    const kinds = new Set();
    const seen = new Set();
    const stack = [nodeId];
    while (stack.length) {
        const current = stack.pop();
        if (seen.has(current)) continue;
        seen.add(current);
        const node = graph.nodes.get(current);
        if (node && node.type === "trigger") kinds.add(node.kind);
        for (const parent of graph.incoming.get(current) || []) stack.push(parent);
    }
    return kinds;
}

function validateNodeConfig(node, graph, catalog, problems) {
    const config = node.config || {};
    const machineSet = catalog.machines;
    const checkMachines = () => {
        if (!Array.isArray(config.machine_ids) || config.machine_ids.length === 0) {
            problems.push(issue("MISSING_SCOPE", "Select at least one machine or all machines.", node.id));
            return [];
        }
        if (config.machine_ids.includes("*") && config.machine_ids.length > 1) {
            problems.push(issue("INVALID_SCOPE", "'All machines' cannot be combined with specific machines.", node.id));
        }
        const unknown = config.machine_ids.filter((id) => id !== "*" && !machineSet.has(id));
        if (unknown.length) problems.push(issue("UNKNOWN_MACHINE", `Unknown machines: ${unknown.join(", ")}.`, node.id));
        return config.machine_ids.includes("*") ? [...machineSet] : config.machine_ids;
    };

    if (node.type === "trigger") {
        if (!TRIGGER_KINDS.includes(node.kind)) {
            problems.push(issue("INVALID_KIND", "Choose a trigger type.", node.id));
            return;
        }
        const machines = checkMachines();
        if (node.kind === "telemetry") {
            if (!config.sensor) {
                problems.push(issue("MISSING_SENSOR", "Select a sensor.", node.id));
            } else {
                const missing = machines.filter((id) => !(catalog.sensors.get(id) || new Set()).has(config.sensor));
                const all = config.machine_ids && config.machine_ids.includes("*");
                if (!all && missing.length) {
                    problems.push(issue("UNKNOWN_SENSOR", `${config.sensor} is not measured by ${missing.join(", ")}.`, node.id));
                }
                if (all && missing.length === machines.length) {
                    problems.push(issue("UNKNOWN_SENSOR", `No machine measures ${config.sensor}.`, node.id));
                }
            }
        }
        return;
    }
    if (node.type === "condition") {
        if (node.kind) problems.push(issue("INVALID_KIND", "Conditions do not have a kind.", node.id));
        const kinds = upstreamTriggerKinds(graph, node.id);
        if (!config.field || !config.operator || config.value === undefined) {
            problems.push(issue("INCOMPLETE_CONDITION", "Choose a field, operator, and value.", node.id));
            return;
        }
        for (const kind of kinds) {
            const field = (TRIGGER_FIELDS[kind] || {})[config.field];
            if (!field) {
                problems.push(issue("INVALID_FIELD", `${config.field} is not available for ${kind.replace("_", " ")} triggers.`, node.id));
                continue;
            }
            if (!OPERATORS[config.operator].types.includes(field.type)) {
                problems.push(issue("INVALID_OPERATOR", `${OPERATORS[config.operator].label} cannot compare ${field.label}.`, node.id));
            }
            if (field.type === "number" && typeof config.value !== "number") {
                problems.push(issue("INVALID_VALUE", `${field.label} must be compared with a number.`, node.id));
            }
            if (field.type === "enum" && !field.values.includes(config.value)) {
                problems.push(issue("INVALID_VALUE", `${field.label} must be one of ${field.values.join(", ")}.`, node.id));
            }
        }
        return;
    }
    if (node.type === "delay") {
        if (!config.mode || !Number.isInteger(config.seconds)) {
            problems.push(issue("INCOMPLETE_DELAY", "Choose a duration or debounce window in seconds.", node.id));
        }
        return;
    }
    if (node.type === "action") {
        if (!ACTION_KINDS.includes(node.kind)) {
            problems.push(issue("INVALID_KIND", "Choose an action.", node.id));
            return;
        }
        if (node.kind === "create_notification" && (!config.severity || !config.title)) {
            problems.push(issue("INCOMPLETE_ACTION", "Notifications need a severity and title.", node.id));
        }
        if (node.kind === "write_event" && !config.event_type) {
            problems.push(issue("INCOMPLETE_ACTION", "Event records need an event type.", node.id));
        }
        if (node.kind === "set_profile" && !config.profile) {
            problems.push(issue("INCOMPLETE_ACTION", "Select the simulator profile to switch to.", node.id));
        }
        if (node.kind === "machine_command") {
            if (!config.action || !config.target) {
                problems.push(issue("INCOMPLETE_ACTION", "Select a command and target machine.", node.id));
            } else if (config.target !== "trigger" && !machineSet.has(config.target)) {
                problems.push(issue("UNKNOWN_MACHINE", `Unknown target machine ${config.target}.`, node.id));
            }
        }
        if (node.kind === "acknowledge_alarm") {
            const kinds = upstreamTriggerKinds(graph, node.id);
            if (kinds.size !== 1 || !kinds.has("alarm_transition")) {
                problems.push(issue("INVALID_ACTION", "Acknowledge alarm is only available for alarm transition triggers.", node.id));
            }
        }
    }
}

function findCycle(graph) {
    const WHITE = 0, GREY = 1, BLACK = 2;
    const colour = new Map([...graph.nodes.keys()].map((id) => [id, WHITE]));
    const visit = (id) => {
        colour.set(id, GREY);
        for (const next of graph.outgoing.get(id)) {
            if (colour.get(next) === GREY) return next;
            if (colour.get(next) === WHITE) {
                const found = visit(next);
                if (found) return found;
            }
        }
        colour.set(id, BLACK);
        return null;
    };
    for (const id of graph.nodes.keys()) {
        if (colour.get(id) === WHITE) {
            const found = visit(id);
            if (found) return found;
        }
    }
    return null;
}

function longestPath(graph) {
    const memo = new Map();
    const depth = (id) => {
        if (memo.has(id)) return memo.get(id);
        const children = graph.outgoing.get(id);
        const value = 1 + (children.length ? Math.max(...children.map(depth)) : 0);
        memo.set(id, value);
        return value;
    };
    let max = 0;
    for (const id of graph.nodes.keys()) max = Math.max(max, depth(id));
    return max;
}

/**
 * Validates a rule definition. `catalog` = {machines: Set, sensors: Map<machine, Set<sensor>>}.
 * Returns {valid, errors, simple_compatible, command_capable, required_permissions, summary}.
 */
function validate(definition, catalog) {
    const contractError = contracts.check("automationRule", definition);
    if (contractError) {
        return { valid: false, errors: [issue("SCHEMA_INVALID", contractError)], simple_compatible: false, command_capable: false, required_permissions: [], summary: "" };
    }
    const problems = [];
    const ids = new Set();
    for (const node of definition.nodes) {
        if (ids.has(node.id)) problems.push(issue("DUPLICATE_NODE", `Node id ${node.id} is used twice.`, node.id));
        ids.add(node.id);
    }
    const edgeKeys = new Set();
    for (const edge of definition.edges) {
        if (!ids.has(edge.from) || !ids.has(edge.to)) {
            problems.push(issue("DANGLING_EDGE", `Connection ${edge.from} → ${edge.to} references a missing node.`));
            continue;
        }
        if (edge.from === edge.to) problems.push(issue("SELF_LOOP", "A node cannot connect to itself.", edge.from));
        const key = `${edge.from}->${edge.to}`;
        if (edgeKeys.has(key)) problems.push(issue("DUPLICATE_EDGE", `Connection ${key} is duplicated.`, edge.from));
        edgeKeys.add(key);
    }
    if (problems.length) return finish(definition, problems);

    const graph = indexGraph(definition);
    for (const edge of definition.edges) {
        const from = graph.nodes.get(edge.from);
        const to = graph.nodes.get(edge.to);
        if (!ALLOWED_EDGES[from.type].has(to.type)) {
            problems.push(issue("INVALID_CONNECTION", `A ${from.type} cannot connect to a ${to.type}.`, edge.from));
        }
    }
    const triggers = definition.nodes.filter((node) => node.type === "trigger");
    const actions = definition.nodes.filter((node) => node.type === "action");
    if (!triggers.length) problems.push(issue("NO_TRIGGER", "Add a trigger."));
    if (!actions.length) problems.push(issue("NO_ACTION", "Add at least one action."));

    const cycleAt = findCycle(graph);
    if (cycleAt) {
        problems.push(issue("CYCLE", "Connections form a cycle; rules must flow from triggers to actions.", cycleAt));
        return finish(definition, problems);
    }

    // Reachability from triggers, and every path must be able to reach an action.
    const reachable = new Set();
    const stack = triggers.map((node) => node.id);
    while (stack.length) {
        const id = stack.pop();
        if (reachable.has(id)) continue;
        reachable.add(id);
        stack.push(...graph.outgoing.get(id));
    }
    const leadsToAction = new Map();
    const reaches = (id) => {
        if (leadsToAction.has(id)) return leadsToAction.get(id);
        const node = graph.nodes.get(id);
        const value = node.type === "action" || graph.outgoing.get(id).some(reaches);
        leadsToAction.set(id, value);
        return value;
    };
    for (const node of definition.nodes) {
        if (!reachable.has(node.id)) {
            problems.push(issue("UNREACHABLE", "This node is not connected to a trigger.", node.id));
        } else if (!reaches(node.id)) {
            problems.push(issue("DEAD_END", "This path does not lead to an action.", node.id));
        }
        if (node.type === "trigger" && graph.incoming.get(node.id).length) {
            problems.push(issue("INVALID_CONNECTION", "Triggers cannot have inputs.", node.id));
        }
    }
    if (longestPath(graph) > MAX_PATH_LENGTH) {
        problems.push(issue("TOO_DEEP", `Paths may contain at most ${MAX_PATH_LENGTH} nodes.`));
    }
    for (const node of definition.nodes) validateNodeConfig(node, graph, catalog, problems);
    return finish(definition, problems);
}

function finish(definition, problems) {
    const actions = (definition.nodes || []).filter((node) => node.type === "action");
    const required = new Set(["automation.manage"]);
    for (const action of actions) {
        if (rbac.ACTION_PERMISSIONS[action.kind]) required.add(rbac.ACTION_PERMISSIONS[action.kind]);
    }
    let simpleCompatible = false;
    let summary = "";
    if (!problems.length) {
        simpleCompatible = isSimpleCompatible(definition);
        summary = summarize(definition);
    }
    return {
        valid: problems.length === 0,
        errors: problems,
        simple_compatible: simpleCompatible,
        command_capable: actions.some((action) => COMMAND_ACTIONS.has(action.kind)),
        required_permissions: [...required].sort(),
        summary,
    };
}

// ---- Simple mode ------------------------------------------------------------

/**
 * Simple shape: exactly one trigger → zero or more conditions in a chain →
 * at most one delay → one or more actions, all fed by the last chain node.
 */
function isSimpleCompatible(definition) {
    try {
        toSimple(definition);
        return true;
    } catch {
        return false;
    }
}

function toSimple(definition) {
    const graph = indexGraph(definition);
    const triggers = definition.nodes.filter((node) => node.type === "trigger");
    if (triggers.length !== 1) throw new Error("FLOW_ONLY: simple rules have exactly one trigger");
    const chain = [triggers[0]];
    let current = triggers[0];
    const conditions = [];
    let delay = null;
    for (;;) {
        const next = graph.outgoing.get(current.id).map((id) => graph.nodes.get(id));
        if (next.length === 1 && next[0].type !== "action") {
            const node = next[0];
            if (graph.incoming.get(node.id).length !== 1) throw new Error("FLOW_ONLY: merged paths");
            if (node.type === "condition") {
                if (delay) throw new Error("FLOW_ONLY: conditions after a delay");
                conditions.push(node);
            } else if (node.type === "delay") {
                if (delay) throw new Error("FLOW_ONLY: more than one delay");
                delay = node;
            }
            chain.push(node);
            current = node;
            continue;
        }
        if (!next.length || next.some((node) => node.type !== "action")) throw new Error("FLOW_ONLY: branching");
        for (const action of next) {
            if (graph.incoming.get(action.id).length !== 1) throw new Error("FLOW_ONLY: merged actions");
        }
        const used = new Set([...chain.map((node) => node.id), ...next.map((node) => node.id)]);
        if (used.size !== definition.nodes.length) throw new Error("FLOW_ONLY: additional nodes");
        if (definition.edges.length !== chain.length - 1 + next.length) throw new Error("FLOW_ONLY: additional connections");
        return {
            trigger: triggers[0],
            conditions,
            delay,
            actions: next,
            settings: definition.settings || {},
        };
    }
}

const LAYOUT = { x0: 60, y0: 80, dx: 230, dy: 110 };

/**
 * Builds the canonical graph for a simple rule. Node ids, labels, and positions
 * supplied by the simple model are preserved, so flow → simple → flow is exact.
 */
function fromSimple(simple) {
    const nodes = [];
    const edges = [];
    let column = 0;
    const place = (node, row = 0) => ({
        ...node,
        position: node.position || { x: LAYOUT.x0 + column * LAYOUT.dx, y: LAYOUT.y0 + row * LAYOUT.dy },
    });
    const trigger = place({ id: simple.trigger.id || "trigger", type: "trigger", kind: simple.trigger.kind, config: simple.trigger.config, ...(simple.trigger.label ? { label: simple.trigger.label } : {}), ...(simple.trigger.position ? { position: simple.trigger.position } : {}) });
    nodes.push(trigger);
    let previous = trigger.id;
    simple.conditions.forEach((condition, index) => {
        column += 1;
        const node = place({ id: condition.id || `condition${index + 1}`, type: "condition", config: condition.config, ...(condition.label ? { label: condition.label } : {}), ...(condition.position ? { position: condition.position } : {}) });
        nodes.push(node);
        edges.push({ from: previous, to: node.id });
        previous = node.id;
    });
    if (simple.delay) {
        column += 1;
        const node = place({ id: simple.delay.id || "delay1", type: "delay", config: simple.delay.config, ...(simple.delay.label ? { label: simple.delay.label } : {}), ...(simple.delay.position ? { position: simple.delay.position } : {}) });
        nodes.push(node);
        edges.push({ from: previous, to: node.id });
        previous = node.id;
    }
    column += 1;
    simple.actions.forEach((action, index) => {
        const node = place({ id: action.id || `action${index + 1}`, type: "action", kind: action.kind, config: action.config, ...(action.label ? { label: action.label } : {}), ...(action.position ? { position: action.position } : {}) }, index);
        nodes.push(node);
        edges.push({ from: previous, to: node.id });
    });
    const definition = { schema_version: 1, nodes, edges };
    if (simple.settings && Object.keys(simple.settings).length) definition.settings = simple.settings;
    return definition;
}

/** Order-insensitive canonical form for comparing definitions. */
function canonical(definition) {
    const sortKeys = (value) => {
        if (Array.isArray(value)) return value.map(sortKeys);
        if (value && typeof value === "object") {
            return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
        }
        return value;
    };
    return JSON.stringify(sortKeys({
        ...definition,
        nodes: [...definition.nodes].sort((a, b) => a.id.localeCompare(b.id)),
        edges: [...definition.edges].sort((a, b) => `${a.from}>${a.to}`.localeCompare(`${b.from}>${b.to}`)),
    }));
}

// ---- Summaries --------------------------------------------------------------

function scopeText(ids) {
    if (!ids || !ids.length) return "no machines";
    if (ids.includes("*")) return "any machine";
    return ids.join(", ");
}

function describeNode(node) {
    const c = node.config || {};
    switch (node.type) {
        case "trigger":
            if (node.kind === "telemetry") return `${String(c.sensor || "a sensor").replace(/_/g, " ")} is reported on ${scopeText(c.machine_ids)}`;
            if (node.kind === "machine_state") return `${scopeText(c.machine_ids)} changes state${c.states && c.states.length ? ` to ${c.states.join(" or ")}` : ""}`;
            if (node.kind === "alarm_transition") return `an alarm${c.severities && c.severities.length ? ` (${c.severities.join("/").toLowerCase()})` : ""} becomes ${c.transitions && c.transitions.length ? c.transitions.join(" or ").toLowerCase() : "active, acknowledged, or resolved"} on ${scopeText(c.machine_ids)}`;
            return `${scopeText(c.machine_ids)} stops sending data`;
        case "condition":
            return `${String(c.field).replace(/_/g, " ")} ${OPERATORS[c.operator] ? OPERATORS[c.operator].label : c.operator} ${c.value}`;
        case "delay":
            return c.mode === "duration" ? `this holds for ${c.seconds} s` : `at most once per ${c.seconds} s`;
        default:
            switch (node.kind) {
                case "create_notification": return `notify (${String(c.severity).toLowerCase()}) “${c.title}”`;
                case "acknowledge_alarm": return "acknowledge the alarm";
                case "write_event": return `record event ${c.event_type}`;
                case "set_profile": return `switch the simulator profile to ${c.profile}`;
                case "machine_command": return `send ${c.action} to ${c.target === "trigger" ? "the triggering machine" : c.target} (simulator)`;
                default: return node.kind;
            }
    }
}

function summarize(definition) {
    try {
        const simple = toSimple(definition);
        const parts = [`When ${describeNode(simple.trigger)}`];
        for (const condition of simple.conditions) parts.push(`and ${describeNode(condition)}`);
        if (simple.delay) parts.push(`and ${describeNode(simple.delay)}`);
        return `${parts.join(" ")}, then ${simple.actions.map(describeNode).join(" and ")}.`;
    } catch {
        const triggers = definition.nodes.filter((node) => node.type === "trigger").map(describeNode);
        const actions = definition.nodes.filter((node) => node.type === "action").map(describeNode);
        return `Flow rule: when ${triggers.join(" or ")}, matching paths may ${actions.join(", ")}.`;
    }
}

module.exports = {
    ACTION_KINDS,
    COMMAND_ACTIONS,
    OPERATORS,
    TRIGGER_FIELDS,
    TRIGGER_KINDS,
    canonical,
    describeNode,
    fromSimple,
    indexGraph,
    isSimpleCompatible,
    summarize,
    toSimple,
    validate,
};
