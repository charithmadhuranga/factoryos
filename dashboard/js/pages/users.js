import { h, replace, badge, fmtTime, fmtUtc, toast, formDialog, confirmDialog, segmented, table, loading, failure, notice } from "../ui.js";

export default {
  id: "users",
  title: "Users & audit",
  group: "Configure",
  icon: "☺",
  permission: null,
  render(container, { rest }, ctx) {
    const canUsers = ctx.can("users.manage");
    const canAudit = ctx.can("audit.read");
    if (!canUsers && !canAudit) {
      container.append(h("div", { class: "state denied" }, h("strong", null, "You do not have access to this view"), "Requires users.manage or audit.read."));
      return () => {};
    }
    const tabs = [canUsers ? ["users", "Users"] : null, canUsers ? ["roles", "Roles"] : null, canAudit ? ["audit", "Audit log"] : null].filter(Boolean);
    let tab = tabs.some((t) => t[0] === rest[0]) ? rest[0] : tabs[0][0];
    const body = h("div", { class: "stack" });
    container.append(segmented(tabs, tab, (v) => { tab = v; load(); }, "Administration views"), body);

    async function load() {
      replace(body, loading());
      try {
        if (tab === "users") await paintUsers();
        else if (tab === "roles") await paintRoles();
        else await paintAudit();
      } catch (error) {
        replace(body, failure(error, load));
      }
    }

    async function paintUsers() {
      const [data, roles] = await Promise.all([ctx.api.get("/users"), ctx.api.get("/roles")]);
      const roleNames = roles.roles.map((r) => r.name);
      replace(body, h("section", { class: "card" },
        h("div", { class: "card-header" }, h("h2", null, `Users (${data.users.length})`), h("span", { class: "spacer" }), h("button", { class: "btn primary", onclick: () => create(roleNames) }, "+ Add user")),
        table([
          { label: "User", render: (u) => h("span", null, h("b", null, u.display_name || u.username), h("div", { class: "muted mono" }, u.username)) },
          { label: "Email", key: "email" },
          { label: "Role", render: (u) => badge("INFO", u.role) },
          { label: "Status", render: (u) => (!u.is_active ? badge("DISABLED", "Deactivated") : u.locked_until && new Date(u.locked_until) > new Date() ? badge("LOCKED", "Locked") : badge("ENABLED", "Active")) },
          { label: "Sessions", num: true, render: (u) => u.active_sessions },
          { label: "Last login", render: (u) => (u.last_login_at ? fmtTime(u.last_login_at, { date: true }) : "never") },
          { label: "", render: (u) => h("div", { class: "row" },
            h("button", { class: "btn small", onclick: () => editUser(u, roleNames) }, "Edit"),
            h("button", { class: "btn small ghost", onclick: () => resetPassword(u) }, "Reset password"),
            u.active_sessions ? h("button", { class: "btn small ghost", onclick: () => revoke(u) }, "Sign out") : null) },
        ], data.users)));
    }

    async function create(roleNames) {
      const done = await formDialog({
        title: "Add user",
        fields: [
          { name: "username", label: "Username", help: "Lowercase letters, numbers, dot, dash, underscore" },
          { name: "display_name", label: "Display name" },
          { name: "email", label: "Email", type: "email" },
          { name: "role", label: "Role", type: "select", options: roleNames.map((r) => [r, r]), value: "Operator" },
          { name: "password", label: "Initial password", type: "password", autocomplete: "new-password", help: "At least 12 characters with letters and digits" },
        ],
        submit: (values) => ctx.api.post("/users", values),
      });
      if (done) { toast("User created."); load(); }
    }

    async function editUser(u, roleNames) {
      const done = await formDialog({
        title: `Edit ${u.username}`,
        fields: [
          { name: "display_name", label: "Display name", value: u.display_name },
          { name: "role", label: "Role", type: "select", options: roleNames.map((r) => [r, r]), value: u.role },
          { name: "is_active", label: "Account active (deactivating signs the user out)", type: "checkbox", value: u.is_active },
        ],
        submit: (values) => ctx.api.patch(`/users/${u.id}`, values),
      });
      if (done) { toast("User updated. Role changes apply to the user's next request."); load(); }
    }

    async function resetPassword(u) {
      const done = await formDialog({
        title: `Reset password for ${u.username}`,
        submitLabel: "Reset password",
        fields: [{ name: "password", label: "New password", type: "password", autocomplete: "new-password", help: "Also clears a lockout. The user's sessions are signed out." }],
        submit: (values) => ctx.api.post(`/users/${u.id}/reset-password`, values),
      });
      if (done) { toast("Password reset."); load(); }
    }

    async function revoke(u) {
      if (!(await confirmDialog({ title: `Sign out ${u.username}?`, message: "All of this user's sessions end immediately.", confirmLabel: "Sign out everywhere", danger: true }))) return;
      try { await ctx.api.post(`/users/${u.id}/revoke-sessions`); toast("Sessions revoked."); load(); } catch (error) { toast(error.message, "error"); }
    }

    async function paintRoles() {
      const data = await ctx.api.get("/roles");
      const perms = Object.entries(data.permissions);
      replace(body, notice("info", "Roles are defined by the platform. Permissions are enforced by the API on every request, stream, automation run, and command."),
        h("section", { class: "card" }, h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, h("th", null, "Permission"), data.roles.map((r) => h("th", null, r.name)))),
          h("tbody", null, perms.map(([key, description]) => h("tr", null,
            h("td", null, h("span", { class: "mono" }, key), h("div", { class: "faint", style: { fontSize: "12px" } }, description)),
            data.roles.map((r) => h("td", null, r.permissions.includes(key) ? badge("GOOD", "Allowed") : h("span", { class: "faint" }, "—"))))))))));
    }

    let auditPage = 1;
    async function paintAudit() {
      const data = await ctx.api.get("/audit", { page: auditPage, page_size: 50 });
      replace(body, h("section", { class: "card" },
        h("div", { class: "card-header" }, h("h2", null, "Audit log"), h("span", { class: "spacer" }), h("span", { class: "faint" }, "Append-only; times in UTC"),
          h("button", { class: "btn small", disabled: auditPage <= 1, onclick: () => { auditPage -= 1; load(); } }, "← Newer"),
          h("button", { class: "btn small", disabled: !data.has_more, onclick: () => { auditPage += 1; load(); } }, "Older →")),
        table([
          { label: "Time (UTC)", render: (a) => fmtUtc(a.created_at) },
          { label: "User", render: (a) => a.username || h("span", { class: "faint" }, "anonymous") },
          { label: "Action", render: (a) => h("span", { class: "mono" }, a.action) },
          { label: "Resource", render: (a) => (a.resource_type ? `${a.resource_type}${a.resource_id ? ` · ${String(a.resource_id).slice(0, 12)}` : ""}` : "—") },
          { label: "Details", render: (a) => h("span", { class: "mono faint" }, a.payload_json ? JSON.stringify(a.payload_json).slice(0, 120) : "") },
          { label: "IP", render: (a) => h("span", { class: "mono faint" }, a.ip_address || "—") },
        ], data.entries, { empty: "No audit entries." })));
    }

    load();
    return () => {};
  },
};
