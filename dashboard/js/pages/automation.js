import { h, replace, badge, fmtTime, fmtUtc, fmtNumber, titleCase, toast, confirmDialog, modal, segmented, table, loading, failure, notice, emptyState, debounce, select } from "../ui.js";
import { simpleEditor } from "../automation/simple.js";
import { flowEditor } from "../automation/flow.js";
import { clone, fromSimple, newRule, describeNode } from "../automation/model.js";

export default {
  id: "automation",
  title: "Automation",
  group: "Configure",
  icon: "⚡",
  permission: "automation.read",
  render(container, { rest }, ctx) {
    if (rest[0] === "executions") return executionsView(container, ctx, null);
    if (rest[0]) return editorView(container, ctx, rest[0] === "new" ? null : rest[0]);
    return listView(container, ctx);
  },
};

// ---------------- Rule list ----------------
function listView(container, ctx) {
  let status = "";
  let q = "";
  const canManage = ctx.can("automation.manage");
  const body = h("div", { class: "stack" }, loading("Loading rules…"));
  const executor = h("div");
  container.append(
    h("section", { class: "card" }, h("div", { class: "filters" },
      h("label", { class: "field" }, "Status", select([["", "Active (not archived)"], ["DRAFT", "Draft"], ["ENABLED", "Enabled"], ["PAUSED", "Paused"], ["DISABLED", "Disabled"], ["ARCHIVED", "Archived"]], status, (v) => { status = v; load(); })),
      h("label", { class: "field" }, "Search", h("input", { type: "search", placeholder: "Name or description", oninput: debounce((e) => { q = e.target.value; load(); }, 300) })),
      h("span", { style: { flex: 1 } }),
      h("a", { class: "btn", href: "#/automation/executions" }, "Execution history"),
      canManage ? h("a", { class: "btn primary", href: "#/automation/new" }, "+ New rule") : null)),
    executor, body);

  async function load() {
    try {
      const data = await ctx.api.get("/automation/rules", { status, q });
      const x = data.executor;
      replace(executor, h("div", { class: "row" },
        badge(x.queue > 100 ? "DEGRADED" : "HEALTHY", `Executor: ${x.enabled_rules} enabled rule${x.enabled_rules === 1 ? "" : "s"}`),
        badge("INFO", `Queue ${x.queue}`), badge("INFO", `Active ${x.active}`),
        h("span", { class: "faint" }, "Rules evaluate on the server; the dashboard only edits and observes them.")));
      if (!data.rules.length) {
        replace(body, emptyState("No automation rules yet", "Rules react to sensor readings, machine states, alarms, and offline machines.", canManage ? h("a", { class: "btn primary", href: "#/automation/new" }, "Create your first rule") : null));
        return;
      }
      replace(body, h("section", { class: "card" }, table([
        { label: "Rule", render: (r) => h("span", null, h("a", { href: `#/automation/${r.rule_id}` }, h("b", null, r.name)), h("div", { class: "muted", style: { fontSize: "12px", maxWidth: "520px" } }, r.summary)) },
        { label: "Status", render: (r) => h("span", { class: "stack", style: { gap: "4px" } }, badge(r.status), r.has_unpublished_changes ? badge("DRAFT", "Unpublished changes") : null, !r.valid ? badge("CRITICAL", "Invalid draft") : null) },
        { label: "Mode", render: (r) => (r.simple_compatible ? badge("outline", "Simple") : badge("outline", "Flow")) },
        { label: "Scope", render: (r) => h("span", null, r.trigger_kinds.map(titleCase).join(", "), r.command_capable ? h("div", null, badge("WARNING", "Sends simulator commands")) : null) },
        { label: "Last run", render: (r) => (r.last_execution_at ? h("span", null, badge(r.last_execution_status), h("div", { class: "faint", style: { fontSize: "11.5px" } }, fmtTime(r.last_execution_at, { date: true }))) : h("span", { class: "faint" }, "never")) },
        { label: "24 h", num: true, render: (r) => h("span", null, `${r.executions_24h} runs`, r.failures_24h ? h("div", { class: "field-error" }, `${r.failures_24h} failed`) : null) },
        { label: "Version", num: true, render: (r) => `v${r.current_version}${r.published_version ? ` (live v${r.published_version})` : ""}` },
      ], data.rules)));
    } catch (error) {
      replace(body, failure(error, load));
    }
  }
  load();
  ctx.on("automation_rule", debounce(load, 400));
  ctx.on("automation_execution", debounce(load, 1500));
  return () => {};
}

// ---------------- Editor ----------------
function editorView(container, ctx, ruleId) {
  const canManage = ctx.can("automation.manage");
  const state = {
    catalog: null, rule: null, name: "", description: "", definition: null, mode: "SIMPLE", simple: null,
    validation: null, dirty: false, saving: false, versions: [],
  };
  const header = h("section", { class: "card" }, loading("Loading rule…", 1));
  const summaryEl = h("div");
  const issuesEl = h("div");
  const editorHost = h("div");
  const side = h("div", { class: "stack" });
  container.append(header, summaryEl, issuesEl, editorHost, side);
  let flow = null;

  const validate = debounce(async () => {
    try {
      state.validation = await ctx.api.post("/automation/validate", { definition: state.definition });
    } catch (error) {
      state.validation = { valid: false, errors: [{ code: error.code, message: error.message }], summary: "" };
    }
    paintValidation();
    if (flow) flow.refresh();
  }, 350);

  const markChanged = () => { state.dirty = true; paintHeader(); validate(); };

  async function boot() {
    try {
      state.catalog = await ctx.api.get("/automation/catalog");
      if (ruleId) {
        const data = await ctx.api.get(`/automation/rules/${ruleId}`);
        state.rule = data.rule;
        state.name = data.rule.name;
        state.description = data.rule.description || "";
        state.definition = data.definition;
        state.validation = data.validation;
        state.versions = data.versions;
        state.mode = data.editor_mode === "FLOW" || !data.validation.simple_compatible ? "FLOW" : "SIMPLE";
      } else {
        if (!canManage) { replace(header, failure({ denied: true, details: { permission: "automation.manage" } })); return; }
        state.name = "High temperature notification";
        state.definition = newRule(state.catalog);
        state.mode = "SIMPLE";
        state.dirty = true;
        validate();
      }
      if (state.mode === "SIMPLE") await toSimpleMode(true);
      paintAll();
    } catch (error) {
      replace(header, failure(error, boot));
    }
  }

  async function toSimpleMode(silent) {
    try {
      const result = await ctx.api.post("/automation/convert", { to: "simple", definition: state.definition });
      state.simple = result.simple;
      state.mode = "SIMPLE";
      return true;
    } catch (error) {
      state.mode = "FLOW";
      if (!silent) toast(error.code === "FLOW_ONLY" ? `${error.message} (${error.details && error.details.reason ? error.details.reason.replace("FLOW_ONLY: ", "") : ""})` : error.message, "warn", 7000);
      return false;
    }
  }

  function paintAll() { paintHeader(); paintValidation(); paintEditor(); paintSide(); }

  function paintHeader() {
    const r = state.rule;
    const nameInput = h("input", { type: "text", value: state.name, maxlength: 100, "aria-label": "Rule name", disabled: !canManage, style: { fontSize: "17px", fontWeight: "650", minWidth: "320px" }, oninput: (e) => { state.name = e.target.value; state.dirty = true; } });
    const descInput = h("input", { type: "text", value: state.description, maxlength: 1000, placeholder: "Description (optional)", "aria-label": "Rule description", disabled: !canManage, style: { minWidth: "420px" }, oninput: (e) => { state.description = e.target.value; state.dirty = true; } });
    const modes = segmented([["SIMPLE", "Simple"], ["FLOW", "Flow"]], state.mode, async (mode) => {
      if (mode === state.mode) return;
      if (mode === "FLOW") {
        state.mode = "FLOW";
      } else if (!(await toSimpleMode(false))) {
        paintHeader();
        return;
      }
      paintEditor();
      paintHeader();
    }, "Editor mode");
    const actions = [];
    if (canManage) {
      actions.push(h("button", { class: "btn primary", disabled: state.saving, onclick: save }, state.dirty ? "Save draft" : "Saved"));
      if (r) {
        actions.push(h("button", { class: "btn", onclick: dryRun }, "▷ Test (dry run)"));
        if (r.status !== "ARCHIVED") actions.push(h("button", { class: "btn", disabled: state.dirty || !(state.validation && state.validation.valid), title: state.dirty ? "Save first" : "", onclick: publish }, r.published_version === r.current_version && r.status === "ENABLED" ? "Published" : "Publish & enable"));
        if (r.status === "ENABLED") actions.push(h("button", { class: "btn", onclick: () => transition("pause") }, "Pause"));
        if (["PAUSED", "DISABLED"].includes(r.status) && r.published_version) actions.push(h("button", { class: "btn", onclick: () => transition("resume") }, "Resume"));
        if (["ENABLED", "PAUSED"].includes(r.status)) actions.push(h("button", { class: "btn danger", onclick: () => transition("disable") }, "Disable"));
        if (["DRAFT", "DISABLED", "PAUSED"].includes(r.status)) actions.push(h("button", { class: "btn ghost", onclick: () => transition("archive") }, "Archive"));
        actions.push(h("button", { class: "btn ghost", onclick: duplicate }, "Duplicate"));
      }
    } else {
      actions.push(h("span", { class: "faint" }, "Read-only (requires automation.manage)"));
      if (r) actions.push(h("button", { class: "btn", onclick: dryRun }, "▷ Test (dry run)"));
    }
    replace(header,
      h("div", { class: "row" }, h("a", { class: "btn small ghost", href: "#/automation" }, "← Rules"),
        r ? badge(r.status) : badge("DRAFT", "New rule"),
        r ? badge("outline", `Draft v${r.current_version}${r.published_version ? ` · live v${r.published_version}` : " · not published"}`) : null,
        state.dirty ? badge("WARNING", "Unsaved changes") : null,
        r && r.consecutive_failures ? badge("CRITICAL", `${r.consecutive_failures} consecutive failures`) : null),
      h("div", { class: "row", style: { marginTop: "10px" } }, nameInput, descInput),
      h("div", { class: "row", style: { marginTop: "10px" } }, modes, h("span", { style: { flex: 1 } }), actions));
    ctx.setTitle(r ? `Automation · ${state.name}` : "New automation rule");
  }

  function paintValidation() {
    const v = state.validation;
    if (!v) { replace(summaryEl); replace(issuesEl); return; }
    replace(summaryEl, h("div", { class: "summary-sentence", role: "status" }, h("b", null, "This rule: "), v.summary || "—"));
    const nodeName = (id) => {
      const node = state.definition.nodes.find((n) => n.id === id);
      return node ? `${node.type} “${describeNode(node)}”` : id;
    };
    replace(issuesEl, v.valid
      ? h("div", { class: "row" }, badge("GOOD", "Valid"), v.command_capable ? badge("WARNING", "Can send simulator commands — publishing requires confirmation") : null,
        v.required_permissions && v.required_permissions.length ? h("span", { class: "faint" }, `Publishing requires: ${v.required_permissions.join(", ")}`) : null)
      : h("section", { class: "card" }, h("h2", null, badge("CRITICAL", `${v.errors.length} issue${v.errors.length === 1 ? "" : "s"}`), "Fix these before publishing"),
        h("ul", { class: "issues" }, v.errors.map((e) => h("li", null, e.node_id ? h("button", { onclick: () => focusNode(e.node_id) }, nodeName(e.node_id)) : null, e.node_id ? ": " : "", e.message)))));
  }

  function focusNode(id) {
    if (state.mode !== "FLOW") { state.mode = "FLOW"; paintHeader(); paintEditor(); }
    if (flow) flow.select(id);
  }

  const invalidNodes = () => new Set(((state.validation && state.validation.errors) || []).map((e) => e.node_id).filter(Boolean));
  const issuesFor = (id) => ((state.validation && state.validation.errors) || []).filter((e) => e.node_id === id);

  function paintEditor() {
    flow = null;
    const readOnly = !canManage;
    if (state.mode === "SIMPLE") {
      const editor = simpleEditor(state.simple, state.catalog, {
        issuesFor,
        onChange: (simple) => { state.definition = fromSimple(clone(simple)); markChanged(); },
      });
      replace(editorHost, readOnly ? h("fieldset", { disabled: true, style: { border: 0, padding: 0, margin: 0 } }, editor) : editor);
    } else {
      flow = flowEditor(state.definition, state.catalog, {
        invalidNodes,
        onChange: (def) => { state.definition = def; state.simple = null; markChanged(); },
      });
      replace(editorHost, readOnly ? h("div", null, notice("info", "Read-only view. Changes you make here cannot be saved."), flow.element) : flow.element);
    }
  }

  async function paintSide() {
    if (!state.rule) { replace(side); return; }
    const execs = h("div", null, loading("Loading executions…", 2));
    replace(side, h("div", { class: "grid two" },
      h("section", { class: "card" }, h("div", { class: "card-header" }, h("h2", null, "Recent executions"), h("span", { class: "spacer" }), h("a", { class: "btn small", href: "#/automation/executions" }, "All →")), execs),
      h("section", { class: "card" }, h("h2", null, "Versions"),
        table([
          { label: "Version", render: (v) => `v${v.version}` },
          { label: "Status", render: (v) => badge(v.status === "PUBLISHED" ? "ENABLED" : v.status === "VALIDATED" ? "GOOD" : v.status, titleCase(v.status)) },
          { label: "Mode", render: (v) => titleCase(v.editor_mode) },
          { label: "Saved", render: (v) => `${v.created_by || "—"} · ${fmtTime(v.created_at, { date: true })}` },
        ], state.versions))));
    try {
      const data = await ctx.api.get(`/automation/rules/${state.rule.rule_id}/executions`, { page_size: 15 });
      replace(execs, executionTable(data.executions, false));
    } catch (error) {
      replace(execs, failure(error));
    }
  }

  async function save() {
    if (state.name.trim().length < 3) { toast("Name the rule (at least 3 characters).", "warn"); return; }
    state.saving = true;
    paintHeader();
    try {
      const payload = { name: state.name.trim(), description: state.description, definition: state.definition, editor_mode: state.mode };
      if (!state.rule) {
        const result = await ctx.api.post("/automation/rules", payload);
        state.dirty = false;
        toast(result.validation.valid ? "Rule saved as a draft. Test it, then publish to enable." : "Draft saved with validation issues.");
        ctx.navigate(`/automation/${result.rule.rule_id}`);
        return;
      }
      const result = await ctx.api.put(`/automation/rules/${state.rule.rule_id}`, { ...payload, base_version: state.rule.current_version });
      state.rule = result.rule;
      state.validation = result.validation;
      state.dirty = false;
      state.versions = (await ctx.api.get(`/automation/rules/${state.rule.rule_id}`)).versions;
      toast(`Draft v${result.version} saved.${state.rule.published_version ? " The published version keeps running until you publish this one." : ""}`);
      paintAll();
    } catch (error) {
      if (error.code === "VERSION_CONFLICT") toast("Someone else changed this rule. Reload to see the latest version — your edits are still on screen.", "error", 9000);
      else toast(error.message, "error");
    } finally {
      state.saving = false;
      paintHeader();
    }
  }

  async function publish(confirmed = false) {
    try {
      const result = await ctx.api.post(`/automation/rules/${state.rule.rule_id}/publish`, { version: state.rule.current_version, confirm_simulator_commands: confirmed === true });
      state.rule = result.rule;
      toast(`Published v${state.rule.published_version}. The rule is enabled.`);
      paintAll();
    } catch (error) {
      if (error.status === 428) {
        const ok = await confirmDialog({
          title: "Enable a rule that sends simulator commands?",
          message: h("div", { class: "stack" }, h("p", null, "When it runs, this rule sends commands to the simulator. FactoryOS cannot reach real equipment; the commands only change the simulation."),
            h("div", { class: "summary-sentence" }, (error.details && error.details.summary) || "")),
          confirmLabel: "Confirm simulator-only scope and enable",
        });
        if (ok) publish(true);
        return;
      }
      toast(error.details && error.details.missing ? `${error.message} Missing: ${error.details.missing.join(", ")}` : error.message, "error", 8000);
    }
  }

  async function transition(name, confirmed = false) {
    if (name === "disable" || name === "archive") {
      if (!(await confirmDialog({ title: `${titleCase(name)} “${state.name}”?`, message: name === "archive" ? "Archived rules are hidden and cannot be edited or enabled." : "The rule stops running until it is resumed.", confirmLabel: titleCase(name), danger: true }))) return;
    }
    try {
      const result = await ctx.api.post(`/automation/rules/${state.rule.rule_id}/${name}`, { confirm_simulator_commands: confirmed === true });
      state.rule = result.rule;
      toast(`Rule ${result.rule.status.toLowerCase()}.`);
      paintAll();
    } catch (error) {
      if (error.status === 428 && (await confirmDialog({ title: "Resume a command-capable rule?", message: "This rule sends simulator commands when it runs.", confirmLabel: "Confirm and resume" }))) {
        transition(name, true);
        return;
      }
      toast(error.message, "error");
    }
  }

  async function duplicate() {
    try {
      const result = await ctx.api.post(`/automation/rules/${state.rule.rule_id}/duplicate`);
      toast("Copy created as a draft.");
      ctx.navigate(`/automation/${result.rule.rule_id}`);
    } catch (error) { toast(error.message, "error"); }
  }

  async function dryRun() {
    const trigger = state.definition.nodes.find((n) => n.type === "trigger");
    const out = h("div", { class: "stack" });
    let sampleValue = "";
    const runIt = async () => {
      replace(out, loading("Evaluating…", 1));
      try {
        const body = { definition: state.definition };
        if (sampleValue !== "" && trigger && trigger.kind === "telemetry") {
          const machine = (trigger.config.machine_ids || []).find((id) => id !== "*") || state.catalog.machines[0].machine_id;
          body.sample = { kind: "telemetry", machine_id: machine, sensor: trigger.config.sensor, value: Number(sampleValue) };
        }
        const result = await ctx.api.post(`/automation/rules/${state.rule.rule_id}/dry-run`, body);
        replace(out,
          notice("info", "Dry run: nothing was executed, stored, or sent. The result shows what would happen."),
          h("div", { class: "row" }, h("b", null, "Event:"), `${titleCase(result.event.kind)} on ${result.event.machine_id}${result.event.sensor ? ` · ${result.event.sensor}` : ""}`,
            h("span", { class: "mono faint" }, JSON.stringify(result.event.fields))),
          h("div", { class: "row" }, result.matched ? badge("GOOD", "Rule would fire") : badge("SKIPPED", "Rule would not fire")),
          h("ul", { class: "steps-trace" }, (result.steps || []).map((step) => {
            const stops = ["failed", "pending", "debounced", "already_fired"].includes(step.result);
            const extra = step.actual !== undefined ? `actual ${step.actual}` : step.seconds ? `${step.seconds}s` : step.held_sec !== undefined ? `held ${step.held_sec}s` : "";
            return h("li", null, badge(stops ? "SKIPPED" : "GOOD", titleCase(step.result)), h("b", null, `${step.type} ${step.node_id}`), h("span", { class: "muted" }, extra));
          })),
          result.would_execute.length ? h("div", null, h("b", null, "Would execute:"), h("ul", null, result.would_execute.map((a) => h("li", null, a.description, a.simulator_command ? " (simulator command)" : "")))) : null);
      } catch (error) {
        replace(out, failure(error));
      }
    };
    const sampleInput = trigger && trigger.kind === "telemetry"
      ? h("label", { class: "field" }, `Sample ${trigger.config.sensor || "value"} (leave blank to use the latest real reading)`, h("input", { type: "number", step: "any", oninput: (e) => { sampleValue = e.target.value; } }))
      : h("p", { class: "muted" }, "Uses the latest matching data as the sample event.");
    modal({
      title: `Dry run: ${state.name}`,
      wide: true,
      body: h("div", { class: "stack" }, state.dirty ? notice("warn", "Testing the unsaved definition currently on screen.") : null, sampleInput, out),
      actions: [(close) => h("button", { class: "btn ghost", onclick: () => close(null) }, "Close"), () => h("button", { class: "btn primary", onclick: runIt }, "Run test")],
    });
  }

  boot();
  ctx.on("automation_execution", (event) => { if (state.rule && event.rule_id === state.rule.rule_id) debounce(paintSide, 800)(); });
  ctx.on("automation_rule", async (event) => {
    if (!state.rule || event.rule_id !== state.rule.rule_id) return;
    try { state.rule = (await ctx.api.get(`/automation/rules/${state.rule.rule_id}`)).rule; paintHeader(); } catch { /* keep current view */ }
  });
  const beforeUnload = (event) => { if (state.dirty && canManage) { event.preventDefault(); event.returnValue = ""; } };
  window.addEventListener("beforeunload", beforeUnload);
  return () => window.removeEventListener("beforeunload", beforeUnload);
}

// ---------------- Executions ----------------
function executionTable(rows, showRule = true) {
  return table([
    { label: "Started", render: (e) => h("span", { title: fmtUtc(e.started_at) }, fmtTime(e.started_at, { date: true })) },
    showRule ? { label: "Rule", render: (e) => h("a", { href: `#/automation/${e.rule_id}` }, `${e.rule_name} v${e.rule_version}`) } : null,
    { label: "Status", render: (e) => badge(e.status, e.status === "TIMED_OUT" ? "Timed out · unknown" : null) },
    { label: "Trigger", render: (e) => h("span", null, titleCase(e.trigger_type || ""), h("div", { class: "mono faint" }, String(e.trigger_event_id || "").slice(-22))) },
    { label: "Result", render: (e) => h("span", { class: "muted" }, e.error_code ? h("b", { class: "field-error" }, `${e.error_code} `) : null, summarizeResult(e.result_json)) },
    { label: "Depth", num: true, render: (e) => e.depth },
    { label: "Duration", num: true, render: (e) => (e.duration_ms === null ? "—" : `${fmtNumber(e.duration_ms, 0)} ms`) },
  ].filter(Boolean), rows, { empty: "No executions yet." });
}

function summarizeResult(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (result.summary) return result.summary;
  if (Array.isArray(result.actions)) return result.actions.map((a) => `${a.kind}: ${a.status}${a.detail ? ` (${String(a.detail).slice(0, 40)})` : ""}`).join("; ");
  if (result.reason) return result.reason;
  return JSON.stringify(result).slice(0, 140);
}

function executionsView(container, ctx) {
  let status = "";
  const body = h("section", { class: "card" }, loading());
  container.append(h("section", { class: "card" }, h("div", { class: "filters" },
    h("a", { class: "btn small ghost", href: "#/automation" }, "← Rules"),
    h("label", { class: "field" }, "Status", select([["", "All"], ["SUCCEEDED", "Succeeded"], ["FAILED", "Failed"], ["TIMED_OUT", "Timed out"], ["SKIPPED", "Skipped"], ["MATCHED", "Matched (waiting)"]], status, (v) => { status = v; load(); })),
    h("span", { class: "faint" }, "Skipped runs record why (cooldown, rate limit, duplicate, loop depth)."))), body);
  async function load() {
    try {
      const data = await ctx.api.get("/automation/executions", { status, page_size: 100 });
      replace(body, h("h2", null, "Execution history"), executionTable(data.executions));
    } catch (error) {
      replace(body, failure(error, load));
    }
  }
  load();
  ctx.on("automation_execution", debounce(load, 800));
  return () => {};
}
