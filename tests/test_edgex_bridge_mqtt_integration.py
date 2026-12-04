import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

import paho.mqtt.client as mqtt
import pytest


ROOT = Path(__file__).resolve().parents[1]
RUN_INTEGRATION = os.environ.get("FACTORYOS_RUN_EDGEX_BRIDGE_INTEGRATION") == "1"
MOSQUITTO_IMAGE = os.environ.get("MOSQUITTO_TEST_IMAGE", "eclipse-mosquitto:2.0.21")
TEST_PASSWORDS = {
    "factoryos_simulator": "test-simulator-password",
    "edgex_ingress": "test-edgex-ingress-password",
    "edgex_device_mqtt": "test-edgex-device-password",
    "edgex_export": "test-edgex-export-password",
    "edgex_normalizer": "test-edgex-normalizer-password",
    "factoryos_app": "test-app-password",
}


def _client(host, port, username, *, subscription=None):
    received = queue.Queue()
    connected = threading.Event()
    client = mqtt.Client(
        callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
        client_id=f"factoryos-bridge-test-{uuid.uuid4().hex[:8]}",
        clean_session=True,
    )
    client.username_pw_set(username, TEST_PASSWORDS[username])

    def on_connect(connected_client, _userdata, _flags, reason_code, _properties):
        if reason_code.is_failure:
            return
        if subscription:
            connected_client.subscribe(subscription, qos=1)
        connected.set()

    def on_message(_client, _userdata, message):
        received.put((message.topic, json.loads(message.payload.decode("utf-8"))))

    client.on_connect = on_connect
    client.on_message = on_message
    client.connect(host, port, keepalive=10)
    client.loop_start()
    assert connected.wait(5), f"{username} MQTT test client did not connect"
    return client, received


def _publish(client, topic, payload):
    result = client.publish(topic, json.dumps(payload), qos=1)
    assert result.rc == mqtt.MQTT_ERR_SUCCESS
    result.wait_for_publish(timeout=5)
    assert result.is_published()


@pytest.mark.integration
@pytest.mark.skipif(
    not RUN_INTEGRATION or shutil.which("docker") is None,
    reason="set FACTORYOS_RUN_EDGEX_BRIDGE_INTEGRATION=1 with Docker available",
)
def test_ingress_and_normalizer_preserve_factoryos_telemetry_over_mqtt():
    container = f"factoryos-edgex-bridge-test-{uuid.uuid4().hex[:12]}"
    docker_run = [
        "docker",
        "run",
        "-d",
        "--name",
        container,
        "-p",
        "127.0.0.1::1883",
        "--entrypoint",
        "/bin/sh",
        "-v",
        f"{ROOT}/mosquitto/config:/mosquitto/config:ro",
    ]
    for username, password in TEST_PASSWORDS.items():
        environment_name = {
            "factoryos_simulator": "MQTT_SIMULATOR_PASSWORD",
            "edgex_ingress": "MQTT_EDGEX_INGRESS_PASSWORD",
            "edgex_device_mqtt": "MQTT_EDGEX_DEVICE_PASSWORD",
            "edgex_export": "MQTT_EDGEX_EXPORT_PASSWORD",
            "edgex_normalizer": "MQTT_EDGEX_NORMALIZER_PASSWORD",
            "factoryos_app": "MQTT_APP_PASSWORD",
        }[username]
        docker_run.extend(["-e", f"{environment_name}={password}"])
    docker_run.extend([MOSQUITTO_IMAGE, "/mosquitto/config/entrypoint.sh"])
    subprocess.run(
        docker_run, check=True, capture_output=True, text=True, timeout=60
    )

    clients = []
    bridge_processes = []
    try:
        deadline = time.monotonic() + 15
        while True:
            health = subprocess.run(
                [
                    "docker",
                    "exec",
                    container,
                    "mosquitto_pub",
                    "-h",
                    "127.0.0.1",
                    "-u",
                    "factoryos_app",
                    "-P",
                    TEST_PASSWORDS["factoryos_app"],
                    "-t",
                    "factory/system/healthcheck",
                    "-m",
                    "ready",
                    "-q",
                    "0",
                ],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if health.returncode == 0:
                break
            if time.monotonic() >= deadline:
                pytest.fail(f"Test Mosquitto broker did not become ready: {health.stderr}")
            time.sleep(0.25)

        port_result = subprocess.run(
            ["docker", "port", container, "1883/tcp"],
            check=True,
            capture_output=True,
            text=True,
            timeout=10,
        )
        host_port = int(port_result.stdout.strip().rsplit(":", 1)[1])
        device_subscriber, device_messages = _client(
            "127.0.0.1",
            host_port,
            "edgex_device_mqtt",
            subscription="factory/edgex/incoming/conveyor_motor_01/telemetry",
        )
        application_subscriber, application_messages = _client(
            "127.0.0.1",
            host_port,
            "factoryos_app",
            subscription="factory/telemetry/M001",
        )
        simulator_publisher, _ = _client(
            "127.0.0.1", host_port, "factoryos_simulator"
        )
        export_publisher, _ = _client("127.0.0.1", host_port, "edgex_export")
        clients.extend(
            [
                device_subscriber,
                application_subscriber,
                simulator_publisher,
                export_publisher,
            ]
        )

        for mode, username, password in (
            ("ingress", "edgex_ingress", TEST_PASSWORDS["edgex_ingress"]),
            (
                "normalize",
                "edgex_normalizer",
                TEST_PASSWORDS["edgex_normalizer"],
            ),
        ):
            bridge_env = {
                **os.environ,
                "BRIDGE_MODE": mode,
                "MQTT_HOST": "127.0.0.1",
                "MQTT_PORT": str(host_port),
                "MQTT_USERNAME": username,
                "MQTT_PASSWORD": password,
                "MACHINES_CONFIG": str(ROOT / "simulator/config/machines.yaml"),
                "TELEMETRY_SCHEMA": str(ROOT / "contracts/v1/telemetry.schema.json"),
                "PYTHONPATH": os.pathsep.join(
                    filter(None, [str(ROOT), os.environ.get("PYTHONPATH", "")])
                ),
            }
            bridge_processes.append(
                subprocess.Popen(
                    [sys.executable, "-m", "edgex.bridge.bridge"],
                    cwd=ROOT,
                    env=bridge_env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                )
            )
        time.sleep(1)

        telemetry = {
            "schema_version": 1,
            "event_id": f"sim-M001-{uuid.uuid4()}",
            "machine_id": "M001",
            "device_id": "conveyor_motor_01",
            "timestamp": "2026-12-03T12:00:00Z",
            "machine_state": "RUNNING",
            "measurements": {
                "rpm": {"value": 1450, "unit": "rpm", "quality": "GOOD"}
            },
        }
        _publish(
            simulator_publisher,
            "factory/simulator/machine/M001/telemetry",
            telemetry,
        )
        input_topic, device_payload = device_messages.get(timeout=10)
        assert input_topic == (
            "factory/edgex/incoming/conveyor_motor_01/telemetry"
        )
        assert device_payload == {"telemetry": telemetry}

        _publish(
            export_publisher,
            "factory/edgex/export",
            {
                "apiVersion": "v3",
                "profileName": "FactoryOS-Machine",
                "deviceName": "conveyor_motor_01",
                "readings": [
                    {"resourceName": "telemetry", "value": json.dumps(telemetry)}
                ],
            },
        )
        output_topic, normalized = application_messages.get(timeout=10)
        assert output_topic == "factory/telemetry/M001"
        assert normalized == telemetry
    finally:
        for client in clients:
            client.disconnect()
            client.loop_stop()
        for process in bridge_processes:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
        subprocess.run(
            ["docker", "rm", "-f", container],
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
        )
