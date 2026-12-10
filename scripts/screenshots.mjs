#!/usr/bin/env node
// Captures README screenshots of the running dashboard and the Node-RED flows.
// Dependency-free: drives a local Chromium over the DevTools protocol (Node ≥ 22).
//
//   make screenshots                       # uses .env, .nodered-admin-password
//   CHROMIUM=/path/to/chrome node scripts/screenshots.mjs
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "docs", "screenshots");
const env = Object.fromEntries(readFileSync(join(ROOT, ".env"), "utf8").split("\n").filter((l) => l.includes("=") && !l.startsWith("#")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const DASHBOARD = process.env.DASHBOARD_URL || `http://127.0.0.1:${env.HTTP_PORT || 8080}`;
const EDITOR = process.env.EDITOR_URL || `http://127.0.0.1:${env.NODERED_PORT || 1880}`;
const EDITOR_PASSWORD = existsSync(join(ROOT, ".nodered-admin-password")) ? readFileSync(join(ROOT, ".nodered-admin-password"), "utf8").trim() : "admin";
const CHROMIUM = process.env.CHROMIUM || ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => existsSync(p));
const WIDTH = 1600;
const HEIGHT = 1000;
const PORT = 9300 + Math.floor(Math.random() * 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!CHROMIUM) throw new Error("No Chromium found; set CHROMIUM=/path/to/chrome");
mkdirSync(OUT, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "factoryos-shots-"));
const browser = spawn(CHROMIUM, [
  "--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
  "--hide-scrollbars", "--disable-gpu", "--force-device-scale-factor=1", `--window-size=${WIDTH},${HEIGHT}`, "about:blank",
], { stdio: "ignore" });

async function devtoolsUrl() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      return (await res.json()).webSocketDebuggerUrl;
    } catch { await sleep(200); }
  }
  throw new Error("Chromium did not start");
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    };
    this.ready = new Promise((resolve) => { this.ws.onopen = resolve; });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

const cdp = new Cdp(await devtoolsUrl());
await cdp.ready;
const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
const page = (method, params) => cdp.send(method, params, sessionId);
await page("Page.enable");
await page("Runtime.enable");
await page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
await page("Emulation.setTimezoneOverride", { timezoneId: "UTC" });

const evaluate = async (expression) => {
  const result = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
};
const waitFor = async (expression, timeout = 20000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if (await evaluate(expression)) return; } catch { /* page navigating */ }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for: ${expression}`);
};
const navigate = async (url) => { await page("Page.navigate", { url }); await sleep(600); };
const shot = async (name, { fullHeight = false, maxHeight = 2400 } = {}) => {
  // Full-height pages: grow the viewport itself so 100vh layouts (sticky sidebar,
  // shell background) cover the whole image instead of ending at the fold.
  if (fullHeight) {
    const height = await evaluate("Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)");
    await page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: Math.min(Math.max(height, HEIGHT), maxHeight), deviceScaleFactor: 1, mobile: false });
    await sleep(400);
  }
  const { data } = await page("Page.captureScreenshot", { format: "png" });
  if (fullHeight) {
    await page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
  }
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, "base64"));
  console.log(`  ✓ docs/screenshots/${name}.png`);
};

try {
  console.log(`Dashboard ${DASHBOARD}`);
  await navigate(`${DASHBOARD}/#/overview`);
  await waitFor("!!document.querySelector('input[name=username]') || !!document.querySelector('.shell')");
  if (await evaluate("!!document.querySelector('input[name=username]')")) {
    await shot("login");
    await evaluate(`(() => {
      const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
      set(document.querySelector('input[name=username]'), ${JSON.stringify(env.FACTORYOS_ADMIN_USERNAME || "admin")});
      set(document.querySelector('input[name=password]'), ${JSON.stringify(env.FACTORYOS_ADMIN_PASSWORD || "")});
      document.querySelector('form').requestSubmit();
    })()`);
  }
  await waitFor("!!document.querySelector('.shell')");
  const settle = async (ms = 2500) => {
    await waitFor("!document.querySelector('.content .skeleton') && !!document.querySelector('.content > *')", 20000).catch(() => {});
    await sleep(ms);
  };
  const go = async (hash, name, options) => {
    await evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await settle(options?.wait ?? 2500);
    if (options?.before) await options.before();
    await shot(name, options);
  };

  await go("#/overview", "dashboard-overview", { fullHeight: true });
  await go("#/machines/M006", "dashboard-machine-detail", { fullHeight: true });
  // With the ESP32 overlay on (make esp32-stack-up), M001 is served by the board.
  if (process.env.FACTORYOS_SCREENSHOT_ESP32 === "1") {
    await go(`#/machines/${process.env.ESP32_MACHINE || "M001"}`, "dashboard-esp32-machine", { fullHeight: true, maxHeight: 1800 });
  }
  await go("#/live", "dashboard-live-telemetry", { wait: 4000 });
  await go("#/analytics?machine_id=M001&sensor=temperature", "dashboard-analytics", { wait: 4000, fullHeight: true, maxHeight: 1500 });
  await go("#/alarms/active", "dashboard-alarms", { fullHeight: true, maxHeight: 1600 });
  await go("#/alarms/thresholds", "dashboard-alarm-thresholds", { maxHeight: 1400 });
  await go("#/energy", "dashboard-energy", { fullHeight: true, maxHeight: 1800 });
  await go("#/production", "dashboard-production", { fullHeight: true, maxHeight: 1800 });
  // Show the machine with the most recent work order (the vibration scenario opens one).
  const workOrderMachine = await evaluate("fetch('/api/v1/maintenance').then(r => r.json()).then(d => (d.records && d.records[0] && d.records[0].machine_id) || 'M006').catch(() => 'M006')");
  await go(`#/maintenance?machine_id=${workOrderMachine}`, "dashboard-maintenance");
  await go("#/automation", "dashboard-automation-rules");
  const ruleId = await evaluate("fetch('/api/v1/automation/rules?status=').then(r => r.json()).then(d => (d.rules.find(r => r.name.startsWith('[demo]') && r.status !== 'ARCHIVED') || d.rules.find(r => r.status !== 'ARCHIVED') || {}).rule_id || null)");
  if (ruleId) {
    await go(`#/automation/${ruleId}`, "dashboard-automation-simple", { fullHeight: true, maxHeight: 2000 });
    await evaluate("[...document.querySelectorAll('.segmented button')].find(b => b.textContent === 'Flow').click()");
    await sleep(1800);
    await shot("dashboard-automation-flow", { fullHeight: true, maxHeight: 1500 });
  } else {
    console.log("  (no automation rule yet — run `make demo-scenario SCENARIO=automation` for the editor screenshots)");
  }
  await go("#/devices", "dashboard-devices-edgex", { fullHeight: true, maxHeight: 1500 });
  await go("#/system", "dashboard-system-health", { fullHeight: true, maxHeight: 1800 });
  await go("#/users/roles", "dashboard-roles", { fullHeight: true, maxHeight: 1600 });

  console.log(`Node-RED editor ${EDITOR}`);
  await navigate(EDITOR);
  await waitFor("!!document.querySelector('#node-dialog-login-username') || (window.RED && RED.workspaces && RED.nodes && RED.nodes.getWorkspaceOrder().length > 0)", 30000);
  if (await evaluate("!!document.querySelector('#node-dialog-login-username')")) {
    await evaluate(`(() => {
      document.querySelector('#node-dialog-login-username').value = ${JSON.stringify(env.NODERED_ADMIN_USER || "admin")};
      document.querySelector('#node-dialog-login-password').value = ${JSON.stringify(EDITOR_PASSWORD)};
      document.querySelector('#node-dialog-login-submit').click();
    })()`);
  }
  await waitFor("window.RED && RED.nodes && RED.nodes.getWorkspaceOrder && RED.nodes.getWorkspaceOrder().length > 0", 40000);
  await sleep(3000);
  const tabs = await evaluate("RED.nodes.getWorkspaceOrder().map(id => ({ id, label: RED.nodes.workspace(id).label }))");
  for (const [index, tab] of tabs.entries()) {
    await evaluate(`RED.workspaces.show(${JSON.stringify(tab.id)}); RED.view.select({ nodes: [] });`);
    await sleep(1500);
    const slug = tab.label.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
    await shot(`nodered-${index + 1}-${slug}`);
  }
} finally {
  try { await cdp.send("Browser.close"); } catch { /* already closed */ }
  browser.kill();
  rmSync(profile, { recursive: true, force: true });
}
console.log("Screenshots written to docs/screenshots/");
process.exit(0);
