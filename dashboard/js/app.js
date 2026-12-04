// FactoryOS console shell: session, hash router, navigation, and realtime status.
import { api, setCsrf, onUnauthenticated, ApiError } from "./api.js";
import { Stream } from "./stream.js";
import { h, replace, clear, badge, deniedState, toast, formDialog } from "./ui.js";
import overview from "./pages/overview.js";
import machines from "./pages/machines.js";
import live from "./pages/live.js";
import analytics from "./pages/analytics.js";
import energy from "./pages/energy.js";
import production from "./pages/production.js";
import alarms from "./pages/alarms.js";
import maintenance from "./pages/maintenance.js";
import automation from "./pages/automation.js";
import devices from "./pages/devices.js";
import system from "./pages/system.js";
import users from "./pages/users.js";

const PAGES = [overview, machines, live, analytics, energy, production, alarms, maintenance, automation, devices, system, users];
const GROUPS = ["Monitor", "Analyze", "Respond", "Configure"];
const root = document.getElementById("app");

const state = {
  user: null,
  meta: null,
  stream: null,
  cleanup: null,
  page: null,
  alarmCounts: { CRITICAL: 0, WARNING: 0, INFO: 0 },
  els: {},
};

function can(permission) {
  return Boolean(state.user && state.user.permissions.includes(permission));
}

function navigate(path) {
  const target = path.startsWith("#") ? path : `#${path}`;
  if (location.hash === target) route();
  else location.hash = target;
}

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [pathPart, queryPart = ""] = raw.split("?");
  const segments = pathPart.split("/").filter(Boolean).map(decodeURIComponent);
  return { id: segments[0] || "overview", rest: segments.slice(1), query: Object.fromEntries(new URLSearchParams(queryPart)) };
}

// ---------- Boot ----------
async function boot() {
  onUnauthenticated(() => {
    if (state.user) {
      toast("Your session ended. Sign in again.", "warn");
      signedOut();
    }
  });
  try {
    const session = await api.get("/auth/session", null, { quiet401: true });
    await signedIn(session);
  } catch (error) {
    if (error instanceof ApiError && error.unauthenticated) renderLogin();
    else renderFatal(error);
  }
}

async function signedIn(session) {
  state.user = session.user;
  setCsrf(session.csrf_token);
  try {
    state.meta = await api.get("/meta");
  } catch {
    state.meta = { simulation_only: true, simulator_enabled: true, stale_timeout_sec: 30, profiles: [] };
  }
  renderShell();
  startStream();
  window.addEventListener("hashchange", route);
  route();
}

function signedOut() {
  if (state.stream) state.stream.stop();
  state.stream = null;
  if (state.cleanup) state.cleanup();
  state.cleanup = null;
  state.user = null;
  setCsrf(null);
  window.removeEventListener("hashchange", route);
  renderLogin();
}

function renderFatal(error) {
  replace(root, h("div", { class: "login" }, simBanner(), h("div", { class: "login-body" },
    h("section", { class: "card login-card" },
      h("img", { class: "logo", src: "assets/factoryos-logo.svg", alt: "FactoryOS" }),
      h("div", { class: "state error", role: "alert" },
        h("strong", null, "FactoryOS is not reachable"),
        h("span", null, error && error.message ? error.message : "The application server did not respond."),
        h("button", { class: "btn", onclick: () => boot() }, "Retry"))))));
}

function simBanner() {
  return h("div", { class: "sim-banner", role: "note" },
    h("span", { class: "tag" }, "SIMULATION"),
    "All machines, readings, and commands are simulated. FactoryOS never controls real equipment.");
}

// ---------- Login ----------
function renderLogin() {
  const error = h("div", { class: "field-error", role: "alert" });
  const username = h("input", { type: "text", name: "username", autocomplete: "username", required: true, autofocus: true });
  const password = h("input", { type: "password", name: "password", autocomplete: "current-password", required: true });
  const submit = h("button", { class: "btn primary", type: "submit" }, "Sign in");
  const form = h("form", { novalidate: true },
    h("label", { class: "field" }, "Username", username),
    h("label", { class: "field" }, "Password", password),
    error, submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.textContent = "";
    if (!username.value || !password.value) {
      error.textContent = "Enter your username and password.";
      return;
    }
    submit.disabled = true;
    submit.textContent = "Signing in…";
    try {
      const result = await api.post("/auth/login", { username: username.value.trim(), password: password.value }, { quiet401: true });
      password.value = "";
      if (!location.hash || location.hash === "#/login") location.hash = "#/overview";
      await signedIn(result);
    } catch (err) {
      error.textContent = err.code === "ACCOUNT_LOCKED" || err.code === "RATE_LIMITED" || err.code === "INVALID_CREDENTIALS" ? err.message : `Sign-in failed: ${err.message}`;
      submit.disabled = false;
      submit.textContent = "Sign in";
      password.select();
    }
  });
  replace(root, h("div", { class: "login" }, simBanner(), h("main", { class: "login-body", id: "main" },
    h("section", { class: "card login-card", "aria-labelledby": "login-title" },
      h("img", { class: "logo", src: "assets/factoryos-logo.svg", alt: "FactoryOS" }),
      h("div", null, h("h1", { id: "login-title", style: { fontSize: "20px", margin: "0 0 4px" } }, "Sign in to the simulation console"),
        h("p", { class: "muted", style: { margin: 0 } }, "Industrial IoT monitoring and automation for a simulated factory.")),
      form))));
  username.focus();
}

// ---------- Shell ----------
function renderShell() {
  const nav = h("nav", { class: "nav", "aria-label": "Main" });
  const title = h("h1", null, "");
  const crumb = h("div", { class: "crumb" }, "");
  const conn = h("span", { class: "conn connecting", role: "status", title: "Realtime connection" }, h("span", { class: "dot", "aria-hidden": "true" }), h("span", { class: "label" }, "Connecting"));
  const alarmPill = h("a", { class: "alarm-pill", href: "#/alarms" }, "No open alarms");
  const content = h("main", { class: "content", id: "main", tabindex: "-1" });
  const shell = h("div", { class: "shell" });
  const menuButton = h("button", { class: "btn ghost menu-button", "aria-label": "Open navigation", onclick: () => shell.classList.toggle("nav-open") }, "☰");
  const userMenu = buildUserMenu();
  append(shell, simBanner(), nav, h("div", { class: "main" },
    h("header", { class: "topbar" }, menuButton, h("div", null, title, crumb), h("span", { class: "spacer" }), alarmPill, conn, userMenu),
    content));
  replace(root, shell);
  state.els = { nav, title, crumb, conn, alarmPill, content, shell };
  renderNav();
  refreshAlarmCount();
}

function append(el, ...children) { el.append(...children); }

function buildUserMenu() {
  const initials = (state.user.display_name || state.user.username).split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  const wrap = h("div", { class: "user-menu" });
  let open = false;
  const dropdown = h("div", { class: "dropdown", hidden: true, role: "menu" },
    h("div", { class: "perm-list" }, `${state.user.role} · ${state.user.permissions.length} permissions`),
    h("button", { role: "menuitem", onclick: changePassword }, "Change password"),
    h("button", { role: "menuitem", onclick: logout }, "Sign out"));
  const button = h("button", { class: "user-button", "aria-haspopup": "menu", "aria-expanded": "false", onclick: () => {
    open = !open;
    dropdown.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  } },
  h("span", { class: "avatar", "aria-hidden": "true" }, initials),
  h("span", null, state.user.display_name || state.user.username, h("small", null, state.user.role)));
  document.addEventListener("click", (event) => {
    if (open && !wrap.contains(event.target)) { open = false; dropdown.hidden = true; button.setAttribute("aria-expanded", "false"); }
  });
  wrap.append(button, dropdown);
  return wrap;
}

async function logout() {
  try { await api.post("/auth/logout"); } catch { /* the session is cleared locally either way */ }
  signedOut();
}

function changePassword() {
  formDialog({
    title: "Change password",
    submitLabel: "Change password",
    fields: [
      { name: "current_password", label: "Current password", type: "password", autocomplete: "current-password" },
      { name: "new_password", label: "New password", type: "password", autocomplete: "new-password", help: "At least 12 characters with letters and digits. Other sessions are signed out." },
    ],
    submit: (values) => api.post("/auth/password", values),
  }).then((done) => { if (done) toast("Password changed. Other sessions were signed out.", "info"); });
}

function renderNav() {
  const { nav } = state.els;
  const current = parseHash().id;
  clear(nav);
  nav.append(h("a", { class: "brand", href: "#/overview" },
    h("img", { src: "assets/favicon.svg", alt: "" }),
    h("div", null, h("strong", null, "FactoryOS"), h("span", null, `v${(state.meta && state.meta.version) || "1"} · simulation`))));
  for (const group of GROUPS) {
    const pages = PAGES.filter((page) => page.group === group && !page.hidden);
    if (!pages.length) continue;
    nav.append(h("div", { class: "nav-group" }, group));
    for (const page of pages) {
      const allowed = !page.permission || can(page.permission);
      nav.append(h("a", {
        class: `nav-item${allowed ? "" : " locked"}`,
        href: `#/${page.id}`,
        "aria-current": page.id === current ? "page" : null,
        title: allowed ? page.title : `${page.title} — requires ${page.permission}`,
        onclick: () => state.els.shell.classList.remove("nav-open"),
      },
      h("span", { class: "icon", "aria-hidden": "true" }, page.icon || "•"),
      page.title,
      allowed ? null : h("span", { class: "sr-only" }, " (not permitted)"),
      page.id === "alarms" ? h("span", { class: "count", hidden: true, dataset: { role: "alarm-count" } }) : null));
    }
  }
}

function route() {
  const { id, rest, query } = parseHash();
  const page = PAGES.find((p) => p.id === id);
  if (state.cleanup) { try { state.cleanup(); } catch (error) { console.error(error); } }
  state.cleanup = null;
  const { content, title, crumb } = state.els;
  clear(content);
  renderNav();
  if (!page) {
    title.textContent = "Not found";
    content.append(h("div", { class: "state" }, h("strong", null, "This page does not exist."), h("a", { href: "#/overview" }, "Go to overview")));
    return;
  }
  title.textContent = page.title;
  crumb.textContent = page.group;
  document.title = `${page.title} · FactoryOS`;
  if (page.permission && !can(page.permission)) {
    content.append(deniedState(page.permission));
    return;
  }
  const ctx = {
    api,
    stream: state.stream,
    user: state.user,
    meta: state.meta,
    can,
    navigate,
    setTitle: (text) => { title.textContent = text; },
    refreshAlarms: refreshAlarmCount,
  };
  const subscriptions = [];
  ctx.on = (type, handler) => { if (state.stream) subscriptions.push(state.stream.on(type, handler)); };
  let cleanup = null;
  try {
    cleanup = page.render(content, { rest, query }, ctx);
  } catch (error) {
    console.error(error);
    content.append(h("div", { class: "state error" }, h("strong", null, "This view failed to render"), h("span", null, error.message)));
  }
  state.cleanup = () => {
    for (const off of subscriptions) off();
    if (typeof cleanup === "function") cleanup();
  };
  content.focus({ preventScroll: true });
}

// ---------- Realtime ----------
function startStream() {
  if (!can("monitor.read")) return;
  const stream = new Stream(api.url("/stream"));
  state.stream = stream;
  stream.on("status", (status) => {
    const { conn } = state.els;
    if (!conn) return;
    conn.className = `conn ${status}`;
    conn.querySelector(".label").textContent = { live: "Live", reconnecting: "Reconnecting…", connecting: "Connecting", offline: "Offline" }[status] || status;
  });
  stream.on("alarm", () => refreshAlarmCountSoon());
  stream.on("resync", () => refreshAlarmCount());
  stream.on("session_ended", () => { toast("Your session ended. Sign in again.", "warn"); signedOut(); });
  stream.on("permissions_changed", async () => {
    toast("Your permissions changed. Reloading the console.", "warn");
    try {
      const session = await api.get("/auth/session");
      state.user = session.user;
      setCsrf(session.csrf_token);
      renderShell();
      startStream();
      route();
    } catch { signedOut(); }
  });
  stream.on("notification", (n) => toast(`${n.severity}: ${n.title}`, n.severity === "CRITICAL" ? "error" : "warn", 7000));
  stream.start();
}

let alarmTimer = null;
function refreshAlarmCountSoon() {
  clearTimeout(alarmTimer);
  alarmTimer = setTimeout(refreshAlarmCount, 400);
}

async function refreshAlarmCount() {
  if (!can("monitor.read") || !state.els.alarmPill) return;
  try {
    const data = await api.get("/alarms", { status: "open", page_size: 200 });
    const counts = { CRITICAL: 0, WARNING: 0, INFO: 0 };
    let unacknowledged = 0;
    for (const alarm of data.alarms) {
      counts[alarm.severity] += 1;
      if (alarm.status === "ACTIVE") unacknowledged += 1;
    }
    state.alarmCounts = counts;
    const total = counts.CRITICAL + counts.WARNING + counts.INFO;
    const pill = state.els.alarmPill;
    pill.className = `alarm-pill${counts.CRITICAL ? " has-critical" : counts.WARNING ? " has-warning" : ""}`;
    pill.textContent = total ? `▲ ${counts.CRITICAL} critical · ${counts.WARNING} warning${unacknowledged ? ` · ${unacknowledged} unacknowledged` : ""}` : "✓ No open alarms";
    const navCount = state.els.nav.querySelector('[data-role="alarm-count"]');
    if (navCount) { navCount.hidden = !unacknowledged; navCount.textContent = String(unacknowledged); navCount.setAttribute("aria-label", `${unacknowledged} unacknowledged`); }
  } catch {
    state.els.alarmPill.textContent = "Alarm count unavailable";
    state.els.alarmPill.className = "alarm-pill";
  }
}

export { badge };
boot();
