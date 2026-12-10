// FactoryOS mobile take for the vertical shorts (YouTube Shorts, TikTok, Reels).
// Same live stack as shots.mjs, recorded in a phone viewport (432x768 CSS at
// 2.5x = 1080x1920, touch). Each shot scrolls its action to the top of the
// screen so the short can show the phone UI at full width.
//   node demo/recorder/record.mjs demo --spec demo.mobile.json \
//        --shots shots.mobile.mjs --out recordings-mobile
// Before a take: tutorial/tools/reset_demo.sh, and tutorial/tools/esp32_console.py
// holding the board's serial port. The alarms shot runs last: it switches the
// simulator to the overheating profile (reset again afterwards).

import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export { setup } from "./shots.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const ESP32_CONTROL = process.env.ESP32_CONTROL || "/tmp/factoryos-esp32.keys";
const TOP = 186;   // just under the simulation banner + top bar (CSS px)

async function apiGet(demo, url) {
  return demo.page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: "same-origin" });
    return r.ok ? r.json() : null;
  }, url);
}
async function machineState(demo, id) {
  const d = await apiGet(demo, `/api/v1/machines/${id}`);
  return d && d.machine ? d.machine.state : null;
}
async function openAlarmCount(demo) {
  const d = await apiGet(demo, "/api/v1/alarms?status=open&page_size=200");
  return d ? d.alarms.length : 0;
}

/** Smooth-scroll so `target`'s top edge sits `top` CSS px below the viewport top. */
async function scrollTo(demo, target, { top = TOP, duration = 900, hold = 400 } = {}) {
  const loc = typeof target === "string" ? demo.page.locator(target).first() : target.first();
  await loc.waitFor({ timeout: 20000 });
  const b = await loc.boundingBox();
  await demo.scroll(Math.round(b.y - top), { duration, hold });
}

const controls = (page) => page.locator("section.card", { hasText: "Simulator controls" });

/** Send a simulator command and wait for the machine's actual resulting state
 *  (the tracker may still show the previous command's result). */
async function command(demo, id, name, until) {
  const { page } = demo;
  await demo.click(page.getByRole("button", { name, exact: true }), { hold: 600 });
  await demo.click(page.getByRole("button", { name: `Send ${name}` }), { hold: 300 });
  const deadline = Date.now() + 20000;
  while (!until.includes(await machineState(demo, id))) {
    if (Date.now() > deadline) throw new Error(`${id} did not reach ${until} after ${name}`);
    await demo.wait(0.3);
  }
}

// ------------------------------------------------------------ sections
export async function esp32(demo) {
  const { page } = demo;
  await page.locator(".sensor-grid .sensor").first().waitFor();
  await scrollTo(demo, page.locator("section.card", { hasText: "Operating hours" }), { duration: 700, hold: 200 });
  demo.caption("M001 is a physical ESP32");
  await demo.wait(1.4);
  demo.caption("Pressing the board's E-stop");
  await demo.wait(0.6);
  const sent = spawnSync("python3", [path.join(REPO, "tutorial/tools/esp32_key.py"), "e", "--control", ESP32_CONTROL], { encoding: "utf8" });
  if (sent.status !== 0) throw new Error(`could not reach the ESP32: ${sent.stderr || sent.stdout}`);
  const deadline = Date.now() + 15000;
  while ((await machineState(demo, "M001")) !== "ESTOP") {
    if (Date.now() > deadline) throw new Error("M001 did not report ESTOP");
    await demo.wait(0.3);
  }
  await demo.wait(2.2);
  await scrollTo(demo, controls(page), { duration: 900, hold: 300 });
  demo.caption("Reset it remotely");
  await command(demo, "M001", "Reset fault", ["STOPPED", "IDLE", "RUNNING"]);
  await demo.wait(1.2);
  await command(demo, "M001", "Start", ["RUNNING"]);
  await demo.wait(1.8);
}

export async function overview(demo) {
  const { page } = demo;
  await page.locator(".kpi .value").first().waitFor();
  await page.locator(".conn.live").waitFor({ timeout: 20000 });
  demo.caption("The whole factory on one screen");
  await demo.wait(2.0);
  await demo.scroll(330, { duration: 1100, hold: 1200 });
  demo.caption("Machines grouped by production area");
  await scrollTo(demo, page.locator("section.card", { hasText: "Machines by area" }), { duration: 1100, hold: 1800 });
}

export async function commands(demo) {
  const { page } = demo;
  await page.locator(".sensor-grid .sensor").first().waitFor();
  await scrollTo(demo, controls(page), { duration: 800, hold: 300 });
  demo.caption("Stop it from the dashboard");
  demo.caption("ACK is not completion");
  await command(demo, "M002", "Stop", ["STOPPED"]);
  await demo.wait(1.6);
  demo.caption("Start it again");
  await command(demo, "M002", "Start", ["RUNNING"]);
  await demo.wait(1.6);
}

export async function live(demo) {
  const { page } = demo;
  await page.locator("table tbody tr").first().waitFor({ timeout: 20000 });
  demo.caption("Every reading as it arrives");
  await demo.wait(2.4);
  await scrollTo(demo, "table", { duration: 900, hold: 2200 });
}

export async function automation(demo) {
  const { page } = demo;
  await page.locator("table tbody tr").first().waitFor();
  demo.caption("Automation without arbitrary code");
  await demo.wait(1.0);
  await demo.click(page.getByRole("link", { name: /Overheat protection/ }).first(), { hold: 1200 });
  await page.getByRole("button", { name: /Test \(dry run\)/ }).first().waitFor();
  await demo.wait(0.8);
  demo.caption("Dry run: nothing is sent");
  await demo.click(page.getByRole("button", { name: /Test \(dry run\)/ }).first(), { hold: 600 });
  await demo.type(page.locator(".modal input[type=number], dialog input[type=number]").first(), "85");
  await demo.click(page.getByRole("button", { name: "Run test" }), { hold: 600 });
  await page.getByText(/Rule would (not )?fire/).first().waitFor({ timeout: 15000 });
  await scrollTo(demo, page.getByText(/Rule would (not )?fire/), { top: 260, duration: 800, hold: 2600 })
    .catch(() => demo.wait(2.6));   // the dialog may hold the result without page scroll
}

export async function platform(demo) {
  const { page } = demo;
  await page.locator(".kpi .value").first().waitFor({ timeout: 20000 });
  demo.caption("Health checks for every service");
  await demo.wait(1.8);
  demo.caption("EdgeX services");
  await scrollTo(demo, page.locator("section.card", { hasText: "edgex-core-data" }).last(), { duration: 1200, hold: 2600 });
}

export async function alarms(demo) {
  const { page } = demo;
  const scenario = page.locator("section[aria-label='Simulator scenario']");
  await scrollTo(demo, scenario, { duration: 0, hold: 300 });
  demo.caption("Trigger a scenario: overheating");
  const picker = page.getByRole("combobox", { name: "Simulator profile" });
  await demo.click(picker, { hold: 300 });
  await picker.selectOption("overheating");
  await demo.wait(0.6);
  await demo.click(scenario.locator(".btn.primary"), { hold: 500 });
  await demo.click(page.getByRole("button", { name: "Switch profile" }), { hold: 900 });
  demo.caption("Temperatures climb past their limits");
  await demo.skipUntil(async () => (await openAlarmCount(demo)) >= 2, { timeout: 240, label: "alarms open" });
  await demo.goto("/#/alarms", { wait: 1200 });
  await page.locator("table tbody tr").first().waitFor({ timeout: 15000 });
  await scrollTo(demo, page.locator("section.card", { hasText: "Open alarms" }), { duration: 700, hold: 400 });
  demo.caption("Acknowledge, then resolve");
  await demo.wait(0.8);
  await demo.click(page.getByRole("button", { name: "Acknowledge" }).first(), { hold: 800 });
  const confirm = page.locator("dialog .btn.primary, .modal .btn.primary").first();
  if (await confirm.isVisible().catch(() => false)) await demo.click(confirm, { hold: 1000 });
  await demo.wait(2.0);
}
