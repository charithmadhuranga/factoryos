import { h, replace, badge, fmtNumber, fmtAge, fmtUtc, segmented, notice, table } from "../ui.js";
import { lineChart, barChart } from "../charts.js";
import { view, kpi, sensorLabel } from "./common.js";

const RANGES = [["6", "6 h"], ["24", "24 h"], ["168", "7 d"], ["720", "30 d"]];

export default {
  id: "energy",
  title: "Energy",
  group: "Analyze",
  icon: "ϟ",
  permission: "monitor.read",
  render(container, params, ctx) {
    let hours = 6;
    const controls = h("div", { class: "row" }, h("span", { class: "muted" }, "Range"),
      segmented(RANGES, String(hours), (value) => { hours = Number(value); v.refresh(); }, "Energy range"));
    container.append(controls);
    const v = view(container, {
      load: (signal) => {
        const to = new Date();
        return ctx.api.get("/energy", { from: new Date(to.getTime() - hours * 3600e3).toISOString(), to: to.toISOString() }, { signal });
      },
      paint,
    });
    v.refresh();
    const timer = setInterval(() => v.refresh(), 30000);
    ctx.on("resync", v.refreshSoon);
    return () => clearInterval(timer);
  },
};

function paint(data, el) {
  const meter = data.meters[0];
  const reading = (name) => (meter ? meter.readings.find((r) => r.sensor === name) : null);
  const kw = reading("kw");
  const pf = reading("power_factor");
  const volts = reading("voltage");
  const stale = meter && meter.readings.some((r) => r.freshness.status !== "CURRENT");
  const gaps = data.series.reduce((sum, row) => sum + row.gaps, 0);
  if (!meter) {
    el.append(h("div", { class: "state" }, h("strong", null, "No power meter configured"), "Energy needs a machine with a kWh sensor."));
    return;
  }
  if (stale) el.append(notice("stale", "The power meter is not reporting current data. Values are last known."));
  el.append(h("div", { class: "grid kpis" },
    kpi({ label: "Energy in range", value: data.total_kwh === null ? "No data" : fmtNumber(data.total_kwh, 2), unit: data.total_kwh === null ? null : "kWh", unavailable: data.total_kwh === null,
      sub: gaps ? badge("STALE", `${gaps} gap${gaps > 1 ? "s" : ""} excluded`) : badge("GOOD", "No gaps"), asof: `${fmtUtc(data.from)} → ${fmtUtc(data.to)}` }),
    kpi({ label: "Active power now", value: kw ? fmtNumber(kw.value, 1) : "—", unit: "kW", sub: kw ? [badge(kw.quality), h("span", null, fmtAge(kw.freshness.age_sec))] : null }),
    kpi({ label: "Power factor", value: pf ? fmtNumber(pf.value, 3) : "—", sub: pf ? badge(pf.quality) : null }),
    kpi({ label: "Supply voltage", value: volts ? fmtNumber(volts.value, 1) : "—", unit: "V", sub: volts ? badge(volts.quality) : null })));

  const series = data.series;
  el.append(h("section", { class: "card" },
    h("div", { class: "card-header" }, h("h2", null, `${meter.name} — active power`), h("span", { class: "spacer" }), badge("INFO", `Interval ${data.interval}`)),
    lineChart({ series: [{ name: "kW (avg)", points: series.map((r) => ({ t: r.t, v: r.kw_avg, min: r.kw_avg, max: r.kw_max })) }], unit: "kW", height: 260, from: data.from, to: data.to, title: "Active power" }),
    h("p", { class: "faint", style: { fontSize: "12px" } }, data.semantics.kw)));

  const lastBars = series.slice(-24);
  el.append(h("div", { class: "grid halves" },
    h("section", { class: "card" }, h("h2", null, "Energy per interval (kWh)"),
      barChart({ bars: lastBars.map((r) => ({ label: new Date(r.t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }), value: r.kwh })), unit: "kWh", title: "Energy per interval" }),
      h("p", { class: "faint", style: { fontSize: "12px" } }, data.semantics.kwh)),
    h("section", { class: "card" }, h("h2", null, "Machine current draw (context)"),
      notice("info", data.semantics.area_breakdown),
      table([
        { label: "Machine", render: (r) => `${r.machine_id} · ${r.name}` },
        { label: "Area", key: "area" },
        { label: "Current", num: true, render: (r) => `${fmtNumber(r.current_a, 1)} A` },
        { label: "Data", render: (r) => (r.freshness.status === "CURRENT" ? badge(r.last_quality) : badge("STALE", fmtAge(r.freshness.age_sec))) },
      ], data.machine_loads, { empty: "No machines report current." }))));
  el.append(h("p", { class: "faint", style: { fontSize: "12px" } }, `Meter readings: ${meter.readings.map((r) => `${sensorLabel(r.sensor)} ${fmtNumber(r.value, 2)} ${r.unit}`).join(" · ")}`));
}
