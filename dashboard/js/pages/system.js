import { h, replace, badge, fmtInt, fmtTime, fmtUtc, titleCase, notice, table } from "../ui.js";
import { view, kpi } from "./common.js";

const CATEGORY_ORDER = ["data", "messaging", "edgex", "application", "simulation"];

export default {
  id: "system",
  title: "System health",
  group: "Configure",
  icon: "♥",
  permission: "system.read",
  render(container, params, ctx) {
    const v = view(container, {
      load: (signal) => ctx.api.get("/system/health", null, { signal }),
      paint,
    });
    v.refresh();
    ctx.on("health", v.refreshSoon);
    const timer = setInterval(() => v.refresh(), 15000);
    return () => clearInterval(timer);
  },
};

function paint(data, el) {
  const comps = data.components;
  const count = (status) => comps.filter((c) => !c.stale && c.status === status).length;
  const stale = comps.filter((c) => c.stale).length;
  el.append(notice("info", `Checked by: ${data.checked_by}.`));
  el.append(h("div", { class: "grid kpis" },
    kpi({ label: "Healthy", value: String(count("HEALTHY")), unit: `/ ${comps.length}`, tone: "ok" }),
    kpi({ label: "Degraded / unhealthy", value: `${count("DEGRADED")} / ${count("UNHEALTHY")}`, tone: count("UNHEALTHY") ? "crit" : count("DEGRADED") ? "warn" : null, sub: stale ? badge("STALE", `${stale} checks stale`) : null }),
    kpi({ label: "Telemetry events (5 min)", value: fmtInt(data.ingest.events_5m), sub: `${fmtInt(data.ingest.duplicates)} duplicates ignored since start` }),
    kpi({ label: "Rejected (1 h)", value: fmtInt(data.ingest.rejections_1h), tone: data.ingest.rejections_1h ? "warn" : null, sub: `${fmtInt(data.ingest.queued)} deferred · ${data.realtime_clients} live clients` })));
  const groups = h("div", { class: "grid halves" });
  for (const category of CATEGORY_ORDER) {
    const items = comps.filter((c) => c.category === category);
    if (!items.length) continue;
    groups.append(h("section", { class: "card" }, h("h2", null, titleCase(category)),
      table([
        { label: "Component", render: (c) => h("span", { class: "mono" }, c.component) },
        { label: "Status", render: (c) => (c.stale ? badge("STALE", `Last: ${titleCase(c.status)}`) : badge(c.status)) },
        { label: "Detail", key: "reason" },
        { label: "Checked", render: (c) => h("span", { title: fmtUtc(c.last_check_at) }, fmtTime(c.last_check_at)) },
      ], items)));
  }
  el.append(groups);
  el.append(h("section", { class: "card" }, h("h2", null, "Recent rejected telemetry"),
    table([
      { label: "Received", render: (r) => fmtTime(r.received_at, { date: true }) },
      { label: "Reason", render: (r) => badge("WARNING", r.reason) },
      { label: "Topic", render: (r) => h("span", { class: "mono" }, r.topic) },
      { label: "Event id", render: (r) => h("span", { class: "mono faint" }, r.source_event_id || "—") },
    ], data.recent_rejections, { empty: "No telemetry has been rejected." })));
}
