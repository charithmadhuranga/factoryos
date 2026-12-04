import { h, badge, fmtInt, fmtNumber, fmtDuration, fmtUtc, fmtTime, segmented, notice, table } from "../ui.js";
import { barChart } from "../charts.js";
import { view, kpi } from "./common.js";

const RANGES = [["8", "8 h"], ["24", "24 h"], ["168", "7 d"]];

export default {
  id: "production",
  title: "Production",
  group: "Analyze",
  icon: "▤",
  permission: "monitor.read",
  render(container, params, ctx) {
    let hours = 24;
    container.append(h("div", { class: "row" }, h("span", { class: "muted" }, "Range"),
      segmented(RANGES, String(hours), (value) => { hours = Number(value); v.refresh(); }, "Production range")));
    const v = view(container, {
      load: (signal) => {
        const to = new Date();
        return ctx.api.get("/production", { from: new Date(to.getTime() - hours * 3600e3).toISOString(), to: to.toISOString() }, { signal });
      },
      paint,
    });
    v.refresh();
    const timer = setInterval(() => v.refresh(), 60000);
    return () => clearInterval(timer);
  },
};

function paint(data, el) {
  el.append(notice("info", `${data.source} Reporting interval: ${data.reporting_interval}. Times are UTC hours.`));
  const t = data.totals;
  if (!t) {
    el.append(h("div", { class: "state" }, h("strong", null, "No production records in this range"),
      "Records are written hourly from the CNC part counters. Start the stack and wait about a minute for the first partial hour."));
    return;
  }
  el.append(h("div", { class: "grid kpis" },
    kpi({ label: "Parts produced", value: fmtInt(t.units), sub: [h("span", null, `${fmtInt(t.good)} good`), h("span", null, `${fmtInt(t.scrap)} scrap`)] }),
    kpi({ label: "Yield", value: t.yield_pct === null ? "—" : fmtNumber(t.yield_pct, 1), unit: "%", tone: t.yield_pct !== null && t.yield_pct < 95 ? "warn" : null, sub: "Good parts ÷ parts produced" }),
    kpi({ label: "Utilization", value: t.utilization_pct === null ? "—" : fmtNumber(t.utilization_pct, 1), unit: "%", sub: `${fmtDuration(t.running_sec)} running · ${fmtDuration(t.downtime_sec)} down` }),
    kpi({ label: "Hourly periods", value: fmtInt(t.periods), sub: t.partial_periods ? badge("IN_PROGRESS", `${t.partial_periods} partial (current hour)`) : badge("COMPLETED", "All complete") })));

  el.append(h("div", { class: "grid halves" },
    h("section", { class: "card" }, h("h2", null, "Good vs scrap by machine"),
      barChart({ bars: data.by_machine.map((m) => ({ label: m.machine_id, good: m.good, scrap: m.scrap, note: `${fmtNumber(m.yield_pct, 1)}% yield`, colors: ["#34d399", "#f87171"] })), stacked: ["good", "scrap"], title: "Good and scrap parts by machine" }),
      h("div", { class: "legend" }, h("span", null, h("i", { style: { background: "#34d399" } }), "Good"), h("span", null, h("i", { style: { background: "#f87171" } }), "Scrap"))),
    h("section", { class: "card" }, h("h2", null, "By shift (UTC)"),
      table([
        { label: "Shift", render: (r) => `Shift ${r.shift}` },
        { label: "Produced", num: true, render: (r) => fmtInt(r.units) },
        { label: "Scrap", num: true, render: (r) => fmtInt(r.scrap) },
        { label: "Yield", num: true, render: (r) => (r.yield_pct === null ? "—" : `${fmtNumber(r.yield_pct, 1)}%`) },
        { label: "Utilization", num: true, render: (r) => (r.utilization_pct === null ? "—" : `${fmtNumber(r.utilization_pct, 1)}%`) },
      ], data.by_shift))));

  el.append(h("section", { class: "card" }, h("h2", null, "Hourly records"),
    table([
      { label: "Hour (UTC)", render: (r) => `${fmtUtc(r.period_start).slice(0, 16)}` },
      { label: "Machine", render: (r) => `${r.machine_id} · ${r.name}` },
      { label: "Shift", key: "shift" },
      { label: "Produced", num: true, render: (r) => fmtInt(r.units_produced) },
      { label: "Good", num: true, render: (r) => fmtInt(r.good_units) },
      { label: "Scrap", num: true, render: (r) => fmtInt(r.scrap_units) },
      { label: "Running", num: true, render: (r) => fmtDuration(r.running_sec) },
      { label: "Status", render: (r) => (r.partial ? badge("IN_PROGRESS", "Partial") : badge("COMPLETED", "Complete")) },
      { label: "Updated", render: (r) => fmtTime(r.recorded_at) },
    ], data.records.slice().reverse().slice(0, 100))));
}
