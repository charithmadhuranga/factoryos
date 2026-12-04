import { h, badge, fmtAge, fmtTime, toast, confirmDialog, notice, table } from "../ui.js";
import { view } from "./common.js";

export default {
  id: "devices",
  title: "Devices (EdgeX)",
  group: "Configure",
  icon: "⌁",
  permission: "devices.read",
  render(container, params, ctx) {
    const v = view(container, {
      load: (signal) => ctx.api.get("/devices", null, { signal }),
      paint: (data, el) => paint(data, el, ctx, v),
      loadingText: "Querying EdgeX core-metadata…",
    });
    v.refresh();
    const timer = setInterval(() => v.refresh(), 20000);
    return () => clearInterval(timer);
  },
};

function paint(data, el, ctx, v) {
  const canManage = ctx.can("devices.manage");
  el.append(h("div", { class: "row" }, badge("INFO", `EdgeX ${data.edgex_version}`), badge(data.metadata_error ? "DEGRADED" : "HEALTHY", data.metadata_source)));
  if (data.metadata_error) el.append(notice("warn", `${data.metadata_error}. Showing FactoryOS provisioning records; EdgeX admin/operating state is unknown.`));
  el.append(h("section", { class: "card" }, h("h2", null, "Provisioned devices"),
    table([
      { label: "Machine", render: (d) => h("span", null, h("b", null, d.machine_id), ` · ${d.machine_name}`) },
      { label: "EdgeX device", render: (d) => h("span", { class: "mono" }, d.edgex_device_name) },
      { label: "Profile", render: (d) => h("span", null, d.profile_name, d.mapping_ok === false ? h("div", null, badge("WARNING", "Profile mismatch")) : null) },
      { label: "Admin", render: (d) => (d.edgex.admin_state ? badge(d.edgex.admin_state) : d.edgex.provisioned === false ? badge("CRITICAL", "Not in EdgeX") : badge("UNKNOWN")) },
      { label: "Operating", render: (d) => (d.edgex.operating_state ? badge(d.edgex.operating_state) : badge("UNKNOWN")) },
      { label: "Data", render: (d) => (d.data_freshness.status === "CURRENT" ? badge("CURRENT", fmtAge(d.data_freshness.age_sec)) : badge(d.data_freshness.status, d.data_freshness.status === "STALE" ? `Stale · ${fmtAge(d.data_freshness.age_sec)}` : "No data")) },
      { label: "", render: (d) => (canManage && d.edgex.admin_state ? h("button", { class: `btn small${d.edgex.admin_state === "UNLOCKED" ? " danger" : ""}`, onclick: () => toggle(d) }, d.edgex.admin_state === "UNLOCKED" ? "Lock" : "Unlock") : null) },
    ], data.devices)));
  el.append(h("section", { class: "card" }, h("h2", null, "EdgeX services"),
    table([
      { label: "Service", render: (s) => h("span", { class: "mono" }, s.component) },
      { label: "Status", render: (s) => (s.stale ? badge("STALE", "Check stale") : badge(s.status)) },
      { label: "Detail", key: "reason" },
      { label: "Checked", render: (s) => fmtTime(s.last_check_at) },
    ], data.services, { empty: "No EdgeX health checks recorded yet." })));
  el.append(h("p", { class: "faint", style: { fontSize: "12px" } }, "Locking a device in EdgeX stops device-mqtt from producing readings for it, so FactoryOS sees the machine go stale. This exercises the EdgeX control plane only; the simulator keeps running."));

  async function toggle(d) {
    const next = d.edgex.admin_state === "UNLOCKED" ? "LOCKED" : "UNLOCKED";
    const ok = await confirmDialog({
      title: `${next === "LOCKED" ? "Lock" : "Unlock"} ${d.edgex_device_name}?`,
      message: next === "LOCKED" ? "EdgeX stops accepting readings from this device. Its telemetry will go stale and stale-data alarms may open." : "EdgeX resumes accepting readings from this device.",
      confirmLabel: next === "LOCKED" ? "Lock device" : "Unlock device",
      danger: next === "LOCKED",
    });
    if (!ok) return;
    try {
      const result = await ctx.api.post(`/devices/${d.device_id}/admin-state`, { admin_state: next, confirm: true });
      toast(result.note || "Device updated.");
      v.refresh();
    } catch (error) {
      toast(error.message, "error");
    }
  }
}
