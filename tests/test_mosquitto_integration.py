import os
import shutil
import subprocess
import time
import uuid

import pytest


ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
RUN_MQTT_INTEGRATION = os.environ.get("FACTORYOS_RUN_MQTT_INTEGRATION") == "1"
MOSQUITTO_IMAGE = os.environ.get(
    "MOSQUITTO_TEST_IMAGE",
    "eclipse-mosquitto:2.0.21",
)


def docker_exec(container: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["docker", "exec", container, *args],
        capture_output=True,
        text=True,
        timeout=10,
    )


@pytest.mark.integration
@pytest.mark.skipif(
    not RUN_MQTT_INTEGRATION or shutil.which("docker") is None,
    reason="set FACTORYOS_RUN_MQTT_INTEGRATION=1 with Docker available",
)
def test_broker_boots_with_credentials_and_enforces_topic_acl():
    container = f"factoryos-mqtt-test-{uuid.uuid4().hex[:12]}"
    subprocess.run(
        [
            "docker",
            "run",
            "-d",
            "--name",
            container,
            "--entrypoint",
            "/bin/sh",
            "-v",
            f"{ROOT}/mosquitto/config:/mosquitto/config:ro",
            "-e",
            "MQTT_SIMULATOR_PASSWORD=test-simulator-password",
            "-e",
            "MQTT_EDGEX_INGRESS_PASSWORD=test-edgex-ingress-password",
            "-e",
            "MQTT_EDGEX_DEVICE_PASSWORD=test-edgex-device-password",
            "-e",
            "MQTT_EDGEX_EXPORT_PASSWORD=test-edgex-export-password",
            "-e",
            "MQTT_EDGEX_NORMALIZER_PASSWORD=test-edgex-normalizer-password",
            "-e",
            "MQTT_APP_PASSWORD=test-app-password",
            MOSQUITTO_IMAGE,
            "/mosquitto/config/entrypoint.sh",
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )

    try:
        deadline = time.monotonic() + 15
        while True:
            health = docker_exec(
                container,
                "mosquitto_pub",
                "-h",
                "127.0.0.1",
                "-u",
                "factoryos_app",
                "-P",
                "test-app-password",
                "-t",
                "factory/system/healthcheck",
                "-m",
                "ready",
                "-q",
                "0",
            )
            if health.returncode == 0:
                break
            if time.monotonic() >= deadline:
                logs = subprocess.run(
                    ["docker", "logs", container],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                pytest.fail(f"Broker did not become ready:\n{logs.stdout}\n{logs.stderr}")
            time.sleep(0.25)

        allowed_subscriber = subprocess.Popen(
            [
                "docker",
                "exec",
                container,
                "mosquitto_sub",
                "-h",
                "127.0.0.1",
                "-u",
                "factoryos_app",
                "-P",
                "test-app-password",
                "-t",
                "factory/telemetry/M001",
                "-C",
                "1",
                "-W",
                "3",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        time.sleep(0.25)
        allowed_publish = docker_exec(
            container,
            "mosquitto_pub",
            "-h",
            "127.0.0.1",
            "-u",
            "edgex_normalizer",
            "-P",
            "test-edgex-normalizer-password",
            "-t",
            "factory/telemetry/M001",
            "-m",
            "normalized",
            "-q",
            "1",
        )
        assert allowed_publish.returncode == 0, allowed_publish.stderr
        output, error = allowed_subscriber.communicate(timeout=5)
        assert allowed_subscriber.returncode == 0, error
        assert output.strip() == "normalized"

        denied_subscriber = subprocess.Popen(
            [
                "docker",
                "exec",
                container,
                "mosquitto_sub",
                "-h",
                "127.0.0.1",
                "-u",
                "factoryos_app",
                "-P",
                "test-app-password",
                "-t",
                "factory/telemetry/M001",
                "-C",
                "1",
                "-W",
                "3",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        time.sleep(0.25)
        raw_publish = docker_exec(
            container,
            "mosquitto_pub",
            "-h",
            "127.0.0.1",
            "-u",
            "factoryos_simulator",
            "-P",
            "test-simulator-password",
            "-t",
            "factory/simulator/machine/M001/telemetry",
            "-m",
            "raw",
            "-q",
            "1",
        )
        assert raw_publish.returncode == 0, raw_publish.stderr
        docker_exec(
            container,
            "mosquitto_pub",
            "-h",
            "127.0.0.1",
            "-u",
            "factoryos_simulator",
            "-P",
            "test-simulator-password",
            "-t",
            "factory/telemetry/M001",
            "-m",
            "forbidden",
            "-q",
            "1",
        )
        output, _ = denied_subscriber.communicate(timeout=5)
        assert output == ""
    finally:
        subprocess.run(
            ["docker", "rm", "-f", container],
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
        )
