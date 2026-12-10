"""ESP32 device simulator: platform integration and firmware contract tests.

The firmware's own logic is unit-tested on the host with PlatformIO
(make esp32-test). Here we check the platform side (simulator hand-over,
broker listener and ACL, compose overlay, config generation) and validate the
firmware's messages against contracts/v1 when PlatformIO is available.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import stat
import subprocess
from pathlib import Path

import pytest
import yaml

from factoryos_simulator.config import (
    ConfigurationError,
    load_factory_config,
    parse_machine_exclusions,
)
from factoryos_simulator.model import FactorySimulator
from factoryos_simulator.state_store import SimulatorStateStore


ROOT = Path(__file__).resolve().parents[1]
EXAMPLE = ROOT / "examples" / "esp32-factoryos-node"
CONFIG = ROOT / "simulator" / "config"
CONTRACT_FILES = {
    "telemetry": "telemetry.schema.json",
    "heartbeat": "heartbeat.schema.json",
    "machine-state": "machine-state.schema.json",
    "command-result": "command-result.schema.json",
}


@pytest.fixture
def factory_config():
    return load_factory_config(CONFIG / "factory.yaml", CONFIG / "machines.yaml")


@pytest.fixture
def generator():
    spec = importlib.util.spec_from_file_location("generate_config", EXAMPLE / "scripts" / "generate_config.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ------------------------------------------------------- simulator hand-over


def test_machine_exclusions_parse_and_reject_unknown_ids(factory_config):
    machines = factory_config.machines
    assert parse_machine_exclusions(None, machines) == frozenset()
    assert parse_machine_exclusions(" ", machines) == frozenset()
    assert parse_machine_exclusions("M001, M006", machines) == {"M001", "M006"}
    with pytest.raises(ConfigurationError, match="M099"):
        parse_machine_exclusions("M001,M099", machines)


def test_excluded_machine_state_is_kept_but_not_restored(tmp_path, factory_config):
    store = SimulatorStateStore(tmp_path / "state.sqlite3")
    everything = FactorySimulator(factory_config.machines, seed=1)
    for _ in range(5):
        everything.tick(2.0)
    store.save(everything)

    excluded = frozenset({"M001"})
    remaining = FactorySimulator(
        tuple(m for m in factory_config.machines if m.machine_id not in excluded), seed=1
    )
    store.restore(remaining, ignore=excluded)  # would raise on an unconfigured machine
    assert "M001" not in remaining.machines
    assert store.snapshot_count() == len(factory_config.machines), "handed-over state stays stored"


# ------------------------------------------------------- broker and overlay


def test_device_listener_only_accepts_the_device_account():
    config = (ROOT / "mosquitto/config/mosquitto-devices.conf").read_text()
    assert "per_listener_settings true" in config
    blocks = config.split("listener ")
    internal = next(block for block in blocks if block.startswith("1883"))
    device = next(block for block in blocks if block.startswith("1884"))
    assert "password_file /mosquitto/data/passwords" in internal
    assert "acl_file /mosquitto/config/aclfile\n" in internal
    assert "allow_anonymous false" in internal and "allow_anonymous false" in device
    assert "password_file /mosquitto/data/device-passwords" in device
    assert "acl_file /mosquitto/config/aclfile-devices" in device

    rules = [
        line.split()
        for line in (ROOT / "mosquitto/config/aclfile-devices").read_text().splitlines()
        if line.strip() and not line.startswith("#")
    ]
    assert rules[0] == ["user", "factoryos_device"]
    assert all(rule[0] == "topic" for rule in rules[1:]), "one account only"
    writes = {rule[2] for rule in rules[1:] if rule[1] == "write"}
    reads = {rule[2] for rule in rules[1:] if rule[1] == "read"}
    assert writes == {
        "factory/simulator/machine/+/telemetry",
        "factory/machines/+/state",
        "factory/system/heartbeat/esp32/+",
    }
    assert reads == {"factory/machines/+/command", "factory/simulator/profile"}
    # Never the normalized, alarm, health, command-publish, or EdgeX topics.
    for topic in writes | reads:
        assert not topic.startswith(("factory/telemetry", "factory/alarms", "factory/edgex", "factory/system/health"))

    entrypoint = (ROOT / "mosquitto/config/entrypoint.sh").read_text()
    assert 'mosquitto_passwd -c -b "${device_file}.new" factoryos_device' in entrypoint
    assert "MQTT_DEVICE_LISTENER:-false" in entrypoint, "device listener is opt-in"


def test_esp32_overlay_publishes_only_the_device_listener_and_hands_machines_over():
    overlay = yaml.safe_load((ROOT / "compose.esp32.yaml").read_text())
    services = overlay["services"]
    assert set(services) == {"mosquitto", "simulator"}
    assert services["mosquitto"]["ports"] == ["${ESP32_MQTT_BIND:-0.0.0.0}:${ESP32_MQTT_PORT:-1884}:1884"]
    assert services["mosquitto"]["environment"]["MQTT_DEVICE_LISTENER"] == "true"
    assert set(services["mosquitto"]["networks"]) == {"backend", "devices"}
    assert services["simulator"]["environment"]["SIMULATOR_EXCLUDE_MACHINES"] == "${ESP32_MACHINES:-M001}"
    assert not overlay["networks"]["devices"], "devices network must not be internal"

    base = yaml.safe_load((ROOT / "compose.yaml").read_text())
    assert "ports" not in base["services"]["mosquitto"], "no broker port without the overlay"
    assert base["services"]["simulator"]["environment"]["SIMULATOR_EXCLUDE_MACHINES"] == (
        "${SIMULATOR_EXCLUDE_MACHINES:-}"
    )


def test_device_password_is_generated_but_not_required(tmp_path):
    spec = importlib.util.spec_from_file_location("bootstrap_env", ROOT / "scripts" / "bootstrap-env.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert "MQTT_DEVICE_PASSWORD" in module.TOKEN_KEYS
    assert "MQTT_DEVICE_PASSWORD" not in module.REQUIRED_KEYS
    template = (ROOT / ".env.example").read_text()
    for key in ("MQTT_DEVICE_PASSWORD=", "ESP32_MACHINES=M001", "ESP32_WIFI_SSID=", "ESP32_WIFI_PASSWORD="):
        assert f"\n{key}" in template


# ------------------------------------------------------- config generation


def write_env(path: Path, **values: str) -> Path:
    path.write_text("".join(f"{key}={value}\n" for key, value in values.items()), encoding="utf-8")
    return path


@pytest.fixture
def clean_environment(monkeypatch):
    for key in list(os.environ):
        if key.startswith("ESP32_") or key in ("MQTT_DEVICE_PASSWORD", "SIMULATOR_INTERVAL_MS"):
            monkeypatch.delenv(key, raising=False)


def test_generator_copies_machine_definitions_from_the_registry(tmp_path, generator, clean_environment):
    env = write_env(tmp_path / ".env", ESP32_MACHINES="M001,M006", ESP32_MQTT_HOST="192.168.1.20")
    assert generator.main(["--env-file", str(env), "--out-dir", str(tmp_path)]) == 0
    header = (tmp_path / "device_config.h").read_text()
    machines = {m["machine_id"]: m for m in yaml.safe_load((CONFIG / "machines.yaml").read_text())["machines"]}
    for machine_id in ("M001", "M006"):
        machine = machines[machine_id]
        assert f'"{machine_id}", "{machine["device_id"]}", "{machine["name"]}"' in header
        for sensor in machine["sensors"]:
            assert f'{{"{sensor["name"]}", "{sensor["unit"]}", {float(sensor["nominal"])!r}' in header
    assert "{true, 12.0, 0.02}" in header, "M006 production settings"
    assert "static const size_t kMachineCount = 2;" in header
    assert "M002" not in header


def test_generator_writes_private_escaped_secrets_and_never_prints_them(tmp_path, generator, clean_environment, capsys):
    env = write_env(
        tmp_path / ".env",
        ESP32_WIFI_SSID='Lab "5G" \\ net',
        ESP32_WIFI_PASSWORD="wifi-secret-value",
        MQTT_DEVICE_PASSWORD="device-secret-value",
        ESP32_MQTT_HOST="10.0.0.5",
    )
    assert generator.main(["--env-file", str(env), "--out-dir", str(tmp_path), "--require-wifi"]) == 0
    secrets_file = tmp_path / "device_secrets.h"
    assert stat.S_IMODE(secrets_file.stat().st_mode) == 0o600
    text = secrets_file.read_text()
    assert r'kWifiSsid = "Lab \"5G\" \\ net";' in text
    assert 'kMqttUsername = "factoryos_device";' in text
    assert "kMqttPort = 1884;" in text
    output = capsys.readouterr()
    for secret in ("wifi-secret-value", "device-secret-value"):
        assert secret not in output.out + output.err


@pytest.mark.parametrize(
    ("values", "arguments", "message"),
    [
        ({"ESP32_MACHINES": "M099"}, [], "Unknown machine"),
        ({"ESP32_MACHINES": "M001,M002,M003,M004,M005"}, [], "at most 4"),
        ({"ESP32_MACHINES": "M001,M001"}, [], "twice"),
        ({"ESP32_MQTT_HOST": "10.0.0.5"}, ["--require-wifi"], "ESP32_WIFI_SSID"),
        ({"ESP32_WIFI_SSID": "lab", "ESP32_MQTT_HOST": "10.0.0.5"}, ["--require-wifi"], "MQTT_DEVICE_PASSWORD"),
        ({"SIMULATOR_INTERVAL_MS": "10"}, [], "SIMULATOR_INTERVAL_MS"),
    ],
)
def test_generator_rejects_invalid_configuration(tmp_path, generator, clean_environment, capsys, values, arguments, message):
    env = write_env(tmp_path / ".env", **values)
    assert generator.main(["--env-file", str(env), "--out-dir", str(tmp_path), *arguments]) == 1
    assert message in capsys.readouterr().err
    assert not (tmp_path / "device_secrets.h").exists()


# ------------------------------------------------------- firmware contracts


@pytest.mark.skipif(
    os.environ.get("FACTORYOS_RUN_ESP32_TESTS") != "1" or shutil.which("pio") is None,
    reason="Set FACTORYOS_RUN_ESP32_TESTS=1 with PlatformIO installed (make esp32-test).",
)
def test_firmware_messages_satisfy_the_platform_contracts(tmp_path, load_contract):
    samples = tmp_path / "samples.tsv"
    result = subprocess.run(
        ["pio", "test", "-e", "native"],
        cwd=EXAMPLE,
        env={**os.environ, "FOS_CONTRACT_SAMPLES": str(samples)},
        capture_output=True,
        text=True,
        timeout=900,
    )
    assert result.returncode == 0, result.stdout[-4000:] + result.stderr[-2000:]
    lines = samples.read_text().splitlines()
    seen = set()
    for line in lines:
        contract, payload = line.split("\t", 1)
        validator = load_contract(CONTRACT_FILES[contract])
        errors = sorted(validator.iter_errors(json.loads(payload)), key=str)
        assert not errors, f"{contract}: {errors[0].message} in {payload}"
        seen.add(contract)
    assert seen == set(CONTRACT_FILES), "every device-produced contract is covered"
