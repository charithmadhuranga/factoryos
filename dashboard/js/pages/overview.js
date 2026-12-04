import { h, badge, stateBadge, fmtInt, fmtNumber, fmtTime, fmtAge, fmtUtc, titleCase, toast, confirmDialog, notice, every, select } from "../ui.js";
import { view, kpi, areaOrder } from "./common.js";

const PROFILE_TEXT = {
  normal: "Nominal operation with realistic noise.",
  heavy_load: "Higher speed, current, and heat; scrap rate doubles.",
  overheating: "Running machines heat up toward warning and critical limits.",
  vibration_fault: "Vibration climbs until machines trip to FAULT (VIBRATION_TRIP).",
  sensor_disconnection: "Sensors report BAD quality; bad-quality alarms open.",
  emergency_shutdown: "Every machine goes to ESTOP; fault alarms open.",
};

export default {
  id: "overview",
  title: "Overview",
  group: "Monitor",
  icon: "◧",
  permission: "monitor.read",
  render(container, params, ctx) {
    const header = h("div");
    container.append(header);
    const v = view(container, {
      load: (signal) => ctx.api.get("/overview", null, { signal }),
      paint: (data, el) => paint(data, el, ctx),
      loadingText: "Loading factory overview…",
    });
    v.refresh();
    ctx.on("machine", v.refreshSoon);
    ctx.on("alarm", v.refreshSoon);
    ctx.on("resync", v.refreshSoon);
    const stopPoll = every(10000, () => v.refresh());
    return () => stopPoll();
  },
};

function paint(data, el, ctx) {
  const m = data.machines;
  const a = data.alarms.open_by_severity;
  const p = data.production_today;
  const e = data.energy_today;
  const stale = m.stale + m.unavailable;
  if (stale) el.append(notice("stale", `${stale} of ${m.total} machines have no current data. Their states are shown as last known.`));

  el.append(h("div", { class: "grid kpis" },
    kpi({ label: "Machines online", value: `${m.online}`, unit: `/ ${m.total}`, sub: [badge("RUNNING", `${m.running} running`), stale ? badge("STALE", `${stale} stale`) : badge("CURRENT", "All reporting")], asof: `Updated ${fmtTime(data.generated_at)}` }),
    kpi({ label: "Open alarms", value: `${a.CRITICAL + a.WARNING + a.INFO}`, tone: a.CRITICAL ? "crit" : a.WARNING ? "warn" : null,
      sub: [badge("CRITICAL", `${a.CRITICAL} critical`), badge("WARNING", `${a.WARNING} warning`), data.alarms.unacknowledged ? badge("ACTIVE", `${data.alarms.unacknowledged} unacknowledged`) : null] }),
    p ? kpi({ label: "Production today (UTC)", value: fmtInt(p.units), unit: "parts", sub: [h("span", null, `${fmtInt(p.good)} good`), h("span", null, `${fmtInt(p.scrap)} scrap`), h("span", null, p.units ? `${fmtNumber((p.good / p.units) * 100, 1)}% yield` : "")], asof: `${p.source} · ${p.machines_reporting} machines · updated ${fmtTime(p.updated_at)}` })
      : kpi({ label: "Production today (UTC)", value: "No production data yet", unavailable: true, sub: "Hourly records appear once the CNC part counters have reported for a full minute.", asof: `Day starts ${fmtUtc(data.day_start_utc)}` }),
    e ? kpi({ label: "Energy today (UTC)", value: e.kwh === null ? "—" : fmtNumber(e.kwh, 2), unit: "kWh", sub: [h("span", null, `${fmtInt(e.samples)} samples`), e.gaps ? badge("STALE", `${e.gaps} gaps excluded`) : null], asof: `${e.source} · updated ${fmtTime(e.updated_at)}` })
      : kpi({ label: "Energy today (UTC)", value: "No energy data yet", unavailable: true, sub: "Energy comes from Power Meter 01 cumulative kWh deltas." }),
  ));

  const grid = h("section", { class: "card" }, h("div", { class: "card-header" }, h("h2", null, "Machines by area"), h("span", { class: "spacer" }), h("a", { class: "btn small", href: "#/machines" }, "Machine details →")));
  for (const [area, machines] of areaOrder(data.machine_grid)) {
    grid.append(h("div", { class: "area-block" }, h("h3", null, area),
      h("div", { class: "machine-grid" }, machines.map((machine) => machineCard(machine)))));
  }

  const feed = h("section", { class: "card" }, h("h2", null, "Recent activity"),
    data.feed.length ? h("ul", { class: "feed" }, data.feed.map((item) => h("li", null,
      item.kind === "alarm" ? badge(item.severity) : badge("INFO", "Event"),
      h("span", null, h("b", null, item.machine_id), " · ", item.message),
      h("time", { datetime: item.at, title: fmtUtc(item.at) }, fmtTime(item.at))))) : h("div", { class: "state" }, "No alarms or machine events yet."));

  const right = h("div", { class: "stack" }, feed);
  if (ctx.can("simulator.profile")) right.prepend(simulatorCard(ctx));
  el.append(h("div", { class: "grid two" }, grid, right));
}

function machineCard(machine) {
  const tone = machine.highest_alarm === "CRITICAL" ? "critical" : machine.highest_alarm === "WARNING" ? "warning" : "";
  const stale = machine.freshness.status !== "CURRENT";
  return h("a", { class: `machine-card ${tone} ${stale ? "stale" : ""}`, href: `#/machines/${machine.machine_id}` },
    h("div", { class: "title" }, h("strong", null, machine.name), h("span", { class: "mono faint" }, machine.machine_id)),
    h("div", { class: "meta" }, stateBadge(machine),
      machine.open_alarms ? badge(machine.highest_alarm, `${machine.open_alarms} alarm${machine.open_alarms > 1 ? "s" : ""}`) : null),
    h("div", { class: "metric" }, stale ? `Last data ${fmtAge(machine.freshness.age_sec)}` : `Data ${fmtAge(machine.freshness.age_sec)} · ${titleCase(machine.machine_type)}`));
}

function simulatorCard(ctx) {
  const body = h("div", { class: "stack" }, h("div", { class: "skeleton", style: { height: "40px" } }));
  const cardEl = h("section", { class: "card", "aria-label": "Simulator scenario" },
    h("div", { class: "card-header" }, h("h2", null, "Simulator scenario"), h("span", { class: "spacer" }), badge("INFO", "Demo control")), body);
  const load = async () => {
    try {
      const sim = await ctx.api.get("/simulator");
      let chosen = sim.current || sim.profiles[0];
      const description = h("p", { class: "muted", style: { margin: 0 } }, PROFILE_TEXT[chosen] || "");
      const picker = select(sim.profiles.map((p) => [p, titleCase(p)]), chosen, (value) => { chosen = value; description.textContent = PROFILE_TEXT[value] || ""; }, { "aria-label": "Simulator profile" });
      const apply = h("button", { class: "btn primary", onclick: async () => {
        const ok = await confirmDialog({
          title: "Change the simulator profile?",
          message: `Every simulated machine switches to “${titleCase(chosen)}”. This affects the simulator only — no real equipment is connected.`,
          confirmLabel: "Switch profile",
        });
        if (!ok) return;
        apply.disabled = true;
        try {
          const result = await ctx.api.post("/simulator/profile", { profile: chosen, confirm: true });
          toast(`Profile change sent (command ${result.command.command_id.slice(0, 8)}). Waiting for the simulator to confirm.`);
        } catch (error) {
          toast(error.message, "error");
        } finally {
          apply.disabled = false;
          setTimeout(load, 1500);
        }
      } }, "Apply");
      const recent = sim.recent_changes[0];
      body.replaceChildren(
        h("div", { class: "row" }, h("span", { class: "muted" }, "Current:"), sim.current ? badge("INFO", titleCase(sim.current)) : badge("UNKNOWN", "Mixed / unknown")),
        h("div", { class: "row" }, picker, apply),
        description,
        recent ? h("div", { class: "faint", style: { fontSize: "12px" } }, `Last change: ${titleCase(recent.profile)} by ${recent.issued_by_name || "automation"} · `, badge(recent.status), ` ${fmtTime(recent.requested_at)}`) : null);
    } catch (error) {
      body.replaceChildren(h("div", { class: "state error" }, error.message));
    }
  };
  load();
  ctx.on("command", (cmd) => { if (cmd.scope === "FACTORY") load(); });
  return cardEl;
}
