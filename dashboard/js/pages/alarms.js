import { h, replace, badge, fmtNumber, fmtTime, fmtUtc, fmtAge, ageOf, titleCase, toast, formDialog, modal, select, segmented, table, loading, failure, notice, emptyState } from "../ui.js";
import { sensorLabel } from "./common.js";

const TABS = [["active", "Active"], ["history", "History"], ["thresholds", "Thresholds"], ["notifications", "Notifications"]];

export default {
  id: "alarms",
  title: "Alarms",
  group: "Respond",
  icon: "▲",
  permission: "monitor.read",
  render(container, { rest, query }, ctx) {
    let tab = TABS.some((t) => t[0] === rest[0]) ? rest[0] : "active";
    const filters = { severity: "", machine_id: query.machine_id || "", type: "", hours: 24 };
    const body = h("div", { class: "stack" });
    const tabs = segmented(TABS, tab, (value) => { tab = value; history.replaceState(null, "", `#/alarms/${value}`); load(); }, "Alarm views");
    container.append(h("div", { class: "row" }, tabs), body);
    let controller = null;

    async function load() {
      if (controller) controller.abort();
      controller = new AbortController();
      const { signal } = controller;
      if (!body.firstChild) replace(body, loading());
      try {
        if (tab === "active" || tab === "history") await paintAlarms(signal);
        else if (tab === "thresholds") await paintThresholds(signal);
        else await paintNotifications(signal);
      } catch (error) {
        if (error.name !== "AbortError") replace(body, failure(error, load));
      }
    }

    function filterBar() {
      return h("section", { class: "card" }, h("div", { class: "filters" },
        h("label", { class: "field" }, "Severity", select([["", "All"], ["CRITICAL", "Critical"], ["WARNING", "Warning"], ["INFO", "Info"]], filters.severity, (v) => { filters.severity = v; load(); })),
        h("label", { class: "field" }, "Type", select([["", "All"], ["THRESHOLD", "Threshold"], ["BAD_QUALITY", "Bad quality"], ["STALE_DATA", "Stale data"], ["MACHINE_FAULT", "Machine fault"]], filters.type, (v) => { filters.type = v; load(); })),
        h("label", { class: "field" }, "Machine", h("input", { type: "text", value: filters.machine_id, placeholder: "M001", size: 6, onchange: (e) => { filters.machine_id = e.target.value.trim().toUpperCase(); load(); } })),
        tab === "history" ? h("label", { class: "field" }, "Triggered within", select([["24", "24 hours"], ["168", "7 days"], ["720", "30 days"], ["2160", "90 days"]], String(filters.hours), (v) => { filters.hours = Number(v); load(); })) : null));
    }

    async function paintAlarms(signal) {
      const params = { status: tab === "active" ? "open" : "all", severity: filters.severity, type: filters.type, machine_id: filters.machine_id, page_size: 200 };
      if (tab === "history") {
        params.to = new Date().toISOString();
        params.from = new Date(Date.now() - filters.hours * 3600e3).toISOString();
      }
      const data = await ctx.api.get("/alarms", params, { signal });
      const rows = data.alarms;
      replace(body, filterBar(),
        h("section", { class: "card" },
          h("div", { class: "card-header" }, h("h2", null, tab === "active" ? `Open alarms (${rows.length})` : `Alarm history (${rows.length}${data.has_more ? "+" : ""})`), h("span", { class: "spacer" }),
            tab === "active" ? h("span", { class: "faint" }, "Unacknowledged first, then by severity and age") : null),
          rows.length ? alarmTable(rows) : emptyState(tab === "active" ? "No open alarms" : "No alarms in this range", tab === "active" ? "All monitored conditions are within limits." : null)));
    }

    function alarmTable(rows) {
      return table([
        { label: "Severity", render: (a) => badge(a.severity) },
        { label: "Status", render: (a) => h("span", null, badge(a.status), a.acknowledged_by && a.status === "ACKNOWLEDGED" ? h("div", { class: "faint", style: { fontSize: "11px" } }, `by ${a.acknowledged_by}`) : null) },
        { label: "Machine", render: (a) => h("a", { href: `#/machines/${a.machine_id}` }, `${a.machine_id} · ${a.machine_name}`) },
        { label: "Condition", render: (a) => h("span", null, a.message, h("div", { class: "faint", style: { fontSize: "11.5px" } }, `${titleCase(a.alarm_type)}${a.sensor_name ? ` · ${sensorLabel(a.sensor_name)}` : ""}`)) },
        { label: "Value", num: true, render: (a) => (a.last_value === null || a.last_value === undefined ? "—" : `${fmtNumber(a.last_value, 2)} ${a.unit || ""}`) },
        { label: "Triggered", render: (a) => h("span", { title: fmtUtc(a.triggered_at) }, fmtTime(a.triggered_at, { date: true }), h("div", { class: "faint", style: { fontSize: "11px" } }, fmtAge(ageOf(a.triggered_at)))) },
        { label: "", render: (a) => h("div", { class: "row" },
          h("button", { class: "btn small ghost", onclick: () => details(a.alarm_id) }, "Details"),
          a.status === "ACTIVE" && ctx.can("alarms.acknowledge") ? h("button", { class: "btn small primary", onclick: () => acknowledge(a) }, "Acknowledge") : null,
          a.status !== "RESOLVED" && ctx.can("alarms.resolve") ? h("button", { class: "btn small", onclick: () => resolve(a) }, "Resolve") : null) },
      ], rows, { rowClass: (a) => (a.status === "RESOLVED" ? "" : a.severity === "CRITICAL" ? "row-critical" : a.severity === "WARNING" ? "row-warning" : "") });
    }

    async function acknowledge(alarm) {
      const done = await formDialog({
        title: `Acknowledge: ${alarm.message}`,
        submitLabel: "Acknowledge",
        fields: [{ name: "note", label: "Note (optional)", type: "textarea", placeholder: "What are you doing about it?" }],
        submit: (values) => ctx.api.post(`/alarms/${alarm.alarm_id}/acknowledge`, { note: values.note || undefined }),
      });
      if (done) { toast("Alarm acknowledged. It stays open until the condition clears or it is resolved."); load(); ctx.refreshAlarms(); }
    }

    async function resolve(alarm) {
      const done = await formDialog({
        title: `Resolve: ${alarm.message}`,
        submitLabel: "Resolve",
        fields: [{ name: "note", label: "Resolution note (required)", type: "textarea", placeholder: "Root cause and action taken" }],
        submit: (values) => ctx.api.post(`/alarms/${alarm.alarm_id}/resolve`, { note: values.note }),
      });
      if (done) { toast("Alarm resolved."); load(); ctx.refreshAlarms(); }
    }

    async function details(alarmId) {
      const bodyEl = h("div", { class: "stack" }, loading());
      modal({ title: "Alarm details", wide: true, body: bodyEl, actions: [(close) => h("button", { class: "btn", onclick: () => close(null) }, "Close")] });
      try {
        const data = await ctx.api.get(`/alarms/${alarmId}`);
        const a = data.alarm;
        replace(bodyEl,
          h("div", { class: "row" }, badge(a.severity), badge(a.status), h("b", null, a.message)),
          h("div", { class: "muted" }, `${a.machine_id} · ${a.machine_name} · ${titleCase(a.alarm_type)}${a.sensor_name ? ` · ${sensorLabel(a.sensor_name)}` : ""}`),
          h("div", { class: "muted" }, `Threshold ${a.threshold ?? "—"} · recorded ${fmtNumber(a.value_recorded, 2)} · last ${fmtNumber(a.last_value, 2)} ${a.unit || ""}`),
          a.resolution ? notice("info", `Resolution: ${a.resolution}`) : null,
          h("h3", { style: { margin: "8px 0 0", fontSize: "13px" } }, "Lifecycle"),
          h("ul", { class: "timeline" }, data.transitions.map((t) => h("li", { class: t.transition === "RESOLVED" ? "ok" : t.severity === "CRITICAL" ? "crit" : "warn" },
            h("b", null, titleCase(t.transition)), ` · ${t.severity || ""} `, h("span", { class: "muted" }, t.actor ? `by ${t.actor}` : "by alarm engine"),
            t.details_json && t.details_json.note ? h("div", null, `“${t.details_json.note}”`) : null,
            h("div", { class: "faint", style: { fontSize: "12px" } }, fmtUtc(t.occurred_at))))));
      } catch (error) {
        replace(bodyEl, failure(error));
      }
    }

    async function paintThresholds(signal) {
      const data = await ctx.api.get("/alarm-config", { machine_id: filters.machine_id || undefined }, { signal });
      const editable = ctx.can("alarms.configure");
      replace(body,
        editable ? notice("info", "Threshold changes apply immediately to new readings and are recorded in the audit log.") : notice("info", "Read-only: changing thresholds requires alarms.configure."),
        h("section", { class: "card" }, table([
          { label: "Machine", render: (s) => `${s.machine_id} · ${s.machine_name}` },
          { label: "Sensor", render: (s) => `${sensorLabel(s.sensor_name)} (${s.unit})` },
          { label: "Crit low", num: true, render: (s) => s.critical_low ?? "—" },
          { label: "Warn low", num: true, render: (s) => s.warning_low ?? "—" },
          { label: "Warn high", num: true, render: (s) => s.warning_high ?? "—" },
          { label: "Crit high", num: true, render: (s) => s.critical_high ?? "—" },
          { label: "Hysteresis", num: true, render: (s) => s.hysteresis },
          { label: "Cooldown", num: true, render: (s) => `${s.cooldown_sec}s` },
          { label: "Enabled", render: (s) => (s.enabled ? badge("ENABLED") : badge("DISABLED")) },
          { label: "Changed", render: (s) => (s.updated_by ? `${s.updated_by} · ${fmtTime(s.updated_at, { date: true })}` : "default") },
          { label: "", render: (s) => (editable ? h("button", { class: "btn small", onclick: () => editThreshold(s) }, "Edit") : null) },
        ], data.sensors, { empty: "No sensors match." })));
    }

    async function editThreshold(s) {
      const num = (name, label, value) => ({ name, label, type: "number", step: "any", value: value ?? "", help: name === "hysteresis" ? null : "Leave blank for no limit" });
      const done = await formDialog({
        title: `${s.machine_id} · ${sensorLabel(s.sensor_name)} limits (${s.unit})`,
        fields: [
          num("critical_low", "Critical low", s.critical_low), num("warning_low", "Warning low", s.warning_low),
          num("warning_high", "Warning high", s.warning_high), num("critical_high", "Critical high", s.critical_high),
          { name: "hysteresis", label: `Hysteresis (${s.unit})`, type: "number", step: "any", value: s.hysteresis },
          { name: "cooldown_sec", label: "Re-trigger cooldown (seconds)", type: "number", value: s.cooldown_sec },
          { name: "enabled", label: "Alarm evaluation enabled", type: "checkbox", value: s.enabled },
        ],
        submit: (values) => ctx.api.put(`/alarm-config/${s.sensor_id}`, values),
      });
      if (done) { toast("Thresholds saved."); load(); }
    }

    async function paintNotifications(signal) {
      const data = await ctx.api.get("/notifications", { page_size: 100 }, { signal });
      replace(body, h("section", { class: "card" }, h("h2", null, "Automation notifications"),
        table([
          { label: "Severity", render: (n) => badge(n.severity) },
          { label: "Title", render: (n) => h("span", null, h("b", null, n.title), n.message ? h("div", { class: "muted" }, n.message) : null) },
          { label: "Machine", render: (n) => n.machine_id || "—" },
          { label: "Rule", render: (n) => (n.rule_id ? h("a", { href: `#/automation/${n.rule_id}` }, n.rule_name || "rule") : "—") },
          { label: "Created", render: (n) => fmtTime(n.created_at, { date: true }) },
          { label: "Status", render: (n) => (n.acknowledged_at ? badge("ACKNOWLEDGED", `Ack by ${n.acknowledged_by_name || "user"}`) : badge("ACTIVE", "New")) },
          { label: "", render: (n) => (!n.acknowledged_at && ctx.can("alarms.acknowledge") ? h("button", { class: "btn small", onclick: async () => {
            try { await ctx.api.post(`/notifications/${n.notification_id}/acknowledge`); load(); } catch (error) { toast(error.message, "error"); }
          } }, "Acknowledge") : null) },
        ], data.notifications, { empty: "No notifications yet. Automation rules create them." })));
    }

    load();
    ctx.on("alarm", () => { if (tab === "active" || tab === "history") debounced(); });
    ctx.on("notification", () => { if (tab === "notifications") debounced(); });
    ctx.on("resync", () => load());
    let t = null;
    function debounced() { clearTimeout(t); t = setTimeout(load, 500); }
    return () => { clearTimeout(t); if (controller) controller.abort(); };
  },
};
