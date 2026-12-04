// Dependency-free SVG charts: time-series lines with min/max bands, threshold
// lines, explicit gaps for missing data, and an accessible table fallback.
import { h, s, fmtNumber, fmtTime, fmtDateTime } from "./ui.js";

export const SERIES_COLORS = ["#2dd4bf", "#60a5fa", "#f472b6", "#fbbf24", "#a78bfa", "#34d399", "#fb923c", "#e879f9"];
const THRESHOLD_COLORS = { warning: "#fbbf24", critical: "#f87171" };

function niceTicks(min, max, count = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) { min -= 1; max += 1; }
  const span = max - min;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((m) => m >= step0) || step0;
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(Number(v.toFixed(10)));
  return ticks;
}

/**
 * series: [{ name, color?, points: [{t: Date|string, v: number|null, min?, max?}] }]
 * thresholds: [{ value, level: "warning"|"critical", label }]
 * gapMs: a break larger than this between points is drawn as a gap.
 */
export function lineChart({ series, thresholds = [], height = 260, unit = "", gapMs = null, yLabel = "", showBand = true, from = null, to = null, title = "Chart" }) {
  const width = 900;
  const pad = { l: 56, r: 18, t: 14, b: 30 };
  const wrap = h("div", { class: "chart" });
  const all = series.flatMap((serie) => serie.points.filter((p) => p.v !== null && Number.isFinite(p.v)));
  if (!all.length) {
    wrap.append(h("div", { class: "state" }, h("strong", null, "No data in this range"), h("span", null, "Missing samples are never filled with zero.")));
    return wrap;
  }
  const times = series.flatMap((serie) => serie.points.map((p) => new Date(p.t).getTime()));
  const x0 = from ? new Date(from).getTime() : Math.min(...times);
  const x1 = to ? new Date(to).getTime() : Math.max(...times);
  let y0 = Math.min(...all.map((p) => (showBand && Number.isFinite(p.min) ? p.min : p.v)));
  let y1 = Math.max(...all.map((p) => (showBand && Number.isFinite(p.max) ? p.max : p.v)));
  for (const threshold of thresholds) {
    if (threshold.value === null || threshold.value === undefined) continue;
    // Include thresholds only when reasonably close so the data keeps its resolution.
    const span = Math.max(1e-9, y1 - y0);
    if (threshold.value >= y0 - span * 0.6 && threshold.value <= y1 + span * 0.6) {
      y0 = Math.min(y0, threshold.value);
      y1 = Math.max(y1, threshold.value);
    }
  }
  const margin = (y1 - y0) * 0.08 || Math.abs(y1) * 0.05 || 1;
  y0 -= margin; y1 += margin;
  const sx = (t) => pad.l + ((t - x0) / Math.max(1, x1 - x0)) * (width - pad.l - pad.r);
  const sy = (v) => pad.t + (1 - (v - y0) / (y1 - y0)) * (height - pad.t - pad.b);

  const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": `${title}. ${series.length} series. Data table available below.` });
  const grid = s("g", { class: "axis" });
  for (const tick of niceTicks(y0, y1, 5)) {
    grid.append(s("line", { class: "grid-line", x1: pad.l, x2: width - pad.r, y1: sy(tick), y2: sy(tick) }));
    grid.append(s("text", { x: pad.l - 8, y: sy(tick) + 4, "text-anchor": "end" }, fmtNumber(tick, 2)));
  }
  const spanMs = x1 - x0;
  const xTicks = 6;
  for (let i = 0; i <= xTicks; i += 1) {
    const t = x0 + (spanMs * i) / xTicks;
    grid.append(s("text", { x: sx(t), y: height - 8, "text-anchor": i === 0 ? "start" : i === xTicks ? "end" : "middle" },
      spanMs > 2 * 86400e3 ? fmtDateTime(t).replace(/:\d\d$/, "") : fmtTime(t, { seconds: spanMs < 900e3 })));
  }
  if (yLabel || unit) grid.append(s("text", { x: 4, y: pad.t + 4 }, yLabel || unit));
  svg.append(grid);

  for (const threshold of thresholds) {
    if (threshold.value === null || threshold.value === undefined || threshold.value < y0 || threshold.value > y1) continue;
    const color = THRESHOLD_COLORS[threshold.level] || "#94a3b8";
    svg.append(s("line", { class: "threshold", x1: pad.l, x2: width - pad.r, y1: sy(threshold.value), y2: sy(threshold.value), stroke: color }));
    svg.append(s("text", { class: "threshold-label", x: width - pad.r - 4, y: sy(threshold.value) - 4, "text-anchor": "end", fill: color }, `${threshold.label} ${fmtNumber(threshold.value, 2)}`));
  }

  series.forEach((serie, index) => {
    const color = serie.color || SERIES_COLORS[index % SERIES_COLORS.length];
    const points = serie.points.map((p) => ({ ...p, time: new Date(p.t).getTime() })).sort((a, b) => a.time - b.time);
    const segments = [];
    let current = [];
    let prev = null;
    for (const point of points) {
      const broken = point.v === null || !Number.isFinite(point.v) || (gapMs && prev && point.time - prev.time > gapMs);
      if (broken && current.length) {
        segments.push(current);
        if (gapMs && prev && point.v !== null && point.time - prev.time > gapMs) {
          svg.append(s("rect", { class: "gap-marker", x: sx(prev.time), y: pad.t, width: Math.max(1, sx(point.time) - sx(prev.time)), height: height - pad.t - pad.b }));
        }
        current = [];
      }
      if (point.v !== null && Number.isFinite(point.v)) current.push(point);
      prev = point.v !== null ? point : prev;
    }
    if (current.length) segments.push(current);
    for (const segment of segments) {
      if (showBand && segment.some((p) => Number.isFinite(p.min) && Number.isFinite(p.max) && p.min !== p.max)) {
        const top = segment.map((p) => `${sx(p.time)},${sy(Number.isFinite(p.max) ? p.max : p.v)}`);
        const bottom = segment.slice().reverse().map((p) => `${sx(p.time)},${sy(Number.isFinite(p.min) ? p.min : p.v)}`);
        svg.append(s("polygon", { class: "band", points: [...top, ...bottom].join(" "), fill: color }));
      }
      if (segment.length === 1) {
        svg.append(s("circle", { cx: sx(segment[0].time), cy: sy(segment[0].v), r: 2.5, fill: color }));
      } else {
        svg.append(s("path", { class: "series-line", stroke: color, d: segment.map((p, i) => `${i ? "L" : "M"}${sx(p.time).toFixed(1)},${sy(p.v).toFixed(1)}`).join("") }));
      }
    }
  });

  // Hover tooltip
  const hoverLine = s("line", { class: "hover-line", y1: pad.t, y2: height - pad.b, visibility: "hidden" });
  svg.append(hoverLine);
  const tooltip = h("div", { class: "chart-tooltip", hidden: true });
  const overlay = s("rect", { x: pad.l, y: pad.t, width: width - pad.l - pad.r, height: height - pad.t - pad.b, fill: "transparent" });
  overlay.addEventListener("mousemove", (event) => {
    const box = svg.getBoundingClientRect();
    const vx = ((event.clientX - box.left) / box.width) * width;
    const t = x0 + ((vx - pad.l) / (width - pad.l - pad.r)) * (x1 - x0);
    const lines = [];
    let nearestTime = null;
    series.forEach((serie, index) => {
      let best = null;
      for (const p of serie.points) {
        const pt = new Date(p.t).getTime();
        if (!best || Math.abs(pt - t) < Math.abs(best.time - t)) best = { ...p, time: pt };
      }
      if (best) {
        nearestTime = best.time;
        lines.push(h("div", null, h("span", { style: { color: serie.color || SERIES_COLORS[index % SERIES_COLORS.length] } }, "■ "), `${serie.name}: `,
          h("b", null, best.v === null ? "no data" : `${fmtNumber(best.v, 2)} ${unit}`),
          Number.isFinite(best.min) && Number.isFinite(best.max) && best.min !== best.max ? h("span", { class: "faint" }, ` (${fmtNumber(best.min, 2)}–${fmtNumber(best.max, 2)})`) : null));
      }
    });
    if (nearestTime === null) return;
    hoverLine.setAttribute("x1", sx(nearestTime));
    hoverLine.setAttribute("x2", sx(nearestTime));
    hoverLine.setAttribute("visibility", "visible");
    tooltip.replaceChildren(h("div", { class: "faint" }, fmtDateTime(nearestTime)), ...lines);
    tooltip.hidden = false;
    const left = Math.min(event.clientX - box.left + 12, box.width - 220);
    tooltip.style.left = `${Math.max(0, left)}px`;
    tooltip.style.top = `${event.clientY - box.top + 12}px`;
  });
  overlay.addEventListener("mouseleave", () => { tooltip.hidden = true; hoverLine.setAttribute("visibility", "hidden"); });
  svg.append(overlay);
  wrap.append(svg, tooltip);

  if (series.length > 1 || thresholds.length) {
    wrap.append(h("div", { class: "legend" },
      series.map((serie, index) => h("span", null, h("i", { style: { background: serie.color || SERIES_COLORS[index % SERIES_COLORS.length] } }), serie.name)),
      thresholds.filter((t) => t.value !== null && t.value !== undefined).map((t) => h("span", null, h("i", { style: { background: THRESHOLD_COLORS[t.level] } }), `${t.label} (dashed)`))));
  }
  wrap.append(dataTable(series, unit));
  return wrap;
}

function dataTable(series, unit) {
  const rows = series.flatMap((serie) => serie.points.map((p) => ({ name: serie.name, ...p }))).slice(-300);
  return h("details", { class: "data-table" },
    h("summary", null, "Show data table"),
    h("div", { class: "table-wrap", style: { maxHeight: "260px", overflowY: "auto", marginTop: "8px" } },
      h("table", null,
        h("thead", null, h("tr", null, h("th", null, "Time"), h("th", null, "Series"), h("th", { class: "num" }, `Value ${unit ? `(${unit})` : ""}`), h("th", { class: "num" }, "Min"), h("th", { class: "num" }, "Max"))),
        h("tbody", null, rows.map((row) => h("tr", null,
          h("td", null, fmtDateTime(row.t)), h("td", null, row.name),
          h("td", { class: "num" }, row.v === null ? "no data" : fmtNumber(row.v, 3)),
          h("td", { class: "num" }, fmtNumber(row.min, 3)), h("td", { class: "num" }, fmtNumber(row.max, 3))))))));
}

/** Vertical bar chart. bars: [{ label, value, color?, note? }] — null values are labelled "no data". */
// `width` is the SVG coordinate width; keep it close to the rendered width so
// 11px axis text is not scaled down (bar charts sit in half-width cards).
export function barChart({ bars, height = 220, width = 560, unit = "", title = "Bar chart", stacked = null }) {
  const pad = { l: 52, r: 12, t: 12, b: 42 };
  const wrap = h("div", { class: "chart" });
  const values = bars.flatMap((bar) => (stacked ? stacked.map((key) => bar[key] || 0).reduce((a, b) => a + b, 0) : bar.value)).filter((v) => v !== null && Number.isFinite(v));
  if (!values.length) {
    wrap.append(h("div", { class: "state" }, h("strong", null, "No data in this range")));
    return wrap;
  }
  const max = Math.max(...values, 0) * 1.1 || 1;
  const sy = (v) => pad.t + (1 - v / max) * (height - pad.t - pad.b);
  const bw = (width - pad.l - pad.r) / bars.length;
  const labelStep = Math.max(1, Math.ceil(bars.length / Math.max(1, Math.floor((width - pad.l - pad.r) / 64))));
  const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": `${title}. ${bars.map((b) => `${b.label}: ${b.value === null ? "no data" : fmtNumber(b.value, 2)}`).join(", ")}` });
  const axis = s("g", { class: "axis" });
  for (const tick of niceTicks(0, max, 4)) {
    axis.append(s("line", { class: "grid-line", x1: pad.l, x2: width - pad.r, y1: sy(tick), y2: sy(tick) }));
    axis.append(s("text", { x: pad.l - 6, y: sy(tick) + 4, "text-anchor": "end" }, fmtNumber(tick, 1)));
  }
  svg.append(axis);
  bars.forEach((bar, index) => {
    const x = pad.l + index * bw + bw * 0.15;
    const w = bw * 0.7;
    if (stacked) {
      let base = 0;
      stacked.forEach((key, k) => {
        const v = bar[key] || 0;
        svg.append(s("rect", { x, y: sy(base + v), width: w, height: Math.max(0, sy(base) - sy(base + v)), rx: 2, fill: bar.colors ? bar.colors[k] : SERIES_COLORS[k] }, s("title", null, `${bar.label} ${key}: ${fmtNumber(v, 2)} ${unit}`)));
        base += v;
      });
    } else if (bar.value === null || !Number.isFinite(bar.value)) {
      svg.append(s("text", { x: x + w / 2, y: sy(0) - 6, "text-anchor": "middle", fill: "#6f819d", "font-size": 11 }, "no data"));
    } else {
      svg.append(s("rect", { x, y: sy(bar.value), width: w, height: Math.max(0, sy(0) - sy(bar.value)), rx: 3, fill: bar.color || SERIES_COLORS[0] }, s("title", null, `${bar.label}: ${fmtNumber(bar.value, 2)} ${unit}`)));
    }
    // Thin x labels so they never overlap; every value stays in the bar tooltip and aria-label.
    if (index % labelStep === 0) axis.append(s("text", { x: x + w / 2, y: height - pad.b + 16, "text-anchor": "middle" }, bar.label));
    if (bar.note) axis.append(s("text", { x: x + w / 2, y: height - pad.b + 30, "text-anchor": "middle" }, bar.note));
  });
  wrap.append(svg);
  return wrap;
}

/** Tiny inline sparkline for cards. */
export function sparkline(values, { color = "#2dd4bf", width = 120, height = 28 } = {}) {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length < 2) return s("svg", { width, height, "aria-hidden": "true" });
  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const sx = (i) => (i / (values.length - 1)) * width;
  const sy = (v) => height - 2 - ((v - min) / (max - min || 1)) * (height - 4);
  const d = values.map((v, i) => (Number.isFinite(v) ? `${i && Number.isFinite(values[i - 1]) ? "L" : "M"}${sx(i).toFixed(1)},${sy(v).toFixed(1)}` : "")).join("");
  return s("svg", { width, height, viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true" }, s("path", { d, fill: "none", stroke: color, "stroke-width": 1.6 }));
}
