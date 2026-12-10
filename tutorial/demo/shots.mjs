// FactoryOS screen demo: one async function per section id in demo.json.
// Everything shown is real state from the running stack (make esp32-demo):
// no mocked responses. Credentials are read from the repository's .env and
// .nodered-admin-password at runtime and typed only during setup(), which is
// never recorded.
//
// Before a take: tutorial/tools/reset_demo.sh  (normal profile, all RUNNING)

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const EDITOR = process.env.EDITOR_URL || "http://127.0.0.1:1880/";
// tutorial/tools/esp32_console.py must be holding the serial port (opening it
// fresh reboots the board); keys are queued through its control file.
const ESP32_CONTROL = process.env.ESP32_CONTROL || "/tmp/factoryos-esp32.keys";

function readEnv() {
  const text = fs.readFileSync(path.join(REPO, ".env"), "utf8");
  return Object.fromEntries(text.split("\n")
    .filter((l) => l.includes("=") && !l.trimStart().startsWith("#"))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
}

/** Wait for a dashboard API condition from inside the page (same session). */
async function apiGet(demo, url) {
  return demo.page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: "same-origin" });
    return r.ok ? r.json() : null;
  }, url);
}

async function machineState(demo, id) {
  const data = await apiGet(demo, `/api/v1/machines/${id}`);
  return data && data.machine ? data.machine.state : null;
}

async function openAlarmCount(demo) {
  const data = await apiGet(demo, "/api/v1/alarms?status=open&page_size=200");
  return data ? data.alarms.length : 0;
}

// --------------------------------------------------------------- setup
export async function setup({ page }) {
  const env = readEnv();
  await page.goto("http://127.0.0.1:8080/");
  await page.fill("input[name=username]", env.FACTORYOS_ADMIN_USERNAME || "admin");
  await page.fill("input[name=password]", env.FACTORYOS_ADMIN_PASSWORD);
  await page.click("button[type=submit]");
  await page.waitForSelector(".nav-item", { timeout: 20000 });

  const pwFile = path.join(REPO, ".nodered-admin-password");
  const editorPassword = fs.existsSync(pwFile) ? fs.readFileSync(pwFile, "utf8").trim() : "admin";
  await page.goto(EDITOR);
  const login = page.locator("#node-dialog-login-username");
  await Promise.race([
    login.waitFor({ timeout: 30000 }),
    page.waitForFunction(() => window.RED && RED.nodes && RED.nodes.getWorkspaceOrder().length > 0, null, { timeout: 30000 }),
  ]);
  if (await login.isVisible().catch(() => false)) {
    await login.fill(env.NODERED_ADMIN_USER || "admin");
    await page.fill("#node-dialog-login-password", editorPassword);
    await page.click("#node-dialog-login-submit");
    await page.waitForFunction(() => window.RED && RED.nodes && RED.nodes.getWorkspaceOrder().length > 0, null, { timeout: 40000 });
  }
}

// ------------------------------------------------------------ sections
export async function overview(demo) {
  const { page } = demo;
  await page.locator(".kpi .value").first().waitFor();
  await page.locator(".conn.live").waitFor({ timeout: 20000 });
  demo.caption("The whole factory on one screen", { sub: "Ten simulated machines, updated live from the edge" });
  await demo.wait(1.6);
  await demo.spotlight(".grid.kpis", { label: "Live KPIs", dur: 2.6 });
  await demo.hover(".kpi >> nth=0", { hold: 900 });
  await demo.hover(".kpi >> nth=2", { hold: 900 });
  await demo.hover(".kpi >> nth=3", { hold: 700 });
  demo.caption("Machines grouped by production area", { sub: "State and data freshness, in text as well as colour" });
  await demo.hover(".machine-card >> nth=0", { hold: 900 });
  await demo.hover(".machine-card >> nth=4", { hold: 900 });
  await demo.hover(".conn", { hold: 900 });
  demo.caption("Every change lands in the activity feed");
  await demo.scroll(360, { duration: 1100, hold: 900 });
  await demo.hover("ul.feed li >> nth=1", { hold: 1400 });
  await demo.scroll(-360, { duration: 900, hold: 500 });
}

export async function commands(demo) {
  const { page } = demo;
  await page.locator(".sensor-grid .sensor").first().waitFor();
  demo.caption("Conveyor Motor 02, live", { sub: "Sensor cards, alarm limits and a 15-minute trend" });
  await demo.hover(".sensor-grid .sensor >> nth=1", { hold: 800 });
  await demo.click(".sensor-grid .sensor >> nth=1", { hold: 1200 });
  demo.caption("Stop it from the dashboard", { sub: "Every command asks for confirmation first" });
  await demo.click(page.getByRole("button", { name: "Stop", exact: true }), { hold: 700 });
  await demo.click(page.getByRole("button", { name: "Send Stop" }), { hold: 300 });
  demo.caption("ACK is not completion", { sub: "The tracker waits for the machine's actual result" });
  await demo.spotlight(".command-tracker", { label: "Command lifecycle", dur: 3 });
  await page.locator(".command-step", { hasText: "Completed" }).waitFor({ timeout: 20000 });
  await demo.hover(".command-step >> nth=3", { hold: 1600 });
  demo.caption("Start it again");
  await demo.click(page.getByRole("button", { name: "Start", exact: true }), { hold: 600 });
  await demo.click(page.getByRole("button", { name: "Send Start" }), { hold: 300 });
  await page.locator(".command-step", { hasText: "Completed → RUNNING" }).waitFor({ timeout: 20000 });
  await demo.hover(".command-step >> nth=3", { hold: 1200 });
  await demo.scroll(520, { duration: 1100, hold: 1500 });
}

export async function esp32(demo) {
  const { page } = demo;
  await page.locator(".sensor-grid .sensor").first().waitFor();
  demo.caption("M001 is a physical ESP32", { sub: "PlatformIO firmware publishing simulated sensors over MQTT" });
  await demo.spotlight("section.card >> nth=0", { label: "Same contract as the simulator", dur: 2.8 });
  await demo.hover(".sensor-grid .sensor >> nth=0", { hold: 1000 });
  await demo.hover(".sensor-grid .sensor >> nth=2", { hold: 800 });
  demo.caption("Pressing the board's E-stop", { sub: "The firmware reports LOCAL_ESTOP on its own" });
  await demo.wait(1.2);
  const sent = spawnSync("python3", [path.join(REPO, "tutorial/tools/esp32_key.py"), "e", "--control", ESP32_CONTROL], { encoding: "utf8" });
  if (sent.status !== 0) throw new Error(`could not reach the ESP32: ${sent.stderr || sent.stdout}`);
  // Poll the API (same session) until the board's own ESTOP report lands.
  const deadline = Date.now() + 15000;
  while ((await machineState(demo, "M001")) !== "ESTOP") {
    if (Date.now() > deadline) throw new Error("M001 did not report ESTOP");
    await demo.wait(0.3);
  }
  await demo.wait(0.8);
  await demo.hover("section.card >> nth=0", { hold: 1600 });
  demo.caption("Reset it remotely", { sub: "Reset fault, then Start, both confirmed by the board" });
  await demo.click(page.getByRole("button", { name: "Reset fault" }), { hold: 600 });
  await demo.click(page.getByRole("button", { name: "Send Reset fault" }), { hold: 300 });
  await page.locator(".command-step", { hasText: "Completed" }).waitFor({ timeout: 20000 });
  await demo.hover(".command-step >> nth=3", { hold: 1000 });
  await demo.click(page.getByRole("button", { name: "Start", exact: true }), { hold: 600 });
  await demo.click(page.getByRole("button", { name: "Send Start" }), { hold: 300 });
  await page.locator(".command-step", { hasText: "Completed → RUNNING" }).waitFor({ timeout: 20000 });
  await demo.hover(".command-step >> nth=3", { hold: 1000 });
  demo.caption("Recorded in the machine timeline");
  await demo.scroll(620, { duration: 1100, hold: 600 });
  await demo.hover(".timeline li >> nth=0", { hold: 1800 });
}

export async function live(demo) {
  const { page } = demo;
  await page.locator("table tbody tr").first().waitFor({ timeout: 20000 });
  demo.caption("Every reading as it arrives", { sub: "Normalized by EdgeX, with quality and source identity" });
  await demo.wait(2.2);
  await demo.hover("table tbody tr >> nth=0", { hold: 1400 });
  demo.caption("Filter to one machine");
  await demo.click("select >> nth=0", { hold: 300 });
  await page.locator("select").first().selectOption("M003");
  await demo.wait(2.2);
  await demo.hover("table tbody tr >> nth=1", { hold: 1200 });
  demo.caption("Pause the stream to read it");
  await demo.click(page.getByRole("button", { name: /Pause/ }), { hold: 1600 });
  await demo.click(page.getByRole("button", { name: /Resume/ }), { hold: 1200 });
}

export async function analytics(demo) {
  const { page } = demo;
  demo.caption("History from TimescaleDB", { sub: "Pick machines and sensors, compare on one chart" });
  const machine = page.getByRole("combobox", { name: "Series 1 machine" });
  await demo.click(machine, { hold: 300 });
  await machine.selectOption("M003");
  await demo.wait(0.6);
  const sensor = page.getByRole("combobox", { name: "Series 1 sensor" });
  await demo.click(sensor, { hold: 300 });
  await sensor.selectOption({ index: 1 });
  await demo.wait(0.6);
  await demo.click(page.getByRole("button", { name: "Apply" }), { hold: 300 });
  await page.locator(".chart svg").first().waitFor({ timeout: 20000 });
  await demo.wait(1.0);
  demo.caption("Hover for exact values", { sub: "Aggregated per interval, with min, mean and max" });
  const svg = page.locator(".chart svg").first();
  const b = await svg.boundingBox();
  for (const fx of [0.25, 0.5, 0.75]) await demo.move({ x: b.x + b.width * fx, y: b.y + b.height * 0.5 }, { duration: 700 });
  await demo.wait(0.8);
  demo.caption("Export the raw data as CSV");
  await demo.hover(page.getByRole("link", { name: /CSV/ }), { hold: 1200 });
  await demo.scroll(480, { duration: 1100, hold: 1600 });
}

export async function alarms(demo) {
  const { page } = demo;
  demo.caption("Trigger a scenario: overheating", { sub: "Demo control for the simulator, never real equipment" });
  const picker = page.getByRole("combobox", { name: "Simulator profile" });
  await demo.click(picker, { hold: 300 });
  await picker.selectOption("overheating");
  await demo.wait(0.8);
  await demo.click(page.locator("section[aria-label='Simulator scenario'] .btn.primary"), { hold: 600 });
  await demo.click(page.getByRole("button", { name: "Switch profile" }), { hold: 1200 });
  demo.caption("Temperatures climb past their limits");
  await demo.skipUntil(async () => (await openAlarmCount(demo)) >= 2, { timeout: 240, label: "alarms open" });
  await page.locator(".alarm-pill.has-warning, .alarm-pill.has-critical").waitFor({ timeout: 15000 });
  await demo.spotlight(".alarm-pill", { label: "Open alarms", dur: 2.4 });
  await demo.wait(1.2);
  await demo.click(".alarm-pill", { hold: 1200 });
  await page.locator("table tbody tr").first().waitFor({ timeout: 15000 });
  demo.caption("Acknowledge, then resolve", { sub: "Who acknowledged and when is kept in history" });
  await demo.hover("table tbody tr >> nth=0", { hold: 900 });
  await demo.click(page.getByRole("button", { name: "Acknowledge" }).first(), { hold: 800 });
  const confirm = page.locator("dialog .btn.primary, .modal .btn.primary").first();
  if (await confirm.isVisible().catch(() => false)) await demo.click(confirm, { hold: 1200 });
  await demo.wait(1.2);
  demo.caption("Limits are configuration, not code");
  await demo.click("button[data-key=thresholds]", { hold: 1800 });
  await demo.scroll(360, { duration: 1000, hold: 1200 });
}

export async function automation(demo) {
  const { page } = demo;
  await page.locator("table tbody tr").first().waitFor();
  demo.caption("Automation without arbitrary code", { sub: "Versioned rules, validated server-side, fully audited" });
  await demo.hover("table tbody tr >> nth=0", { hold: 1400 });
  await demo.click(page.getByRole("link", { name: /Overheat protection/ }).first(), { hold: 1400 });
  await page.getByRole("button", { name: /Test \(dry run\)/ }).first().waitFor();
  demo.caption("Simple mode reads like a sentence");
  await demo.scroll(380, { duration: 1100, hold: 1400 });
  await demo.scroll(-380, { duration: 900, hold: 400 });
  demo.caption("Or the same rule as a flow");
  await demo.click(page.getByRole("button", { name: "Flow", exact: true }), { hold: 2200 });
  await demo.click(page.getByRole("button", { name: "Simple", exact: true }), { hold: 800 });
  demo.caption("Dry run: nothing is sent", { sub: "See exactly what would fire for a sample value" });
  await demo.click(page.getByRole("button", { name: /Test \(dry run\)/ }).first(), { hold: 600 });
  await demo.type(page.locator(".modal input[type=number], dialog input[type=number]").first(), "85");
  await demo.click(page.getByRole("button", { name: "Run test" }), { hold: 600 });
  await page.getByText(/Rule would (not )?fire/).first().waitFor({ timeout: 15000 });
  await demo.wait(2.6);
  await demo.click(page.getByRole("button", { name: "Close" }).last(), { hold: 800 });
}

export async function operations(demo) {
  const { page } = demo;
  await page.locator(".chart svg").first().waitFor({ timeout: 20000 });
  demo.caption("Energy from the power meter", { sub: "Active power and kWh per interval" });
  await demo.wait(1.2);
  const svg = page.locator(".chart svg").first();
  const b = await svg.boundingBox();
  for (const fx of [0.3, 0.7]) await demo.move({ x: b.x + b.width * fx, y: b.y + b.height * 0.45 }, { duration: 800 });
  await demo.scroll(520, { duration: 1100, hold: 1400 });
  demo.caption("Production: good parts, scrap, yield");
  await demo.goto("/#/production", { wait: 1200 });
  await demo.hover(".chart >> nth=0", { hold: 1600 });
  await demo.scroll(520, { duration: 1100, hold: 1600 });
}

export async function platform(demo) {
  const { page } = demo;
  await page.locator("table tbody tr").first().waitFor();
  demo.caption("Provisioned in EdgeX", { sub: "One device per machine, admin and operating state" });
  await demo.hover("table tbody tr >> nth=0", { hold: 1200 });
  await demo.scroll(520, { duration: 1100, hold: 1400 });
  demo.caption("Health checks for every service");
  await demo.goto("/#/system", { wait: 900 });
  await demo.spotlight(".grid.kpis", { label: "Pipeline health", dur: 2.4 });
  await demo.wait(1.6);
  await demo.scroll(420, { duration: 1000, hold: 1600 });
}

export async function nodered(demo) {
  const { page } = demo;
  await page.waitForFunction(() => window.RED && RED.nodes && RED.nodes.getWorkspaceOrder().length > 0, null, { timeout: 40000 });
  await demo.wait(1.0);
  demo.caption("Application logic lives in Node-RED", { sub: "Ingestion, alarms, commands and automation as flows" });
  const tabs = await page.evaluate(() => { RED.actions.invoke("core:zoom-in"); return RED.nodes.getWorkspaceOrder(); });
  for (const id of tabs.slice(0, 4)) {
    await page.evaluate((t) => {
      RED.workspaces.show(t);
      RED.view.select({ nodes: [] });
    }, id);
    await demo.hover(".red-ui-tab.active", { hold: 2000 });
  }
}

export async function access(demo) {
  const { page } = demo;
  await page.locator("table tbody tr").first().waitFor();
  demo.caption("Roles decide what each user can do", { sub: "Administrator, engineer and operator, enforced by the API" });
  await demo.hover("table tbody tr >> nth=0", { hold: 1000 });
  await demo.hover("table tbody tr >> nth=1", { hold: 1000 });
  await demo.click("button[data-key=roles]", { hold: 2200 });
  demo.caption("Every action lands in the audit log", { sub: "Append-only, with user, action and resource" });
  await demo.click("button[data-key=audit]", { hold: 900 });
  await page.locator("table tbody tr").first().waitFor({ timeout: 15000 });
  await demo.hover("table tbody tr >> nth=0", { hold: 1400 });
  await demo.hover("table tbody tr >> nth=2", { hold: 1400 });
}
