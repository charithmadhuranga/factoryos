import { h, replace, badge, stateBadge, fmtNumber, fmtTime, fmtAge, fmtUtc, titleCase, toast, confirmDialog, notice, table, every, emptyState } from "../ui.js";
import { lineChart } from "../charts.js";
import { view, areaOrder, sensorLabel } from "./common.js";

const COMMANDS = [
  { action: "START", label: "Start", permission: "simulator.control", text: "starts the simulated machine" },
  { action: "STOP", label: "Stop", permission: "simulator.control", text: "stops the simulated machine" },
  { action: "RESET_FAULT", label: "Reset fault", permission: "simulator.control", text: "clears a simulated FAULT state" },
];

export default {
  id: "machines",
  title: "Machines",
  group: "Monitor",
  icon: "⚙",
  permission: "monitor.read",
  render(container, { rest, query }, ctx) {
    const machineId = rest[0] || null;
    const layout = h("div", { class: "machine-layout" });
    const list = h("nav", { class: "machine-list card", "aria-label": "Machines" });
    const detail = h("div", { class: "stack" });
    layout.append(list, detail);
    container.append(layout);

    const listView = view(list, {
      load: (signal) => ctx.api.get("/machines", null, { signal }),
      paint: (data, el) => {
        if (!machineId && data.machines.length) {
          ctx.navigate(`/machines/${data.machines[0].machine_id}`);
          return;
        }
        for (const [area, machines] of areaOrder(data.machines)) {
          el.append(h("div", { class: "nav-group" }, area));
          for (const machine of machines) {
            el.append(h("a", { href: `#/machines/${machine.machine_id}`, "aria-current": machine.machine_id === machineId ? "page" : null },
              h("span", null, h("b", null, machine.name), " ", h("span", { class: "mono faint" }, machine.machine_id)),
              h("span", { class: "row" }, stateBadge(machine), machine.open_alarms ? badge(machine.highest_alarm, String(machine.open_alarms)) : null)));
          }
        }
      },
    });
    listView.refresh();
    if (!machineId) return () => {};

    let selectedSensor = query.sensor || null;
    let lastData = null;
    const select = (name) => {
      selectedSensor = name;
      replace(detailView.el);
      paintDetail(lastData, detailView.el, ctx, { selectedSensor, select });
    };
    const detailView = view(detail, {
      load: async (signal) => {
        const [machine, latest] = await Promise.all([
          ctx.api.get(`/machines/${machineId}`, null, { signal }),
          ctx.api.get("/telemetry/latest", { machine_id: machineId, limit: 500 }, { signal }),
        ]);
        return { ...machine, latest: latest.rows };
      },
      paint: (data, el) => { lastData = data; paintDetail(data, el, ctx, { selectedSensor, select }); },
    });
    detailView.refresh();

    ctx.on("telemetry", (event) => { if (event.machine_id === machineId) detailView.refreshSoon(); });
    ctx.on("machine", (event) => { listView.refreshSoon(); if (event.machine_id === machineId) detailView.refreshSoon(); });
    ctx.on("alarm", (event) => { listView.refreshSoon(); if (event.machine_id === machineId) detailView.refreshSoon(); });
    ctx.on("command", (event) => { if (event.machine_id === machineId || event.scope === "FACTORY") detailView.refreshSoon(); });
    ctx.on("resync", () => { listView.refresh(); detailView.refresh(); });
    const stop = every(15000, () => { listView.refresh(); detailView.refresh(); });
    return stop;
  },
};

function paintDetail(data, el, ctx, { selectedSensor, select }) {
  const m = data.machine;
  ctx.setTitle(`${m.name}`);
  const current = m.freshness.status === "CURRENT";
  const sensors = m.sensors.filter((s) => !["parts_produced", "parts_scrapped"].includes(s.name));
  const counters = m.sensors.filter((s) => ["parts_produced", "parts_scrapped"].includes(s.name));
  const chosen = selectedSensor && sensors.find((s) => s.name === selectedSensor) ? selectedSensor : (sensors[0] && sensors[0].name);

  el.append(h("section", { class: "card" },
    h("div", { class: "card-header" },
      h("div", null, h("h2", { style: { fontSize: "18px" } }, m.name), h("div", { class: "muted" }, `${m.machine_id} · ${m.area} · ${titleCase(m.machine_type)} · EdgeX device ${m.edgex_device_name || "—"}`)),
      h("span", { class: "spacer" }),
      stateBadge(m), badge(current ? "CURRENT" : m.freshness.status, current ? `Data ${fmtAge(m.freshness.age_sec)}` : `Last data ${fmtAge(m.freshness.age_sec)}`),
      badge("INFO", `Profile: ${titleCase(m.profile || "unknown")}`)),
    current ? null : notice("stale", `No telemetry for ${fmtAge(m.freshness.age_sec).replace(" ago", "")}. Values below are the last known readings and may not reflect the machine now.`),
    h("div", { class: "row muted", style: { fontSize: "12.5px" } },
      `Operating hours: ${fmtNumber(m.operating_hours, 1)} h`, " · ", `Heartbeat ${fmtAge(m.heartbeat.age_sec)}`,
      counters.length ? [" · ", ...counters.map((c) => `${sensorLabel(c.name)}: ${fmtNumber(c.value, 0)}  `)] : null)));

  el.append(h("div", { class: "sensor-grid" }, sensors.map((sensor) => sensorCard(sensor, sensor.name === chosen, () => select(sensor.name)))));

  const chosenSensor = sensors.find((s) => s.name === chosen);
  if (chosenSensor) {
    const points = data.latest.filter((row) => row.sensor_name === chosen).map((row) => ({ t: row.time, v: row.quality === "GOOD" ? Number(row.value) : null }));
    const bad = data.latest.filter((row) => row.sensor_name === chosen && row.quality !== "GOOD").length;
    el.append(h("section", { class: "card" },
      h("div", { class: "card-header" }, h("h2", null, `${sensorLabel(chosen)} — last 15 minutes`), h("span", { class: "spacer" }),
        bad ? badge("BAD", `${bad} non-GOOD samples hidden`) : null,
        ctx.can("analytics.read") ? h("a", { class: "btn small", href: `#/analytics?machine_id=${m.machine_id}&sensor=${chosen}` }, "Open in analytics →") : null),
      lineChart({ series: [{ name: sensorLabel(chosen), points }], unit: chosenSensor.unit, gapMs: 15000, height: 230, showBand: false, title: `${m.name} ${chosen}`,
        thresholds: [
          { value: chosenSensor.warning_high, level: "warning", label: "Warn high" }, { value: chosenSensor.critical_high, level: "critical", label: "Crit high" },
          { value: chosenSensor.warning_low, level: "warning", label: "Warn low" }, { value: chosenSensor.critical_low, level: "critical", label: "Crit low" },
        ] })));
  }

  el.append(h("div", { class: "grid halves" }, commandPanel(data, ctx), alarmPanel(data)));
  el.append(h("div", { class: "grid halves" },
    h("section", { class: "card" }, h("h2", null, "Command history"),
      table([
        { label: "Requested", render: (c) => fmtTime(c.requested_at) },
        { label: "Action", render: (c) => titleCase(c.action) },
        { label: "Status", render: (c) => badge(c.status) },
        { label: "By", render: (c) => c.issued_by_name || titleCase(c.origin) },
        { label: "Result state", render: (c) => c.result_machine_state || "—" },
      ], data.commands, { empty: "No commands sent to this machine." })),
    h("section", { class: "card" }, h("h2", null, "Machine events"),
      data.events.length ? h("ul", { class: "timeline" }, data.events.map((event) => h("li", { class: event.event_type.includes("FAULT") ? "crit" : "info" },
        h("b", null, titleCase(event.event_type)), " ", h("span", { class: "muted" }, (event.details_json && (event.details_json.state || event.details_json.reason)) || ""),
        h("div", { class: "faint", style: { fontSize: "12px" } }, `${fmtTime(event.occurred_at, { date: true })} · ${event.triggered_by || "system"}`)))) : emptyState("No events recorded."))));
}

function sensorCard(sensor, selected, onSelect) {
  const stale = sensor.freshness.status !== "CURRENT";
  const bad = sensor.quality && sensor.quality !== "GOOD";
  let level = null;
  const v = Number(sensor.value);
  if (!stale && !bad && sensor.value !== null) {
    if ((sensor.critical_high !== null && v >= sensor.critical_high) || (sensor.critical_low !== null && v <= sensor.critical_low)) level = "CRITICAL";
    else if ((sensor.warning_high !== null && v >= sensor.warning_high) || (sensor.warning_low !== null && v <= sensor.warning_low)) level = "WARNING";
  }
  return h("button", { class: `sensor${selected ? " selected" : ""}${stale ? " stale" : ""}${bad ? " bad" : ""}`, type: "button", onclick: onSelect, "aria-pressed": String(selected), style: { textAlign: "left", cursor: "pointer", color: "inherit", font: "inherit" } },
    h("div", { class: "name" }, sensorLabel(sensor.name),
      stale ? badge("STALE", fmtAge(sensor.freshness.age_sec)) : bad ? badge(sensor.quality) : level ? badge(level) : badge("GOOD", "Normal")),
    h("div", { class: "reading value" }, sensor.value === null ? "—" : fmtNumber(sensor.value, 2), h("small", null, sensor.unit)),
    gauge(sensor),
    h("div", { class: "limits" }, limitsText(sensor)));
}

function limitsText(sensor) {
  const parts = [];
  if (sensor.warning_low !== null || sensor.critical_low !== null) parts.push(`low ${sensor.warning_low ?? "—"} / ${sensor.critical_low ?? "—"}`);
  if (sensor.warning_high !== null || sensor.critical_high !== null) parts.push(`high ${sensor.warning_high ?? "—"} / ${sensor.critical_high ?? "—"}`);
  return parts.length ? `Limits (warn/crit): ${parts.join(" · ")}` : "No alarm limits";
}

function gauge(sensor) {
  const min = Number(sensor.valid_min ?? 0);
  const max = Number(sensor.valid_max ?? 100);
  const pct = (v) => `${Math.max(0, Math.min(100, ((v - min) / (max - min || 1)) * 100))}%`;
  const el = h("div", { class: "gauge", "aria-hidden": "true" });
  const zone = (from, to, tone) => {
    const z = h("div", { class: `zone ${tone}` });
    z.style.left = pct(from);
    z.style.width = `calc(${pct(to)} - ${pct(from)})`;
    el.append(z);
  };
  if (sensor.warning_high !== null) zone(sensor.warning_high, sensor.critical_high ?? max, "warn");
  if (sensor.critical_high !== null) zone(sensor.critical_high, max, "crit");
  if (sensor.warning_low !== null) zone(sensor.critical_low ?? min, sensor.warning_low, "warn");
  if (sensor.critical_low !== null) zone(min, sensor.critical_low, "crit");
  if (sensor.value !== null) {
    const marker = h("div", { class: "marker" });
    marker.style.left = pct(Number(sensor.value));
    el.append(marker);
  }
  return el;
}

function commandPanel(data, ctx) {
  const m = data.machine;
  const allowed = ctx.can("simulator.control");
  const latest = data.commands.find((c) => c.machine_id === m.machine_id || !c.machine_id);
  const panel = h("section", { class: "card" }, h("div", { class: "card-header" }, h("h2", null, "Simulator controls"), h("span", { class: "spacer" }), badge("INFO", "Simulator only")));
  if (!allowed) {
    panel.append(notice("info", "Your role can view commands but cannot send them (requires simulator.control)."));
  } else {
    panel.append(h("div", { class: "row" }, COMMANDS.map((cmd) => h("button", {
      class: `btn${cmd.action === "STOP" ? " danger" : cmd.action === "START" ? " primary" : ""}`,
      onclick: () => send(cmd),
      disabled: (cmd.action === "RESET_FAULT" && !["FAULT", "ESTOP"].includes(m.state)) || (cmd.action === "START" && m.state === "RUNNING" && m.state_is_current) || (cmd.action === "STOP" && m.state === "STOPPED" && m.state_is_current),
    }, cmd.label))));
  }
  panel.append(h("p", { class: "faint", style: { fontSize: "12px", margin: "10px 0" } },
    "Commands go to the simulator through MQTT. Acknowledged means the simulator received the command, not that it finished. A timeout means the outcome is unknown."));
  if (latest) panel.append(tracker(latest));
  return panel;

  async function send(cmd) {
    const ok = await confirmDialog({
      title: `${cmd.label} ${m.name}?`,
      message: `This ${cmd.text} ${m.machine_id}. It affects the simulation only — FactoryOS cannot reach real equipment.`,
      confirmLabel: `Send ${cmd.label}`,
      danger: cmd.action === "STOP",
    });
    if (!ok) return;
    try {
      const result = await ctx.api.post(`/machines/${m.machine_id}/commands`, { action: cmd.action, confirm: true });
      toast(`${cmd.label} accepted for delivery (${result.command.command_id.slice(0, 8)}). Watch the tracker for the result.`);
    } catch (error) {
      toast(error.message, "error");
    }
  }
}

function tracker(c) {
  const failed = ["FAILED", "PUBLISH_FAILED"].includes(c.status);
  const unknown = c.status === "TIMED_OUT";
  const acked = Boolean(c.acknowledged_at) || ["ACKNOWLEDGED", "COMPLETED", "FAILED"].includes(c.status);
  const done = c.status === "COMPLETED";
  const step = (label, cls, text, at) => h("div", { class: `command-step ${cls}` }, h("span", { class: "step-label" }, label), h("b", null, text), at ? h("span", { class: "faint" }, fmtTime(at)) : null);
  return h("div", { class: "stack" },
    h("div", { class: "muted", style: { fontSize: "12.5px" } }, `Latest: ${titleCase(c.action)}${c.machine_id ? "" : " (factory)"} by ${c.issued_by_name || titleCase(c.origin)}`),
    h("div", { class: "command-tracker", role: "list", "aria-label": "Command progress" },
      step("Requested", "done", "Recorded", c.requested_at),
      step("Sent", c.status === "PUBLISH_FAILED" ? "failed" : "done", c.status === "PUBLISH_FAILED" ? "Not sent (broker down)" : "Published"),
      step("Acknowledged", acked ? "done" : unknown ? "unknown" : failed ? "failed" : "waiting", acked ? "Received" : unknown ? "No ACK" : failed ? "—" : "Waiting…", c.acknowledged_at),
      step("Result", done ? "done" : failed ? "failed" : unknown ? "unknown" : "waiting",
        done ? `Completed → ${c.result_machine_state || ""}` : failed ? `Failed ${c.reason_code ? `(${c.reason_code})` : ""}` : unknown ? "Unknown (timed out)" : "Waiting…", c.completed_at)));
}

function alarmPanel(data) {
  const open = data.alarms.filter((a) => a.status !== "RESOLVED");
  return h("section", { class: "card" }, h("div", { class: "card-header" }, h("h2", null, "Alarms"), h("span", { class: "spacer" }), h("a", { class: "btn small", href: `#/alarms?machine_id=${data.machine.machine_id}` }, "All alarms →")),
    open.length ? h("ul", { class: "feed" }, open.map((a) => h("li", null, badge(a.severity), h("span", null, a.message, " ", badge(a.status)), h("time", { title: fmtUtc(a.triggered_at) }, fmtTime(a.triggered_at)))))
      : h("div", { class: "state" }, badge("RESOLVED", "No open alarms"), data.alarms.length ? `${data.alarms.length} resolved in history` : null));
}
