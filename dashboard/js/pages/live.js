import { h, replace, badge, fmtNumber, fmtTime, fmtUtc, select, notice, loading, failure } from "../ui.js";
import { sensorLabel } from "./common.js";

const MAX_ROWS = 300;

export default {
  id: "live",
  title: "Live telemetry",
  group: "Monitor",
  icon: "≋",
  permission: "monitor.read",
  render(container, { query }, ctx) {
    let rows = [];
    let paused = false;
    let buffered = 0;
    let machineFilter = query.machine_id || "";
    let qualityFilter = "";
    const status = h("div");
    const body = h("div", { class: "stack" }, loading("Loading recent telemetry…"));
    const pauseButton = h("button", { class: "btn", "aria-pressed": "false", onclick: () => {
      paused = !paused;
      pauseButton.setAttribute("aria-pressed", String(paused));
      pauseButton.textContent = paused ? "▶ Resume" : "❚❚ Pause";
      if (!paused) { buffered = 0; paint(); }
      paintStatus();
    } }, "❚❚ Pause");
    const machineSelect = h("span");
    const controls = h("section", { class: "card" },
      h("div", { class: "filters" },
        h("label", { class: "field" }, "Machine", machineSelect),
        h("label", { class: "field" }, "Quality", select([["", "All"], ["GOOD", "Good"], ["BAD", "Bad"], ["UNCERTAIN", "Uncertain"]], "", (value) => { qualityFilter = value; paint(); })),
        h("span", { class: "spacer", style: { flex: 1 } }),
        pauseButton),
      h("p", { class: "faint", style: { fontSize: "12px", margin: "10px 0 0" } },
        "Readings arrive from the simulator through EdgeX (raw → normalized) and Node-RED validation. Event time is the simulator timestamp; received is when FactoryOS stored it."));
    container.append(controls, status, h("section", { class: "card" }, body));

    const paintStatus = () => {
      const live = ctx.stream && ctx.stream.status === "live";
      replace(status,
        paused ? notice("warn", `Paused. ${buffered} new reading${buffered === 1 ? "" : "s"} waiting — the table is not updating.`, "❚❚")
          : live ? null : notice("stale", "Realtime connection is not live. The table shows the last readings received and will refill on reconnect."));
    };

    const paint = () => {
      if (paused) return;
      const filtered = rows.filter((row) => (!machineFilter || row.machine_id === machineFilter) && (!qualityFilter || row.quality === qualityFilter));
      if (!filtered.length) {
        replace(body, h("div", { class: "state" }, h("strong", null, "No readings match"), "Readings from the last 15 minutes appear here as they arrive."));
        return;
      }
      replace(body, h("div", { class: "table-wrap", style: { maxHeight: "calc(100vh - 330px)", overflowY: "auto" } }, h("table", null,
        h("thead", null, h("tr", null, ["Event time", "Machine", "Sensor", "Value", "Quality", "Received", "Event id"].map((label, i) => h("th", { class: i === 3 ? "num" : null }, label)))),
        h("tbody", null, filtered.slice(0, 200).map((row) => h("tr", { class: row.quality !== "GOOD" ? "row-warning" : null },
          h("td", { title: fmtUtc(row.time) }, fmtTime(row.time)),
          h("td", null, h("b", null, row.machine_id)),
          h("td", null, sensorLabel(row.sensor_name)),
          h("td", { class: "num value" }, `${fmtNumber(row.value, 3)} ${row.unit}`),
          h("td", null, badge(row.quality)),
          h("td", { class: "faint" }, row.received_at ? fmtTime(row.received_at) : "live"),
          h("td", { class: "mono faint" }, String(row.source_event_id || "").slice(-18))))))));
    };

    const load = async () => {
      try {
        const [latest, machines] = await Promise.all([
          ctx.api.get("/telemetry/latest", { limit: 500 }),
          ctx.api.get("/machines"),
        ]);
        rows = latest.rows.map((row) => ({ ...row, value: Number(row.value) }));
        replace(machineSelect, select([["", "All machines"], ...machines.machines.map((m) => [m.machine_id, `${m.machine_id} · ${m.name}`])], machineFilter, (value) => { machineFilter = value; paint(); }, { "aria-label": "Machine filter" }));
        paint();
        paintStatus();
      } catch (error) {
        replace(body, failure(error, load));
      }
    };
    load();

    ctx.on("telemetry", (event) => {
      const fresh = Object.entries(event.measurements || {}).map(([sensor, m]) => ({
        time: event.timestamp, machine_id: event.machine_id, sensor_name: sensor, value: m.value, unit: m.unit, quality: m.quality, source_event_id: event.event_id, received_at: null,
      }));
      rows = [...fresh, ...rows].slice(0, MAX_ROWS);
      if (paused) { buffered += fresh.length; paintStatus(); return; }
      paint();
    });
    ctx.on("status", paintStatus);
    ctx.on("resync", load);
    return () => {};
  },
};
