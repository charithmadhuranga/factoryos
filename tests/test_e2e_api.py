"""End-to-end tests against a running stack (make demo, then make e2e).

These exercise the real path simulator → MQTT → EdgeX → Node-RED → API through
Nginx, using only the public HTTP API. They change simulator state (commands,
profiles) but never real equipment.
"""

import importlib.util
import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
RUN = os.environ.get("FACTORYOS_RUN_E2E") == "1"
pytestmark = [pytest.mark.integration, pytest.mark.skipif(not RUN, reason="set FACTORYOS_RUN_E2E=1 against a running stack (make e2e)")]

SPEC = importlib.util.spec_from_file_location("factoryos_demo", ROOT / "scripts" / "demo.py")
demo = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(demo)
ENV = demo.load_env()
BASE = os.environ.get("FACTORYOS_E2E_URL", f"http://127.0.0.1:{ENV.get('HTTP_PORT', '8080')}")


def raw(method, path, body=None, headers=None):
    request = urllib.request.Request(BASE + path, data=json.dumps(body).encode() if body is not None else None, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read() or b"{}")


@pytest.fixture(scope="module")
def admin():
    client = demo.Client(BASE)
    client.login(ENV.get("FACTORYOS_ADMIN_USERNAME", "admin"), ENV["FACTORYOS_ADMIN_PASSWORD"])
    demo.wait_for("live telemetry", lambda: client.get("/overview")["machines"]["online"] > 0, 180, 5)
    return client


@pytest.fixture(scope="module")
def operator():
    if ENV.get("FACTORYOS_SEED_DEMO_USERS") != "true":
        pytest.skip("demo users disabled")
    client = demo.Client(BASE)
    client.login("operator", ENV["FACTORYOS_OPERATOR_PASSWORD"])
    return client


def test_health_is_public_and_everything_else_requires_a_session():
    assert raw("GET", "/api/v1/health/live")[0] == 200
    status, body = raw("GET", "/api/v1/health/ready")
    assert status == 200 and body["status"] == "ready"
    for path in ("/api/v1/overview", "/api/v1/machines", "/api/v1/stream", "/api/v1/users"):
        status, body = raw("GET", path)
        assert status == 401, path
        assert body["error"]["code"] == "UNAUTHENTICATED"


def test_login_failures_are_explicit_and_cross_origin_logins_are_refused():
    status, body = raw("POST", "/api/v1/auth/login", {"username": "admin", "password": "wrong-password-123"}, {"Content-Type": "application/json"})
    assert status == 401 and body["error"]["code"] == "INVALID_CREDENTIALS"
    status, body = raw("POST", "/api/v1/auth/login", {"username": "admin", "password": "x"}, {"Content-Type": "application/json", "Origin": "https://evil.example"})
    assert status == 403 and body["error"]["code"] == "CSRF_REJECTED"


def test_mutations_require_the_csrf_token(admin):
    token = admin.csrf
    admin.csrf = None
    try:
        with pytest.raises(demo.ApiError) as error:
            admin.post("/simulator/profile", {"profile": "normal", "confirm": True})
        assert error.value.status == 403 and error.value.code == "CSRF_REJECTED"
    finally:
        admin.csrf = token


def test_telemetry_flows_through_edgex_with_quality_and_source_identity(admin):
    rows = admin.get("/telemetry/latest", {"machine_id": "M001", "limit": 20})["rows"]
    assert rows, "no recent telemetry for M001"
    for row in rows:
        assert row["quality"] in ("GOOD", "BAD", "UNCERTAIN")
        assert row["source_event_id"]
        assert row["time"].endswith("Z")
    machines = admin.get("/machines")["machines"]
    assert len(machines) == 10
    assert all(m["device_id"] and m["edgex_device_name"] for m in machines)
    history = admin.get("/telemetry/history", {"machine_id": "M001", "sensor": "temperature", "interval": "1m"})
    assert history["timezone"] == "UTC" and history["limits"]["critical_high"] == 90


def test_operator_permissions_are_enforced_by_the_api(operator):
    for call in (
        lambda: operator.post("/simulator/profile", {"profile": "normal", "confirm": True}),
        lambda: operator.get("/telemetry/history", {"machine_id": "M001", "sensor": "temperature"}),
        lambda: operator.get("/users"),
        lambda: operator.get("/system/health"),
    ):
        with pytest.raises(demo.ApiError) as error:
            call()
        assert error.value.status == 403 and error.value.code == "PERMISSION_DENIED"


def test_command_lifecycle_distinguishes_ack_from_completion(admin):
    with pytest.raises(demo.ApiError) as error:
        admin.post("/machines/M004/commands", {"action": "STOP"})
    assert error.value.status == 400, "commands require explicit confirmation"
    stopped = demo.machine_command(admin, "M004", "STOP")
    assert stopped["status"] == "COMPLETED"
    assert stopped["acknowledged_at"] and stopped["completed_at"]
    assert stopped["result_machine_state"] == "STOPPED"
    detail = admin.get(f"/commands/{stopped['command_id']}")
    assert [r["status"] for r in detail["results"]][:2] == ["ACK", "COMPLETED"]
    started = demo.machine_command(admin, "M004", "START")
    assert started["status"] == "COMPLETED" and started["result_machine_state"] == "RUNNING"


def test_threshold_changes_are_validated_and_audited(admin):
    sensors = admin.get("/alarm-config", {"machine_id": "M001"})["sensors"]
    temperature = next(s for s in sensors if s["sensor_name"] == "temperature")
    with pytest.raises(demo.ApiError) as error:
        admin.request("PUT", f"/alarm-config/{temperature['sensor_id']}", {**temperature, "warning_high": 95, "critical_high": 90})
    assert error.value.status == 400 and "ordered" in str(error.value)
    body = {k: temperature[k] for k in ("critical_low", "warning_low", "warning_high", "critical_high", "hysteresis", "cooldown_sec", "enabled")}
    admin.request("PUT", f"/alarm-config/{temperature['sensor_id']}", body)
    audit = admin.get("/audit", {"action": "alarm.threshold_changed"})["entries"]
    assert audit and audit[0]["resource_id"] == temperature["sensor_id"]


def test_automation_validation_dry_run_and_confirmed_publish(admin):
    broken = demo.demo_rule("M001")
    broken["edges"] = broken["edges"][:1]
    validation = admin.post("/automation/validate", {"definition": broken})
    assert not validation["valid"] and any(e.get("node_id") for e in validation["errors"])

    definition = demo.demo_rule("M001")
    rule = admin.post("/automation/rules", {"name": "[e2e] overheat", "definition": definition})["rule"]
    before = admin.get(f"/automation/rules/{rule['rule_id']}/executions")["executions"]
    dry = admin.post(f"/automation/rules/{rule['rule_id']}/dry-run", {"sample": {"kind": "telemetry", "machine_id": "M001", "sensor": "temperature", "value": 85}})
    assert dry["dry_run"] is True and dry["side_effects"] == "none"
    assert dry["matched"] is True
    assert {a["kind"] for a in dry["would_execute"]} == {"create_notification", "machine_command"}
    assert admin.get(f"/automation/rules/{rule['rule_id']}/executions")["executions"] == before, "dry runs never execute"

    with pytest.raises(demo.ApiError) as error:
        admin.post(f"/automation/rules/{rule['rule_id']}/publish", {"version": 1})
    assert error.value.status == 428
    published = admin.post(f"/automation/rules/{rule['rule_id']}/publish", {"version": 1, "confirm_simulator_commands": True})["rule"]
    assert published["status"] == "ENABLED" and published["published_version"] == 1

    with pytest.raises(demo.ApiError) as error:
        admin.request("PUT", f"/automation/rules/{rule['rule_id']}", {"name": "[e2e] overheat", "definition": definition, "base_version": 99})
    assert error.value.code == "VERSION_CONFLICT"

    admin.post(f"/automation/rules/{rule['rule_id']}/disable")
    admin.post(f"/automation/rules/{rule['rule_id']}/archive")


def test_system_health_reports_the_edgex_path(admin):
    components = {c["component"]: c for c in admin.get("/system/health")["components"]}
    for name in ("timescaledb", "mosquitto", "normalized-export", "edgex-core-metadata", "edgex-device-mqtt", "simulator"):
        assert components[name]["status"] in ("HEALTHY", "DEGRADED"), (name, components[name])


@pytest.mark.skipif(os.environ.get("FACTORYOS_RUN_RESTORE_TEST") != "1", reason="destructive: set FACTORYOS_RUN_RESTORE_TEST=1")
def test_backup_and_restore_round_trip(admin, tmp_path):
    marker = admin.post("/maintenance", {"machine_id": "M005", "maintenance_type": "INSPECTION", "summary": f"restore marker {time.time()}"})["record"]
    subprocess.run([str(ROOT / "scripts/backup.sh"), str(tmp_path)], cwd=ROOT, check=True, timeout=300)
    dump = next(tmp_path.glob("factoryos-*.dump"))
    admin.request("PATCH", f"/maintenance/{marker['id']}", {"summary": "changed after backup"})
    subprocess.run([str(ROOT / "scripts/restore.sh"), str(dump)], cwd=ROOT, check=True, timeout=600, env={**os.environ, "CONFIRM": "yes"})
    client = demo.Client(BASE)
    client.login(ENV.get("FACTORYOS_ADMIN_USERNAME", "admin"), ENV["FACTORYOS_ADMIN_PASSWORD"])
    records = client.get("/maintenance", {"machine_id": "M005"})["records"]
    assert any(r["id"] == marker["id"] and r["summary"] == marker["summary"] for r in records)
