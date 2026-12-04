import ast
import os
import re
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml
import pytest


ROOT = Path(__file__).resolve().parents[1]


def parse_acl():
    current_user = None
    permissions = {}
    for raw_line in (ROOT / "mosquitto/config/aclfile").read_text().splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("user "):
            current_user = line.split(maxsplit=1)[1]
            permissions[current_user] = []
            continue
        _, access, topic = line.split(maxsplit=2)
        permissions[current_user].append((access, topic))
    return permissions


def topic_matches(pattern: str, topic: str) -> bool:
    pattern_parts = pattern.split("/")
    topic_parts = topic.split("/")
    for index, part in enumerate(pattern_parts):
        if part == "#":
            return index == len(pattern_parts) - 1
        if index >= len(topic_parts):
            return False
        if part != "+" and part != topic_parts[index]:
            return False
    return len(pattern_parts) == len(topic_parts)


def acl_allows(permissions, user: str, access: str, topic: str) -> bool:
    return any(
        permission == access and topic_matches(pattern, topic)
        for permission, pattern in permissions[user]
    )


def test_compose_uses_pinned_images_healthchecks_and_private_data_services():
    compose = yaml.safe_load((ROOT / "compose.yaml").read_text())
    services = compose["services"]

    assert services["mosquitto"]["image"] == "eclipse-mosquitto:2.0.21"
    assert services["timescaledb"]["image"] == "timescale/timescaledb:2.17.2-pg16"
    assert services["nodered"]["image"] == "nodered/node-red:4.0.9"
    assert services["nginx"]["image"] == "nginx:1.27.5-alpine"
    for service in ("mosquitto", "timescaledb", "nodered", "nginx", "edgex-database"):
        assert services[service].get("healthcheck")
        assert services[service].get("restart") == "unless-stopped"

    assert "ports" not in services["mosquitto"]
    assert "ports" not in services["timescaledb"]
    assert services["nodered"]["ports"] == ["${NODERED_BIND_ADDRESS:-127.0.0.1}:1880:1880"]
    assert services["nginx"]["ports"] == ["${HTTP_BIND_ADDRESS:-127.0.0.1}:${HTTP_PORT:-8080}:80"]
    assert "ports" not in services["simulator"]
    assert services["simulator"]["build"]["context"] == "."
    assert services["simulator"]["depends_on"]["mosquitto"]["condition"] == "service_healthy"
    assert services["simulator"]["environment"]["MQTT_USERNAME"] == "factoryos_simulator"
    simulator_requirements = (ROOT / "simulator/requirements.txt").read_text()
    assert "jsonschema==4.23.0" in simulator_requirements
    assert "paho-mqtt==2.1.0" in simulator_requirements
    assert "PyYAML==6.0.2" in simulator_requirements
    simulator_dockerfile = (ROOT / "simulator/Dockerfile").read_text()
    bridge_dockerfile = (ROOT / "edgex/bridge/Dockerfile").read_text()
    assert "FROM python:3.12.8-slim-bookworm" in simulator_dockerfile
    assert "COPY simulator/config ./config" in simulator_dockerfile
    assert "COPY contracts/v1 /contracts/v1" in simulator_dockerfile
    assert "USER 10001:10001" in simulator_dockerfile
    assert "FROM python:3.12.8-slim-bookworm" in bridge_dockerfile
    assert "USER 10002:10002" in bridge_dockerfile
    assert services["edgex-device-mqtt"]["image"] == "edgexfoundry/device-mqtt:${EDGEX_VERSION:-4.0.2}"
    assert services["edgex-app-mqtt-export"]["image"] == (
        "edgexfoundry/app-service-configurable:${EDGEX_VERSION:-4.0.2}"
    )
    assert services["edgex-device-mqtt"]["volumes"] == [
        "./edgex/device-service/configuration.yaml:/res/configuration.yaml:ro",
        "./edgex/device-service/profiles:/res/profiles:ro",
        "./edgex/device-service/devices:/res/devices:ro",
    ]
    assert services["edgex-device-mqtt"]["environment"]["MQTTBROKERINFO_QOS"] == 1
    assert services["edgex-app-mqtt-export"]["environment"][
        "WRITABLE_PIPELINE_FUNCTIONS_MQTTEXPORT_PARAMETERS_QOS"
    ] == "1"
    assert services["edgex-app-mqtt-export"]["environment"][
        "WRITABLE_STOREFORWARD_ENABLED"
    ] == "true"
    assert services["edgex-app-mqtt-export"]["environment"][
        "WRITABLE_PIPELINE_FUNCTIONS_MQTTEXPORT_PARAMETERS_PERSISTONERROR"
    ] == "true"
    assert not any(
        service.get("ports")
        for name, service in services.items()
        if name.startswith("edgex-")
    )
    profile = yaml.safe_load(
        (ROOT / "edgex/device-service/profiles/factoryos-machine-profile.yml").read_text()
    )
    provisioned = yaml.safe_load(
        (ROOT / "edgex/device-service/devices/factoryos-devices.yml").read_text()
    )["deviceList"]
    device_configuration = yaml.safe_load(
        (ROOT / "edgex/device-service/configuration.yaml").read_text()
    )
    export_configuration = yaml.safe_load(
        (ROOT / "edgex/app-service/configuration.yaml").read_text()
    )
    assert profile["deviceResources"][0]["properties"]["valueType"] == "Object"
    configured_machines = yaml.safe_load(
        (ROOT / "simulator/config/machines.yaml").read_text()
    )["machines"]
    expected_mapping = {
        machine["device_id"]: machine["machine_id"] for machine in configured_machines
    }
    provisioned_mapping = {
        device["name"]: next(
            label for label in device["labels"] if label.startswith("M")
        )
        for device in provisioned
    }
    assert provisioned_mapping == expected_mapping
    assert device_configuration["MQTTBrokerInfo"]["IncomingTopic"] == (
        "factory/edgex/incoming/#"
    )
    assert export_configuration["Writable"]["StoreAndForward"]["Enabled"] is True
    assert export_configuration["Writable"]["Pipeline"]["Functions"]["MQTTExport"][
        "Parameters"
    ]["Topic"] == "factory/edgex/export"
    assert services["edgex-messagebus"]["image"] == "eclipse-mosquitto:2.0.22"
    assert services["edgex-database"]["image"] == "postgres:16.3-alpine"
    assert services["edgex-normalizer"]["environment"]["MQTT_USERNAME"] == (
        "edgex_normalizer"
    )
    assert compose["networks"]["backend"]["internal"] is True
    assert set(services["nodered"]["depends_on"]) == {"mosquitto", "timescaledb"}


def test_compose_requires_credentials_and_keeps_editor_out_of_proxy():
    compose_text = (ROOT / "compose.yaml").read_text()
    settings_text = (ROOT / "nodered/settings.js").read_text()
    proxy_text = (ROOT / "nginx/default.conf").read_text()

    assert "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}" in compose_text
    assert "${MQTT_APP_PASSWORD:?Set MQTT_APP_PASSWORD in .env}" in compose_text
    assert "NODERED_ADMIN_HASH" in settings_text
    assert "adminAuth" in settings_text
    assert "1880" not in proxy_text
    assert "127.0.0.1" in compose_text


@pytest.mark.skipif(shutil.which("docker") is None, reason="Docker is not installed")
def test_compose_interpolates_with_complete_local_configuration():
    values = {
        "COMPOSE_PROJECT_NAME": "factoryos-test",
        "POSTGRES_DB": "factoryos",
        "POSTGRES_USER": "factoryos",
        "POSTGRES_PASSWORD": "test-db-password",
        "EDGEX_POSTGRES_PASSWORD": "test-edgex-db-password",
        "MQTT_SIMULATOR_PASSWORD": "test-simulator-password",
        "MQTT_EDGEX_INGRESS_PASSWORD": "test-edgex-ingress-password",
        "MQTT_EDGEX_DEVICE_PASSWORD": "test-edgex-device-password",
        "MQTT_EDGEX_EXPORT_PASSWORD": "test-edgex-export-password",
        "MQTT_EDGEX_NORMALIZER_PASSWORD": "test-edgex-normalizer-password",
        "MQTT_APP_PASSWORD": "test-app-password",
        "SESSION_SECRET": "test-session-secret",
        "NODERED_CREDENTIAL_SECRET": "test-node-credential-secret",
        "NODERED_ADMIN_USER": "admin",
        "NODERED_ADMIN_HASH": "$2b$12$012345678901234567890uABCDEFGHijklmNOPQRSTuvwxyzabcdefg",
        "NODERED_BIND_ADDRESS": "127.0.0.1",
        "HTTP_BIND_ADDRESS": "127.0.0.1",
        "HTTP_PORT": "8080",
    }

    with TemporaryDirectory() as directory:
        env_file = Path(directory) / "compose.env"
        env_file.write_text(
            "".join(f"{key}={value}\n" for key, value in values.items()),
            encoding="utf-8",
        )
        subprocess.run(
            [
                "docker",
                "compose",
                "--env-file",
                str(env_file),
                "-f",
                str(ROOT / "compose.yaml"),
                "config",
                "--quiet",
            ],
            cwd=ROOT,
            env=os.environ.copy(),
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        )


def test_environment_example_contains_no_populated_secrets():
    entries = {}
    for line in (ROOT / ".env.example").read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            entries[key] = value
    for key in (
        "POSTGRES_PASSWORD",
        "EDGEX_POSTGRES_PASSWORD",
        "MQTT_SIMULATOR_PASSWORD",
        "MQTT_EDGEX_INGRESS_PASSWORD",
        "MQTT_EDGEX_DEVICE_PASSWORD",
        "MQTT_EDGEX_EXPORT_PASSWORD",
        "MQTT_EDGEX_NORMALIZER_PASSWORD",
        "MQTT_APP_PASSWORD",
        "SESSION_SECRET",
        "NODERED_CREDENTIAL_SECRET",
        "NODERED_ADMIN_HASH",
    ):
        assert entries[key] == ""


def test_mqtt_acl_grants_only_expected_topics():
    acl = parse_acl()
    assert set(acl) == {
        "factoryos_simulator",
        "edgex_ingress",
        "edgex_device_mqtt",
        "edgex_export",
        "edgex_normalizer",
        "factoryos_app",
    }

    assert acl_allows(
        acl, "factoryos_simulator", "write",
        "factory/simulator/machine/M001/telemetry",
    )
    assert acl_allows(
        acl, "factoryos_simulator", "read", "factory/machines/M001/command"
    )
    assert not acl_allows(
        acl, "factoryos_simulator", "write", "factory/telemetry/M001"
    )
    assert not acl_allows(
        acl, "factoryos_simulator", "write", "factory/machines/M001/command"
    )
    assert acl_allows(
        acl, "edgex_ingress", "read",
        "factory/simulator/machine/M001/telemetry",
    )
    assert acl_allows(
        acl, "edgex_ingress", "write",
        "factory/edgex/incoming/conveyor_motor_01/telemetry",
    )
    assert not acl_allows(
        acl, "edgex_ingress", "write", "factory/telemetry/M001"
    )
    assert acl_allows(
        acl, "edgex_device_mqtt", "read",
        "factory/edgex/incoming/conveyor_motor_01/telemetry",
    )
    assert acl_allows(acl, "edgex_export", "write", "factory/edgex/export")
    assert not acl_allows(
        acl, "edgex_export", "write", "factory/telemetry/M001"
    )
    assert acl_allows(acl, "edgex_normalizer", "read", "factory/edgex/export")
    assert acl_allows(
        acl, "edgex_normalizer", "write", "factory/telemetry/M001"
    )
    assert not acl_allows(
        acl, "edgex_normalizer", "write", "factory/machines/M001/command"
    )
    assert acl_allows(acl, "factoryos_app", "write", "factory/machines/M001/command")
    assert acl_allows(acl, "factoryos_app", "write", "factory/simulator/profile")
    assert not acl_allows(
        acl, "factoryos_app", "write",
        "factory/simulator/machine/M001/telemetry",
    )
    assert not acl_allows(
        acl, "factoryos_app", "read",
        "factory/simulator/machine/M001/telemetry",
    )


def test_mosquitto_requires_auth_and_persists_state():
    config = (ROOT / "mosquitto/config/mosquitto.conf").read_text()
    assert re.search(r"^allow_anonymous false$", config, re.MULTILINE)
    assert re.search(r"^password_file /mosquitto/data/passwords$", config, re.MULTILINE)
    assert re.search(r"^acl_file /mosquitto/config/aclfile$", config, re.MULTILINE)
    assert re.search(r"^persistence true$", config, re.MULTILINE)


@pytest.mark.skipif(shutil.which("sh") is None, reason="POSIX shell is not installed")
def test_shell_entrypoints_have_valid_syntax():
    for path in (
        ROOT / "mosquitto/config/entrypoint.sh",
        ROOT / "scripts/bootstrap-env.py",
        ROOT / "scripts/check-config.sh",
        ROOT / "scripts/migrate.sh",
        ROOT / "scripts/run-tests.sh",
        ROOT / "scripts/smoke-test.sh",
    ):
        if path.suffix == ".py":
            ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            continue
        subprocess.run(["sh", "-n", str(path)], check=True)
