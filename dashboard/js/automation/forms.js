// Config forms for rule nodes, shared by Simple mode and the Flow inspector.
import { h, titleCase } from "../ui.js";
import { TRIGGER_LABELS, ACTION_LABELS, OPERATOR_LABELS, defaultConfig } from "./model.js";

function field(label, input, help) {
  return h("label", { class: "field" }, label, input, help ? h("span", { class: "faint" }, help) : null);
}
function selectEl(options, value, onChange, attrs = {}) {
  return h("select", { ...attrs, onchange: (e) => onChange(e.target.value) },
    options.map(([key, label]) => h("option", { value: key, selected: String(key) === String(value) }, label)));
}
function multiCheck(options, values, onChange, label) {
  const set = new Set(values || []);
  return h("fieldset", { class: "row", style: { border: "0", padding: 0, margin: 0, gap: "6px 12px" } },
    h("legend", { class: "sr-only" }, label),
    options.map(([key, text]) => h("label", { class: "checkbox" },
      h("input", { type: "checkbox", checked: set.has(key), onchange: (e) => {
        if (e.target.checked) set.add(key); else set.delete(key);
        onChange([...set]);
      } }), text)));
}

/** Machine scope: "all machines" or a checked list. */
function scopeEditor(config, catalog, onChange) {
  const all = (config.machine_ids || []).includes("*");
  const wrap = h("div", { class: "stack", style: { gap: "6px" } });
  const paint = () => {
    const isAll = (config.machine_ids || []).includes("*");
    wrap.replaceChildren(
      h("label", { class: "checkbox" }, h("input", { type: "checkbox", checked: isAll, onchange: (e) => {
        config.machine_ids = e.target.checked ? ["*"] : [catalog.machines[0].machine_id];
        onChange();
        paint();
      } }), "All machines"),
      isAll ? null : multiCheck(catalog.machines.map((m) => [m.machine_id, m.machine_id]), config.machine_ids, (ids) => { config.machine_ids = ids.length ? ids : []; onChange(); }, "Machines"));
  };
  paint();
  return field(all ? "Machines" : "Machines", wrap);
}

function sensorsFor(config, catalog) {
  const ids = (config.machine_ids || []).includes("*") ? catalog.machines.map((m) => m.machine_id) : config.machine_ids || [];
  const names = new Map();
  for (const machine of catalog.machines) {
    if (!ids.includes(machine.machine_id)) continue;
    for (const s of machine.sensors) names.set(s.name, s.unit);
  }
  return [...names.entries()].sort();
}

/**
 * Renders the editor for one node. `onChange()` is called after any edit;
 * `onReplace(node)` when the kind changes (config is reset to defaults).
 */
export function nodeForm(node, catalog, { onChange, triggerKinds = [], allowKindChange = true }) {
  const c = node.config;
  const wrap = h("div", { class: "stack" });
  const changed = () => onChange(node);

  if (node.type === "trigger") {
    if (allowKindChange) wrap.append(field("Trigger", selectEl(catalog.triggers.map((k) => [k, TRIGGER_LABELS[k] || k]), node.kind, (kind) => {
      node.kind = kind;
      node.config = defaultConfig("trigger", kind, catalog);
      onChange(node, true);
    })));
    wrap.append(scopeEditor(c, catalog, changed));
    if (node.kind === "telemetry") {
      const sensors = sensorsFor(c, catalog);
      wrap.append(field("Sensor", selectEl([["", "Choose…"], ...sensors.map(([name, unit]) => [name, `${titleCase(name)} (${unit})`])], c.sensor, (v) => { c.sensor = v; changed(); })));
    }
    if (node.kind === "machine_state") {
      wrap.append(field("Only when the new state is (optional)", multiCheck(catalog.trigger_fields.machine_state.state.values.map((v) => [v, titleCase(v)]), c.states, (v) => { if (v.length) c.states = v; else delete c.states; changed(); }, "States")));
    }
    if (node.kind === "alarm_transition") {
      wrap.append(field("Transitions (optional)", multiCheck(catalog.trigger_fields.alarm_transition.transition.values.map((v) => [v, titleCase(v)]), c.transitions, (v) => { if (v.length) c.transitions = v; else delete c.transitions; changed(); }, "Transitions")));
      wrap.append(field("Severities (optional)", multiCheck(catalog.trigger_fields.alarm_transition.severity.values.map((v) => [v, titleCase(v)]), c.severities, (v) => { if (v.length) c.severities = v; else delete c.severities; changed(); }, "Severities")));
    }
    if (node.kind === "offline") wrap.append(h("p", { class: "faint", style: { margin: 0 } }, "Fires when a machine's telemetry goes stale (no data within the stale timeout)."));
    return wrap;
  }

  if (node.type === "condition") {
    const fields = new Map();
    for (const kind of triggerKinds.length ? triggerKinds : catalog.triggers) {
      for (const [key, spec] of Object.entries(catalog.trigger_fields[kind] || {})) fields.set(key, spec);
    }
    const spec = fields.get(c.field);
    const operators = Object.entries(catalog.operators).filter(([, op]) => !spec || op.types.includes(spec.type));
    const valueInput = spec && spec.type === "enum"
      ? selectEl(spec.values.map((v) => [v, titleCase(v)]), c.value, (v) => { c.value = v; changed(); }, { "aria-label": "Value" })
      : h("input", { type: "number", step: "any", value: c.value ?? "", "aria-label": "Value", oninput: (e) => { c.value = e.target.value === "" ? undefined : Number(e.target.value); changed(); } });
    wrap.append(h("div", { class: "row" },
      field("Field", selectEl([...fields.entries()].map(([key, s]) => [key, s.label]), c.field, (v) => {
        c.field = v;
        const next = fields.get(v);
        if (next && next.type === "enum") { c.value = next.values[0]; c.operator = "eq"; } else if (typeof c.value !== "number") c.value = 0;
        onChange(node, true);
      })),
      field("Operator", selectEl(operators.map(([key]) => [key, OPERATOR_LABELS[key] || key]), c.operator, (v) => { c.operator = v; changed(); })),
      field("Value", valueInput)));
    return wrap;
  }

  if (node.type === "delay") {
    wrap.append(h("div", { class: "row" },
      field("Mode", selectEl([["duration", "Condition holds for"], ["debounce", "At most once per"]], c.mode, (v) => { c.mode = v; changed(); })),
      field("Seconds", h("input", { type: "number", min: 1, max: 3600, step: 1, value: c.seconds, oninput: (e) => { c.seconds = Number.parseInt(e.target.value, 10); changed(); } }))),
    h("p", { class: "faint", style: { margin: 0 } }, c.mode === "debounce" ? "Passes the first matching event, then suppresses repeats for the window." : "Passes only when matching events continue for the whole duration (per machine)."));
    return wrap;
  }

  // Actions
  if (allowKindChange) {
    wrap.append(field("Action", selectEl(catalog.actions.map((a) => [a.kind, `${ACTION_LABELS[a.kind] || a.kind}${a.allowed ? "" : " (not permitted for your role)"}${a.simulator_command ? " · simulator" : ""}`]), node.kind, (kind) => {
      node.kind = kind;
      node.config = defaultConfig("action", kind, catalog);
      onChange(node, true);
    })));
  }
  const meta = catalog.actions.find((a) => a.kind === node.kind);
  if (meta && !meta.allowed) wrap.append(h("div", { class: "notice warn" }, `Publishing this rule requires ${meta.permission}, which your role does not have.`));
  switch (node.kind) {
    case "create_notification":
      wrap.append(field("Severity", selectEl([["INFO", "Info"], ["WARNING", "Warning"], ["CRITICAL", "Critical"]], c.severity, (v) => { c.severity = v; changed(); })));
      wrap.append(field("Title", h("input", { type: "text", maxlength: 120, value: c.title || "", oninput: (e) => { c.title = e.target.value; changed(); } })));
      wrap.append(field("Message", h("input", { type: "text", maxlength: 500, value: c.message || "", oninput: (e) => { c.message = e.target.value; changed(); } })));
      break;
    case "write_event":
      wrap.append(field("Event type", h("input", { type: "text", maxlength: 60, value: c.event_type || "", oninput: (e) => { c.event_type = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"); changed(); } }), "Uppercase letters, digits, underscores"));
      wrap.append(field("Message", h("input", { type: "text", maxlength: 500, value: c.message || "", oninput: (e) => { c.message = e.target.value; changed(); } })));
      break;
    case "set_profile":
      wrap.append(field("Profile", selectEl(catalog.profiles.map((p) => [p, titleCase(p)]), c.profile, (v) => { c.profile = v; changed(); })));
      wrap.append(h("div", { class: "notice warn" }, "Changes the whole simulated factory. Publishing requires confirming the simulator-only scope."));
      break;
    case "machine_command":
      wrap.append(field("Command", selectEl([["START", "Start"], ["STOP", "Stop"], ["RESET_FAULT", "Reset fault"]], c.action, (v) => { c.action = v; changed(); })));
      wrap.append(field("Target", selectEl([["trigger", "The machine that triggered the rule"], ...catalog.machines.map((m) => [m.machine_id, `${m.machine_id} · ${m.name}`])], c.target, (v) => { c.target = v; changed(); })));
      wrap.append(h("div", { class: "notice warn" }, "Sends a command to the simulator only. The run waits for the simulator's result; a timeout is recorded as unknown."));
      break;
    case "acknowledge_alarm":
      wrap.append(h("p", { class: "faint", style: { margin: 0 } }, "Acknowledges the alarm that triggered the rule. Only valid with alarm-transition triggers."));
      break;
    default:
      break;
  }
  return wrap;
}
