// Simple mode: When → And if → For → Then. Edits a constrained "simple" rule
// that maps losslessly to the flow graph (fromSimple).
import { h } from "../ui.js";
import { nodeForm } from "./forms.js";
import { defaultConfig } from "./model.js";

export function simpleEditor(simple, catalog, { onChange, issuesFor }) {
  const root = h("div", { class: "stack" });
  const changed = (repaint) => { onChange(simple); if (repaint) paint(); };

  const section = (step, title, ...children) => h("section", { class: "simple-section" },
    h("h3", null, h("span", { class: "step", "aria-hidden": "true" }, step), title), ...children);
  const issueList = (id) => {
    const issues = issuesFor(id);
    return issues.length ? h("ul", { class: "issues" }, issues.map((i) => h("li", null, i.message))) : null;
  };

  function paint() {
    const triggerKinds = [simple.trigger.kind];
    root.replaceChildren(
      section("1", "When",
        nodeForm(simple.trigger, catalog, { onChange: (node, repaint) => {
          // Conditions depend on the trigger's fields; reset any that no longer apply.
          if (repaint) simple.conditions = simple.conditions.filter((c) => Object.prototype.hasOwnProperty.call(catalog.trigger_fields[simple.trigger.kind] || {}, c.config.field));
          changed(repaint);
        } }),
        issueList(simple.trigger.id || "trigger")),
      section("2", "And if (optional)",
        simple.conditions.map((condition, index) => h("div", { class: "simple-item" },
          nodeForm(condition, catalog, { triggerKinds, onChange: (node, repaint) => changed(repaint) }),
          h("button", { class: "btn small ghost", "aria-label": "Remove condition", onclick: () => { simple.conditions.splice(index, 1); changed(true); } }, "✕ Remove"),
          issueList(condition.id || `condition${index + 1}`))),
        h("button", { class: "btn small", style: { alignSelf: "flex-start" }, onclick: () => {
          const fields = Object.entries(catalog.trigger_fields[simple.trigger.kind] || {});
          const [field, spec] = fields[0] || ["value", { type: "number" }];
          simple.conditions.push({ config: { field, operator: spec.type === "enum" ? "eq" : "gt", value: spec.type === "enum" ? spec.values[0] : 0 } });
          changed(true);
        } }, "+ Add condition")),
      section("3", "For (optional)",
        h("label", { class: "checkbox" }, h("input", { type: "checkbox", checked: Boolean(simple.delay), onchange: (e) => {
          simple.delay = e.target.checked ? { config: defaultConfig("delay") } : null;
          changed(true);
        } }), "Wait or debounce before acting"),
        simple.delay ? nodeForm(simple.delay, catalog, { onChange: (node, repaint) => changed(repaint) }) : null),
      section("4", "Then",
        simple.actions.map((action, index) => h("div", { class: "simple-item" },
          nodeForm(action, catalog, { onChange: (node, repaint) => changed(repaint) }),
          simple.actions.length > 1 ? h("button", { class: "btn small ghost", "aria-label": "Remove action", onclick: () => { simple.actions.splice(index, 1); changed(true); } }, "✕ Remove") : null,
          issueList(action.id || `action${index + 1}`))),
        simple.actions.length < 5 ? h("button", { class: "btn small", style: { alignSelf: "flex-start" }, onclick: () => {
          simple.actions.push({ kind: "create_notification", config: defaultConfig("action", "create_notification") });
          changed(true);
        } }, "+ Add action") : null),
      section("⚙", "Safeguards",
        h("div", { class: "row" },
          h("label", { class: "field" }, "Cooldown after a run (seconds)", h("input", { type: "number", min: 0, max: 86400, value: (simple.settings && simple.settings.cooldown_sec) ?? 0, oninput: (e) => { simple.settings = { ...(simple.settings || {}), cooldown_sec: Number.parseInt(e.target.value || "0", 10) }; changed(false); } })),
          h("label", { class: "field" }, `Max runs per minute (≤ ${catalog.limits.max_executions_per_minute})`, h("input", { type: "number", min: 1, max: catalog.limits.max_executions_per_minute, value: (simple.settings && simple.settings.max_executions_per_minute) ?? "", placeholder: "default", oninput: (e) => {
            const settings = { ...(simple.settings || {}) };
            if (e.target.value === "") delete settings.max_executions_per_minute; else settings.max_executions_per_minute = Number.parseInt(e.target.value, 10);
            simple.settings = settings;
            changed(false);
          } }))),
        h("p", { class: "faint", style: { margin: 0, fontSize: "12px" } }, `Each trigger event runs a rule version at most once. Rules triggered by automation actions stop after depth ${catalog.limits.max_depth}.`)));
  }
  paint();
  return root;
}
