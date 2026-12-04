import { h, replace, badge, fmtTime, fmtUtc, titleCase, toast, formDialog, select, table, loading, failure, notice, emptyState } from "../ui.js";

// Timeline titles mix enum codes (STATE_CHANGED) with free text (alarm messages); only codes are title-cased.
const enumText = (value) => (/^[A-Z0-9_]+$/.test(String(value || "")) ? titleCase(value) : value);

export default {
  id: "maintenance",
  title: "Maintenance",
  group: "Respond",
  icon: "✚",
  permission: "maintenance.read",
  render(container, { query }, ctx) {
    let machineId = query.machine_id || "";
    let status = "";
    let machines = [];
    const controls = h("section", { class: "card" });
    const list = h("section", { class: "card" }, loading());
    const timeline = h("section", { class: "card" });
    container.append(controls, h("div", { class: "grid two" }, list, timeline));
    const canManage = ctx.can("maintenance.manage");

    const paintControls = (meta) => replace(controls, h("div", { class: "filters" },
      h("label", { class: "field" }, "Machine", select([["", "All machines"], ...machines.map((m) => [m.machine_id, `${m.machine_id} · ${m.name}`])], machineId, (v) => { machineId = v; load(); })),
      h("label", { class: "field" }, "Status", select([["", "All"], ...(meta ? meta.statuses : []).map((s) => [s, titleCase(s)])], status, (v) => { status = v; load(); })),
      h("span", { style: { flex: 1 } }),
      canManage ? h("button", { class: "btn primary", onclick: () => edit(null, meta) }, "+ New work order") : h("span", { class: "faint" }, "Read-only (requires maintenance.manage)")));

    async function load() {
      try {
        if (!machines.length) machines = (await ctx.api.get("/machines")).machines;
        const data = await ctx.api.get("/maintenance", { machine_id: machineId, status, page_size: 100 });
        paintControls(data);
        replace(list, h("h2", null, "Work orders"),
          table([
            { label: "Status", render: (r) => badge(r.status) },
            { label: "Machine", render: (r) => `${r.machine_id} · ${r.machine_name}` },
            { label: "Type", render: (r) => titleCase(r.maintenance_type) },
            { label: "Summary", render: (r) => h("span", null, h("b", null, r.summary), r.notes ? h("div", { class: "muted", style: { fontSize: "12px" } }, r.notes) : null) },
            { label: "Scheduled", render: (r) => (r.scheduled_at ? fmtTime(r.scheduled_at, { date: true, seconds: false }) : "—") },
            { label: "Completed", render: (r) => (r.completed_at ? fmtTime(r.completed_at, { date: true, seconds: false }) : "—") },
            { label: "", render: (r) => (canManage ? h("button", { class: "btn small", onclick: () => edit(r, data) }, "Edit") : null) },
          ], data.records, { empty: "No maintenance records match these filters." }));
        paintTimeline();
      } catch (error) {
        replace(list, failure(error, load));
      }
    }

    async function paintTimeline() {
      if (!machineId) {
        replace(timeline, h("h2", null, "Machine timeline"), emptyState("Select a machine", "The timeline combines alarms, events, commands, and maintenance for one machine over 7 days."));
        return;
      }
      replace(timeline, h("h2", null, `${machineId} timeline (7 days)`), loading());
      try {
        const data = await ctx.api.get(`/machines/${machineId}/timeline`);
        replace(timeline, h("h2", null, `${machineId} timeline (7 days)`),
          data.items.length ? h("ul", { class: "timeline" }, data.items.slice(0, 80).map((item) => h("li", { class: item.kind === "alarm" ? (item.severity === "CRITICAL" ? "crit" : "warn") : item.kind === "maintenance" ? "ok" : "info" },
            badge(item.kind === "alarm" ? item.severity : "INFO", titleCase(item.kind)), " ", h("b", null, enumText(item.title)), item.detail ? h("span", { class: "muted" }, ` · ${enumText(item.detail)}`) : null,
            h("div", { class: "faint", style: { fontSize: "12px" } }, fmtUtc(item.at))))) : emptyState("Nothing recorded in the last 7 days."));
      } catch (error) {
        replace(timeline, failure(error, paintTimeline));
      }
    }

    async function edit(record, meta) {
      const toLocal = (v) => (v ? new Date(v).toISOString().slice(0, 16) : "");
      const done = await formDialog({
        title: record ? `Edit work order #${record.id}` : "New work order",
        fields: [
          { name: "machine_id", label: "Machine", type: "select", value: record ? record.machine_id : machineId || (machines[0] && machines[0].machine_id), options: machines.map((m) => [m.machine_id, `${m.machine_id} · ${m.name}`]) },
          { name: "maintenance_type", label: "Type", type: "select", value: record ? record.maintenance_type : "PREVENTIVE", options: meta.types },
          { name: "summary", label: "Summary", value: record ? record.summary : "" },
          { name: "notes", label: "Notes", type: "textarea", value: record ? record.notes : "" },
          { name: "status", label: "Status", type: "select", value: record ? record.status : "PLANNED", options: meta.statuses },
          { name: "scheduled_at", label: "Scheduled (UTC)", type: "datetime-local", value: record ? toLocal(record.scheduled_at) : "" },
        ],
        submit: (values) => {
          const payload = { ...values, scheduled_at: values.scheduled_at ? new Date(`${values.scheduled_at}:00Z`).toISOString() : null };
          return record ? ctx.api.patch(`/maintenance/${record.id}`, payload) : ctx.api.post("/maintenance", payload);
        },
      });
      if (done) { toast(record ? "Work order updated." : "Work order created."); load(); }
    }

    load();
    if (!canManage) container.prepend(notice("info", "You can view maintenance history. Creating or editing work orders requires maintenance.manage."));
    return () => {};
  },
};
