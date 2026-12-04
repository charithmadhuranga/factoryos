#!/usr/bin/env python3
"""Run FactoryOS demonstration scenarios against a running stack.

Every step goes through the authenticated FactoryOS API, exactly like the
dashboard: the script never publishes to MQTT or touches the database, so the
scenarios exercise the real path simulator → MQTT → EdgeX → Node-RED → API.
All effects are confined to the simulator.

    python3 scripts/demo.py list
    python3 scripts/demo.py overheating
    python3 scripts/demo.py tour
"""

from __future__ import annotations

import argparse
import http.cookiejar
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEMO_RULE_PREFIX = "[demo] "


def load_env() -> dict[str, str]:
    env: dict[str, str] = {}
    path = ROOT / ".env"
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                env[key.strip()] = value.strip()
    env.update({k: v for k, v in os.environ.items() if k.startswith(("FACTORYOS_", "HTTP_"))})
    return env


class ApiError(RuntimeError):
    def __init__(self, status: int, body: dict | None):
        error = (body or {}).get("error") or {}
        super().__init__(f"HTTP {status} {error.get('code', '')}: {error.get('message', '')}".strip())
        self.status = status
        self.code = error.get("code")
        self.details = error.get("details")


class Client:
    def __init__(self, base_url: str):
        self.base = base_url.rstrip("/")
        self.csrf: str | None = None
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def request(self, method: str, path: str, body: dict | None = None, params: dict | None = None) -> dict:
        url = f"{self.base}/api/v1{path}"
        if params:
            url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Accept": "application/json", "Origin": self.base}
        if data is not None:
            headers["Content-Type"] = "application/json"
        if method != "GET" and self.csrf:
            headers["X-CSRF-Token"] = self.csrf
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self.opener.open(req, timeout=20) as response:
                raw = response.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as error:
            try:
                payload = json.loads(error.read() or b"{}")
            except json.JSONDecodeError:
                payload = None
            raise ApiError(error.code, payload) from None

    def get(self, path, params=None):
        return self.request("GET", path, params=params)

    def post(self, path, body=None):
        return self.request("POST", path, body or {})

    def login(self, username: str, password: str) -> dict:
        result = self.post("/auth/login", {"username": username, "password": password})
        self.csrf = result["csrf_token"]
        return result["user"]



# ---------------------------------------------------------------- output
def step(text: str) -> None:
    print(f"\n\033[1;36m▶ {text}\033[0m", flush=True)


def info(text: str) -> None:
    print(f"  {text}", flush=True)


def ok(text: str) -> None:
    print(f"  \033[32m✓ {text}\033[0m", flush=True)


def warn(text: str) -> None:
    print(f"  \033[33m! {text}\033[0m", flush=True)


def wait_for(description: str, predicate, timeout: float, interval: float = 3.0):
    info(f"waiting up to {int(timeout)} s for {description}…")
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            result = predicate()
            if result:
                return result
        except ApiError as error:
            last_error = error
        time.sleep(interval)
    raise TimeoutError(f"Timed out waiting for {description}" + (f" (last error: {last_error})" if last_error else ""))


# ---------------------------------------------------------------- helpers
def set_profile(api: Client, profile: str) -> None:
    result = api.post("/simulator/profile", {"profile": profile, "confirm": True})
    command = result["command"]
    info(f"profile command {command['command_id'][:8]} accepted (status {command['status']})")

    def completed():
        current = api.get(f"/commands/{command['command_id']}")["command"]
        return current if current["status"] in ("COMPLETED", "FAILED", "TIMED_OUT") else None

    final = wait_for(f"the simulator to confirm profile {profile}", completed, 30, 1)
    if final["status"] == "COMPLETED":
        ok(f"simulator confirmed profile '{profile}'")
    else:
        warn(f"profile command ended {final['status']} ({final.get('reason_code')}) — outcome not confirmed")


def open_alarms(api: Client, **filters) -> list[dict]:
    return api.get("/alarms", {"status": "open", "page_size": 200, **filters})["alarms"]


def machine_command(api: Client, machine_id: str, action: str) -> dict:
    result = api.post(f"/machines/{machine_id}/commands", {"action": action, "confirm": True})
    command = result["command"]
    info(f"{action} → {machine_id}: accepted (202), command {command['command_id'][:8]}")

    def finished():
        current = api.get(f"/commands/{command['command_id']}")["command"]
        if current["status"] == "ACKNOWLEDGED":
            info("  simulator ACK received (accepted, not yet completed)")
        return current if current["status"] in ("COMPLETED", "FAILED", "TIMED_OUT") else None

    final = wait_for(f"{action} result", finished, 30, 1)
    label = {"COMPLETED": ok, "FAILED": warn, "TIMED_OUT": warn}[final["status"]]
    label(f"{action} {final['status']}" + (f" → state {final['result_machine_state']}" if final.get("result_machine_state") else "") + (f" ({final['reason_code']})" if final.get("reason_code") else ""))
    return final


def wait_for_data(api: Client) -> None:
    def ready():
        overview = api.get("/overview")
        return overview if overview["machines"]["online"] > 0 else None

    overview = wait_for("live telemetry from the simulator through EdgeX", ready, 180, 5)
    ok(f"{overview['machines']['online']} of {overview['machines']['total']} machines reporting current data")


# ---------------------------------------------------------------- scenarios
def scenario_status(api: Client, env) -> None:
    step("Platform status")
    overview = api.get("/overview")
    m = overview["machines"]
    info(f"machines: {m['online']}/{m['total']} online, {m['running']} running, {m['stale']} stale")
    a = overview["alarms"]["open_by_severity"]
    info(f"open alarms: {a['CRITICAL']} critical, {a['WARNING']} warning, {a['INFO']} info")
    p = overview["production_today"]
    info(f"production today: {p['units']} parts ({p['good']} good)" if p else "production today: no data yet")
    e = overview["energy_today"]
    info(f"energy today: {e['kwh']} kWh" if e else "energy today: no data yet")
    sim = api.get("/simulator")
    info(f"simulator profile: {sim['current'] or 'mixed'}")
    try:
        health = api.get("/system/health")
        bad = [c for c in health["components"] if c["status"] != "HEALTHY"]
        info(f"health: {len(health['components']) - len(bad)}/{len(health['components'])} components healthy")
        for component in bad:
            warn(f"{component['component']}: {component['status']} — {component['reason']}")
    except ApiError as error:
        warn(f"health unavailable: {error}")


def scenario_overheating(api: Client, env) -> None:
    step("Overheating: temperatures climb past alarm thresholds")
    wait_for_data(api)
    set_profile(api, "overheating")
    alarm = wait_for("a temperature alarm", lambda: next((a for a in open_alarms(api, type="THRESHOLD") if a["sensor_name"] == "temperature"), None), 240, 5)
    ok(f"{alarm['severity']} alarm on {alarm['machine_id']}: {alarm['message']}")
    if alarm["status"] == "ACTIVE":
        api.post(f"/alarms/{alarm['alarm_id']}/acknowledge", {"note": "Demo: cooling check requested"})
        ok("alarm acknowledged (stays open until the temperature recovers)")
    step("Recovery: back to normal; threshold alarms resolve on their own once values recover")
    set_profile(api, "normal")
    info("Watch the Alarms page — resolution happens after values cross back past the hysteresis band.")


def scenario_vibration(api: Client, env) -> None:
    step("Vibration fault: rising vibration trips machines to FAULT")
    wait_for_data(api)
    set_profile(api, "vibration_fault")
    trip_sec = 120
    fault = wait_for("a machine to trip to FAULT", lambda: next((m for m in api.get("/machines")["machines"] if m["state"] == "FAULT"), None), trip_sec + 120, 5)
    ok(f"{fault['machine_id']} ({fault['name']}) is in FAULT")
    alarms = open_alarms(api, type="MACHINE_FAULT")
    if alarms:
        ok(f"MACHINE_FAULT alarm: {alarms[0]['message']}")
    step("Operator response: back to normal, then RESET_FAULT and START")
    set_profile(api, "normal")
    machine_command(api, fault["machine_id"], "RESET_FAULT")
    machine_command(api, fault["machine_id"], "START")
    order = api.post("/maintenance", {
        "machine_id": fault["machine_id"],
        "maintenance_type": "CORRECTIVE",
        "summary": "Inspect bearings after vibration trip",
        "notes": "Opened by scripts/demo.py after a simulated vibration fault.",
    })
    record = order.get("record", order)
    ok(f"corrective work order #{record.get('id', '?')} opened for {fault['machine_id']} (Maintenance page)")


def scenario_sensor(api: Client, env) -> None:
    step("Sensor disconnection: readings arrive with BAD quality")
    wait_for_data(api)
    set_profile(api, "sensor_disconnection")
    alarm = wait_for("a BAD_QUALITY alarm", lambda: next(iter(open_alarms(api, type="BAD_QUALITY")), None), 90, 4)
    ok(f"{alarm['machine_id']}: {alarm['message']}")
    info("BAD readings are stored with their quality and excluded from analytics by default.")
    set_profile(api, "normal")


def scenario_estop(api: Client, env) -> None:
    step("Emergency shutdown: every machine goes to ESTOP")
    wait_for_data(api)
    set_profile(api, "emergency_shutdown")
    wait_for("machines to report ESTOP", lambda: sum(1 for m in api.get("/machines")["machines"] if m["state"] == "ESTOP") >= 3, 60, 3)
    ok("machines report ESTOP; fault alarms are open")
    step("Restart: normal profile, reset and start M001")
    set_profile(api, "normal")
    machine_command(api, "M001", "RESET_FAULT")
    machine_command(api, "M001", "START")


def scenario_commands(api: Client, env) -> None:
    step("Command lifecycle: persisted → published → ACK → COMPLETED")
    wait_for_data(api)
    machine_command(api, "M003", "STOP")
    machine_command(api, "M003", "START")
    try:
        machine_command(api, "M003", "RESET_FAULT")
    except ApiError as error:
        warn(f"RESET_FAULT on a running machine: {error}")


def demo_rule(catalog_machine: str) -> dict:
    return {
        "schema_version": 1,
        "nodes": [
            {"id": "trigger", "type": "trigger", "kind": "telemetry", "config": {"machine_ids": [catalog_machine], "sensor": "temperature"}, "position": {"x": 60, "y": 80}},
            {"id": "condition1", "type": "condition", "config": {"field": "value", "operator": "gt", "value": 78}, "position": {"x": 290, "y": 80}},
            {"id": "delay1", "type": "delay", "config": {"mode": "duration", "seconds": 10}, "position": {"x": 520, "y": 80}},
            {"id": "action1", "type": "action", "kind": "create_notification", "config": {"severity": "WARNING", "title": "Overheating — stopping machine", "message": "Demo rule stopped the machine to protect it."}, "position": {"x": 750, "y": 30}},
            {"id": "action2", "type": "action", "kind": "machine_command", "config": {"action": "STOP", "target": "trigger"}, "position": {"x": 750, "y": 140}},
        ],
        "edges": [
            {"from": "trigger", "to": "condition1"},
            {"from": "condition1", "to": "delay1"},
            {"from": "delay1", "to": "action1"},
            {"from": "delay1", "to": "action2"},
        ],
        "settings": {"cooldown_sec": 300},
    }


def scenario_automation(api: Client, env) -> None:
    step("Automation: a rule notifies and stops an overheating machine")
    wait_for_data(api)
    definition = demo_rule("M001")
    validation = api.post("/automation/validate", {"definition": definition})
    info(f"server validation: {'valid' if validation['valid'] else validation['errors']}")
    info(f"summary: {validation['summary']}")
    # Re-running the scenario replaces earlier demo rules instead of piling up copies.
    previous = [r for r in api.get("/automation/rules", {"status": ""})["rules"]
                if r["name"].startswith(DEMO_RULE_PREFIX) and r["status"] != "ARCHIVED"]
    for old_rule in previous:
        api.post(f"/automation/rules/{old_rule['rule_id']}/archive", {})
    if previous:
        info(f"archived {len(previous)} earlier demo rule(s)")
    created = api.post("/automation/rules", {"name": f"{DEMO_RULE_PREFIX}Overheat protection M001", "description": "Created by scripts/demo.py", "definition": definition, "editor_mode": "SIMPLE"})
    rule = created["rule"]
    ok(f"draft rule created (v{rule['current_version']})")
    dry = api.post(f"/automation/rules/{rule['rule_id']}/dry-run", {"sample": {"kind": "telemetry", "machine_id": "M001", "sensor": "temperature", "value": 85}})
    ok(f"dry run with 85 °C: matched={dry['matched']}, would execute {[a['kind'] for a in dry['would_execute']]} — side effects: {dry['side_effects']}")
    try:
        api.post(f"/automation/rules/{rule['rule_id']}/publish", {"version": rule["current_version"]})
    except ApiError as error:
        if error.status != 428:
            raise
        ok("publish refused until the simulator-only command scope is confirmed (HTTP 428)")
    api.post(f"/automation/rules/{rule['rule_id']}/publish", {"version": rule["current_version"], "confirm_simulator_commands": True})
    ok("rule published and enabled")
    set_profile(api, "overheating")

    def executed():
        runs = api.get(f"/automation/rules/{rule['rule_id']}/executions")["executions"]
        return next((r for r in runs if r["status"] in ("SUCCEEDED", "FAILED", "TIMED_OUT")), None)

    run = wait_for("the rule to fire", executed, 300, 5)
    (ok if run["status"] == "SUCCEEDED" else warn)(f"execution {run['status']}: {(run.get('result_json') or {}).get('summary', '')}")
    notes = api.get("/notifications")["notifications"]
    if notes:
        ok(f"notification: {notes[0]['title']}")
    set_profile(api, "normal")
    api.post(f"/automation/rules/{rule['rule_id']}/disable")
    ok("demo rule disabled; start M001 again from the Machines page or `make demo-reset`")


def scenario_rbac(api: Client, env) -> None:
    step("Role-based access: the API enforces permissions, not the UI")
    password = env.get("FACTORYOS_OPERATOR_PASSWORD")
    if not password or env.get("FACTORYOS_SEED_DEMO_USERS") != "true":
        warn("demo users are disabled (FACTORYOS_SEED_DEMO_USERS=false); skipping")
        return
    operator = Client(api.base)
    user = operator.login("operator", password)
    ok(f"signed in as operator ({len(user['permissions'])} permissions)")
    for label, call in [
        ("change the simulator profile", lambda: operator.post("/simulator/profile", {"profile": "normal", "confirm": True})),
        ("read historical analytics", lambda: operator.get("/telemetry/history", {"machine_id": "M001", "sensor": "temperature"})),
        ("create an automation rule", lambda: operator.post("/automation/rules", {"name": "x", "definition": demo_rule("M001")})),
        ("list users", lambda: operator.get("/users")),
    ]:
        try:
            call()
            warn(f"operator could {label} — unexpected")
        except ApiError as error:
            ok(f"operator cannot {label}: HTTP {error.status} {error.code}")
    final = machine_command(operator, "M002", "STOP")
    if final["status"] == "COMPLETED":
        machine_command(operator, "M002", "START")


def scenario_reset(api: Client, env) -> None:
    step("Reset the demonstration to a clean running state")
    set_profile(api, "normal")
    for rule in api.get("/automation/rules")["rules"]:
        if rule["name"].startswith(DEMO_RULE_PREFIX) and rule["status"] in ("ENABLED", "PAUSED"):
            api.post(f"/automation/rules/{rule['rule_id']}/disable")
            ok(f"disabled {rule['name']}")
    for machine in api.get("/machines")["machines"]:
        if machine["state"] in ("FAULT", "ESTOP"):
            machine_command(api, machine["machine_id"], "RESET_FAULT")
        if machine["state"] != "RUNNING":
            try:
                machine_command(api, machine["machine_id"], "START")
            except ApiError as error:
                warn(f"{machine['machine_id']}: {error}")
    ok("simulator back to normal; open alarms resolve as values recover")


SCENARIOS = {
    "status": (scenario_status, "Show machines, alarms, production, energy, and health"),
    "commands": (scenario_commands, "STOP/START with ACK vs completion tracking"),
    "overheating": (scenario_overheating, "Temperature alarms open, are acknowledged, then recover"),
    "vibration": (scenario_vibration, "Vibration trip → FAULT → RESET_FAULT → START"),
    "sensor": (scenario_sensor, "BAD-quality data raises data-quality alarms"),
    "estop": (scenario_estop, "Factory-wide emergency stop and restart"),
    "automation": (scenario_automation, "Create, dry-run, confirm, publish, and observe a rule"),
    "rbac": (scenario_rbac, "Operator permissions enforced by the API"),
    "reset": (scenario_reset, "Return to normal and restart stopped machines"),
}
TOUR = ["status", "commands", "overheating", "automation", "vibration", "rbac", "reset", "status"]


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("scenario", choices=[*SCENARIOS, "tour", "list"], help="scenario to run")
    parser.add_argument("--url", default=None, help="dashboard URL (default http://127.0.0.1:$HTTP_PORT)")
    args = parser.parse_args(argv)
    if args.scenario == "list":
        for name, (_, text) in SCENARIOS.items():
            print(f"  {name:<12} {text}")
        print(f"  {'tour':<12} Runs: {' → '.join(TOUR)}")
        return 0
    env = load_env()
    base = args.url or f"http://127.0.0.1:{env.get('HTTP_PORT', '8080')}"
    username = env.get("FACTORYOS_ADMIN_USERNAME", "admin")
    password = env.get("FACTORYOS_ADMIN_PASSWORD")
    if not password:
        print("FACTORYOS_ADMIN_PASSWORD is not set in .env. Run: make bootstrap-upgrade", file=sys.stderr)
        return 1
    api = Client(base)
    try:
        user = api.login(username, password)
    except (ApiError, urllib.error.URLError) as error:
        print(f"Cannot sign in at {base}: {error}. Is the stack up (make demo)?", file=sys.stderr)
        return 1
    print(f"Signed in to {base} as {user['username']} ({user['role']}). All effects are simulated.")
    names = TOUR if args.scenario == "tour" else [args.scenario]
    try:
        for name in names:
            SCENARIOS[name][0](api, env)
    except (TimeoutError, ApiError) as error:
        print(f"\n\033[31m✖ {error}\033[0m", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nInterrupted. Run `make demo-reset` to return to normal.", file=sys.stderr)
        return 130
    print("\nDone. Open the dashboard to see the results.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
