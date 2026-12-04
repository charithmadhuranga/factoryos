// Shared page plumbing: load → render with loading/error/denied states and
// debounced refresh on realtime events.
import { h, replace, loading, failure, debounce, notice } from "../ui.js";

/**
 * Creates a view that fetches with `load()` and paints with `paint(data)`.
 * Returns { refresh, refreshSoon, el, data }.
 */
export function view(container, { load, paint, loadingText = "Loading…", keepOnError = true }) {
  const el = h("div", { class: "stack" });
  const banner = h("div");
  container.append(banner, el);
  const v = {
    el,
    data: null,
    error: null,
    loadedAt: null,
    controller: null,
    async refresh() {
      if (v.controller) v.controller.abort();
      const controller = new AbortController();
      v.controller = controller;
      if (!v.data) replace(el, loading(loadingText));
      try {
        const data = await load(controller.signal);
        if (controller.signal.aborted) return;
        v.data = data;
        v.error = null;
        v.loadedAt = Date.now();
        replace(banner);
        replace(el);
        paint(data, el);
      } catch (error) {
        if (error.name === "AbortError") return;
        v.error = error;
        if (v.data && keepOnError && !error.denied) {
          // Keep the last good data visible but say clearly that it is not current.
          replace(banner, notice("stale", `Showing data from ${new Date(v.loadedAt).toLocaleTimeString()} — refresh failed: ${error.message}`));
        } else {
          replace(el, failure(error, () => v.refresh()));
        }
      }
    },
  };
  v.refreshSoon = debounce(() => v.refresh(), 600);
  return v;
}

export function kpi({ label, value, unit, sub, asof, unavailable, tone }) {
  return h("section", { class: `card kpi${unavailable ? " unavailable" : ""}`, "aria-label": label },
    h("div", { class: "label" }, label),
    h("div", { class: "value", style: tone ? { color: `var(--${tone})` } : null }, value, unit ? h("small", null, unit) : null),
    sub ? h("div", { class: "sub" }, sub) : null,
    asof ? h("div", { class: "asof" }, asof) : null);
}

export function areaOrder(machines) {
  const areas = new Map();
  for (const machine of machines) {
    if (!areas.has(machine.area)) areas.set(machine.area, []);
    areas.get(machine.area).push(machine);
  }
  return [...areas.entries()];
}

export const SENSOR_LABELS = {
  rpm: "Speed", temperature: "Temperature", vibration: "Vibration", pressure: "Pressure", flow_rate: "Flow rate",
  current: "Current", spindle_speed: "Spindle speed", tool_wear: "Tool wear", voltage: "Voltage", kw: "Active power",
  kwh: "Energy", power_factor: "Power factor", humidity: "Humidity", co2: "CO₂", fan_speed: "Fan speed",
  parts_produced: "Parts produced", parts_scrapped: "Parts scrapped", airflow: "Airflow", load: "Load", speed: "Speed",
};
export function sensorLabel(name) {
  return SENSOR_LABELS[name] || String(name).replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}
