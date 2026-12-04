import { h, replace, badge, fmtNumber, fmtUtc, select, notice, loading, failure, segmented, isoLocalInput, table } from "../ui.js";
import { lineChart, SERIES_COLORS } from "../charts.js";
import { sensorLabel } from "./common.js";

const RANGES = [["1h", "1 h", 1], ["6h", "6 h", 6], ["24h", "24 h", 24], ["7d", "7 d", 168], ["30d", "30 d", 720]];
const INTERVALS = [["auto", "Auto"], ["raw", "Raw"], ["1m", "1 min"], ["5m", "5 min"], ["15m", "15 min"], ["1h", "1 hour"], ["1d", "1 day"]];

export default {
  id: "analytics",
  title: "Analytics",
  group: "Analyze",
  icon: "∿",
  permission: "analytics.read",
  render(container, { query }, ctx) {
    const state = {
      machines: [],
      selections: [{ machine_id: query.machine_id || "", sensor: query.sensor || "" }],
      range: "6h",
      from: null,
      to: null,
      interval: "auto",
      includeBad: false,
    };
    const controls = h("section", { class: "card" });
    const result = h("div", { class: "stack" }, loading("Loading machines…"));
    container.append(controls, result);

    const spanHours = () => (RANGES.find((r) => r[0] === state.range) || [0, 0, 6])[2];
    const rangeParams = () => {
      if (state.range === "custom" && state.from && state.to) return { from: new Date(state.from).toISOString(), to: new Date(state.to).toISOString() };
      const to = new Date();
      return { from: new Date(to.getTime() - spanHours() * 3600e3).toISOString(), to: to.toISOString() };
    };

    const paintControls = () => {
      const rows = state.selections.map((sel, index) => {
        const machine = state.machines.find((m) => m.machine_id === sel.machine_id);
        const sensors = machine ? machine.sensors.map((s) => [s.name, `${sensorLabel(s.name)} (${s.unit})`]) : [];
        return h("div", { class: "row" },
          h("span", { class: "legend" }, h("span", null, h("i", { style: { background: SERIES_COLORS[index] } }))),
          select([["", "Machine…"], ...state.machines.map((m) => [m.machine_id, `${m.machine_id} · ${m.name}`])], sel.machine_id, (value) => {
            sel.machine_id = value;
            const next = state.machines.find((m) => m.machine_id === value);
            if (next && !next.sensors.some((s) => s.name === sel.sensor)) sel.sensor = next.sensors[0] ? next.sensors[0].name : "";
            paintControls();
          }, { "aria-label": `Series ${index + 1} machine` }),
          select([["", "Sensor…"], ...sensors, ["operating_hours", "Operating hours (h)"]], sel.sensor, (value) => { sel.sensor = value; }, { "aria-label": `Series ${index + 1} sensor` }),
          state.selections.length > 1 ? h("button", { class: "btn small ghost", "aria-label": "Remove series", onclick: () => { state.selections.splice(index, 1); paintControls(); } }, "✕") : null);
      });
      const custom = state.range === "custom";
      replace(controls,
        h("div", { class: "card-header" }, h("h2", null, "Historical trends"), h("span", { class: "spacer" }), h("span", { class: "faint" }, "All times stored in UTC, shown in your local time zone")),
        h("div", { class: "stack" }, rows,
          state.selections.length < 4 ? h("button", { class: "btn small ghost", style: { alignSelf: "flex-start" }, onclick: () => { state.selections.push({ machine_id: "", sensor: "" }); paintControls(); } }, "+ Compare another series") : null),
        h("div", { class: "filters", style: { marginTop: "12px" } },
          h("label", { class: "field" }, "Range", segmented([...RANGES.map((r) => [r[0], r[1]]), ["custom", "Custom"]], state.range, (value) => { state.range = value; paintControls(); }, "Time range")),
          custom ? h("label", { class: "field" }, "From", h("input", { type: "datetime-local", value: state.from || isoLocalInput(Date.now() - 6 * 3600e3), onchange: (e) => { state.from = e.target.value; } })) : null,
          custom ? h("label", { class: "field" }, "To", h("input", { type: "datetime-local", value: state.to || isoLocalInput(Date.now()), onchange: (e) => { state.to = e.target.value; } })) : null,
          h("label", { class: "field" }, "Interval", select(INTERVALS, state.interval, (value) => { state.interval = value; }, { "aria-label": "Aggregation interval" })),
          h("label", { class: "checkbox" }, h("input", { type: "checkbox", checked: state.includeBad, onchange: (e) => { state.includeBad = e.target.checked; } }), "Include BAD/UNCERTAIN samples"),
          h("button", { class: "btn primary", onclick: run }, "Apply")));
    };

    async function run() {
      const valid = state.selections.filter((sel) => sel.machine_id && sel.sensor);
      if (!valid.length) {
        replace(result, h("div", { class: "state" }, h("strong", null, "Choose a machine and sensor"), "Then press Apply to load the trend."));
        return;
      }
      replace(result, loading("Loading history…"));
      const span = rangeParams();
      try {
        const responses = await Promise.all(valid.map((sel) => ctx.api.get("/telemetry/history", {
          machine_id: sel.machine_id, sensor: sel.sensor, ...span, interval: state.interval,
          quality: state.includeBad ? "GOOD,BAD,UNCERTAIN" : "GOOD",
        })));
        paint(responses, span);
      } catch (error) {
        replace(result, failure(error, run));
      }
    }

    function paint(responses, span) {
      const units = new Set(responses.map((r) => r.unit));
      const first = responses[0];
      const intervalMs = { raw: 2000, "1m": 60e3, "5m": 300e3, "15m": 900e3, "1h": 3600e3, "1d": 86400e3 }[first.interval] || 60e3;
      const thresholds = responses.length === 1 && first.limits ? [
        { value: first.limits.warning_high, level: "warning", label: "Warn high" }, { value: first.limits.critical_high, level: "critical", label: "Crit high" },
        { value: first.limits.warning_low, level: "warning", label: "Warn low" }, { value: first.limits.critical_low, level: "critical", label: "Crit low" },
      ] : [];
      const chart = lineChart({
        series: responses.map((r) => ({ name: `${r.machine_id} ${sensorLabel(r.sensor)}`, points: r.points.map((p) => ({ t: p.t, v: p.avg, min: p.min, max: p.max })) })),
        thresholds, unit: units.size === 1 ? first.unit : "", gapMs: intervalMs * 2.5, height: 320, from: first.from, to: first.to, title: "Historical trend",
      });
      const csv = responses.length === 1 ? h("a", { class: "btn small", href: ctx.api.url("/telemetry/export.csv", { machine_id: first.machine_id, sensor: first.sensor, from: first.from, to: first.to }), download: "" }, "⇩ Export CSV (raw, ≤7 days)") : null;
      replace(result,
        units.size > 1 ? notice("warn", `These series use different units (${[...units].join(", ")}). They share one axis; compare shapes, not magnitudes.`) : null,
        h("section", { class: "card" },
          h("div", { class: "card-header" }, h("h2", null, `${fmtUtc(first.from)} → ${fmtUtc(first.to)}`), h("span", { class: "spacer" }),
            badge("INFO", `Interval: ${first.interval}`), badge("INFO", `Quality: ${first.qualities.join(", ")}`), csv),
          chart,
          h("p", { class: "faint", style: { fontSize: "12px" } }, "Lines show the bucket average; shaded bands show min–max. Gaps mean no samples — they are not filled with zeros.")),
        h("section", { class: "card" }, h("h2", null, "Summary by quality"),
          table([
            { label: "Series", render: (r) => r.series },
            { label: "Quality", render: (r) => badge(r.quality) },
            { label: "Samples", num: true, render: (r) => fmtNumber(r.count, 0) },
            { label: "Min", num: true, render: (r) => fmtNumber(r.min, 3) },
            { label: "Average", num: true, render: (r) => fmtNumber(r.avg, 3) },
            { label: "Max", num: true, render: (r) => fmtNumber(r.max, 3) },
          ], responses.flatMap((r) => r.summary_by_quality.map((q) => ({ ...q, series: `${r.machine_id} ${sensorLabel(r.sensor)} (${r.unit})` }))), { empty: "No samples in this range." })));
    }

    ctx.api.get("/machines").then((data) => {
      state.machines = data.machines;
      if (!state.selections[0].machine_id && data.machines[0]) {
        state.selections[0].machine_id = data.machines[0].machine_id;
        state.selections[0].sensor = (data.machines[0].sensors.find((s) => s.name === "temperature") || data.machines[0].sensors[0] || {}).name || "";
      }
      paintControls();
      run();
    }).catch((error) => replace(result, failure(error)));
    return () => {};
  },
};
