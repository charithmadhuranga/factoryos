// Client-side helpers for the declarative rule graph. The server is the
// validation and conversion authority; these only build and describe drafts.

export const NODE_TYPES = ["trigger", "condition", "delay", "action"];
const LAYOUT = { x0: 60, y0: 80, dx: 230, dy: 110 };

export const TRIGGER_LABELS = {
  telemetry: "Sensor reading",
  machine_state: "Machine state change",
  alarm_transition: "Alarm transition",
  offline: "Machine goes offline",
};
export const ACTION_LABELS = {
  create_notification: "Create notification",
  acknowledge_alarm: "Acknowledge alarm",
  write_event: "Record machine event",
  set_profile: "Set simulator profile",
  machine_command: "Send simulator command",
};
export const OPERATOR_LABELS = { eq: "=", ne: "≠", gt: ">", gte: "≥", lt: "<", lte: "≤" };

export function defaultConfig(type, kind, catalog) {
  const firstMachine = catalog && catalog.machines[0] ? catalog.machines[0] : null;
  if (type === "trigger") {
    if (kind === "telemetry") {
      const sensor = firstMachine && (firstMachine.sensors.find((s) => s.name === "temperature") || firstMachine.sensors[0]);
      return { machine_ids: [firstMachine ? firstMachine.machine_id : "*"], sensor: sensor ? sensor.name : "" };
    }
    return { machine_ids: ["*"] };
  }
  if (type === "condition") return { field: "value", operator: "gt", value: 0 };
  if (type === "delay") return { mode: "duration", seconds: 30 };
  switch (kind) {
    case "create_notification": return { severity: "WARNING", title: "Check machine", message: "" };
    case "write_event": return { event_type: "AUTOMATION_NOTE", message: "" };
    case "set_profile": return { profile: "normal" };
    case "machine_command": return { action: "STOP", target: "trigger" };
    default: return {};
  }
}

export function newRule(catalog) {
  return fromSimple({
    trigger: { kind: "telemetry", config: defaultConfig("trigger", "telemetry", catalog) },
    conditions: [{ config: { field: "value", operator: "gt", value: 80 } }],
    delay: { config: { mode: "duration", seconds: 30 } },
    actions: [{ kind: "create_notification", config: { severity: "WARNING", title: "Temperature high", message: "Investigate cooling." } }],
    settings: { cooldown_sec: 300 },
  });
}

/** Same layout rules as the server's fromSimple(). */
export function fromSimple(simple) {
  const nodes = [];
  const edges = [];
  let column = 0;
  const place = (node, row = 0) => ({ ...node, position: node.position || { x: LAYOUT.x0 + column * LAYOUT.dx, y: LAYOUT.y0 + row * LAYOUT.dy } });
  const strip = (n) => Object.fromEntries(Object.entries(n).filter(([, v]) => v !== undefined));
  const trigger = place(strip({ id: simple.trigger.id || "trigger", type: "trigger", kind: simple.trigger.kind, label: simple.trigger.label, config: simple.trigger.config, position: simple.trigger.position }));
  nodes.push(trigger);
  let previous = trigger.id;
  simple.conditions.forEach((condition, index) => {
    column += 1;
    const node = place(strip({ id: condition.id || `condition${index + 1}`, type: "condition", label: condition.label, config: condition.config, position: condition.position }));
    nodes.push(node);
    edges.push({ from: previous, to: node.id });
    previous = node.id;
  });
  if (simple.delay) {
    column += 1;
    const node = place(strip({ id: simple.delay.id || "delay1", type: "delay", label: simple.delay.label, config: simple.delay.config, position: simple.delay.position }));
    nodes.push(node);
    edges.push({ from: previous, to: node.id });
    previous = node.id;
  }
  column += 1;
  simple.actions.forEach((action, index) => {
    const node = place(strip({ id: action.id || `action${index + 1}`, type: "action", kind: action.kind, label: action.label, config: action.config, position: action.position }), index);
    nodes.push(node);
    edges.push({ from: previous, to: node.id });
  });
  const definition = { schema_version: 1, nodes, edges };
  if (simple.settings && Object.keys(simple.settings).length) definition.settings = simple.settings;
  return definition;
}

export function uniqueId(definition, prefix) {
  const ids = new Set(definition.nodes.map((n) => n.id));
  for (let i = 1; ; i += 1) if (!ids.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

export function clone(value) { return JSON.parse(JSON.stringify(value)); }

function scopeText(ids) {
  if (!ids || !ids.length) return "no machines";
  if (ids.includes("*")) return "any machine";
  return ids.join(", ");
}

export function describeNode(node) {
  const c = node.config || {};
  switch (node.type) {
    case "trigger":
      if (node.kind === "telemetry") return `${String(c.sensor || "sensor").replace(/_/g, " ")} on ${scopeText(c.machine_ids)}`;
      if (node.kind === "machine_state") return `${scopeText(c.machine_ids)} → ${c.states && c.states.length ? c.states.join("/") : "any state"}`;
      if (node.kind === "alarm_transition") return `alarm ${c.transitions && c.transitions.length ? c.transitions.join("/").toLowerCase() : "any transition"} on ${scopeText(c.machine_ids)}`;
      if (node.kind === "offline") return `${scopeText(c.machine_ids)} offline`;
      return "choose a trigger";
    case "condition":
      return c.field ? `${String(c.field).replace(/_/g, " ")} ${OPERATOR_LABELS[c.operator] || "?"} ${c.value ?? "?"}` : "incomplete condition";
    case "delay":
      return c.mode === "debounce" ? `at most once / ${c.seconds}s` : `holds for ${c.seconds}s`;
    case "action":
      switch (node.kind) {
        case "create_notification": return `notify: ${c.title || "…"}`;
        case "acknowledge_alarm": return "acknowledge alarm";
        case "write_event": return `event ${c.event_type || "…"}`;
        case "set_profile": return `profile → ${c.profile || "…"}`;
        case "machine_command": return `${c.action || "…"} → ${c.target === "trigger" ? "trigger machine" : c.target || "…"}`;
        default: return "choose an action";
      }
    default:
      return node.type;
  }
}

export function nodeTitle(node) {
  if (node.label) return node.label;
  if (node.type === "trigger") return TRIGGER_LABELS[node.kind] || "Trigger";
  if (node.type === "action") return ACTION_LABELS[node.kind] || "Action";
  return node.type === "condition" ? "Condition" : "Delay";
}
