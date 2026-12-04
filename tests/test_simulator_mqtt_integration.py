import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import paho.mqtt.client as mqtt
import pytest

from factoryos_simulator.main import ROOT as SIMULATOR_ROOT


RUN_INTEGRATION = os.environ.get("FACTORYOS_RUN_SIMULATOR_INTEGRATION") == "1"
ROOT = SIMULATOR_ROOT.parent
MOSQUITTO_IMAGE = os.environ.get(
    "MOSQUITTO_TEST_IMAGE",
    "eclipse-mosquitto:2.0.21",
)


@pytest.mark.integration
@pytest.mark.skipif(
    not RUN_INTEGRATION or shutil.which("docker") is None,
    reason="set FACTORYOS_RUN_SIMULATOR_INTEGRATION=1 with Docker available",
)
def test_simulator_publishes_telemetry_heartbeat_and_correlated_command_result():
    container = f"factoryos-simulator-test-{uuid.uuid4().hex[:12]}"
    subprocess.run(
        [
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

    subscriber = mqtt.Client(
        callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
        client_id=f"factoryos-test-subscriber-{uuid.uuid4().hex[:8]}",
        clean_session=True,
    )
    subscriber.username_pw_set("factoryos_app", "test-app-password")
    messages: queue.Queue[tuple[str, dict]] = queue.Queue()
    connected = threading.Event()
    telemetry_subscriber = mqtt.Client(
        callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
        client_id=f"factoryos-test-edgex-{uuid.uuid4().hex[:8]}",
        clean_session=True,
    )
    telemetry_subscriber.username_pw_set(
        "edgex_ingress", "test-edgex-ingress-password"
    )
    telemetry_messages: queue.Queue[tuple[str, dict]] = queue.Queue()
    telemetry_connected = threading.Event()

    def on_connect(client, _userdata, _flags, reason_code, _properties):
        if reason_code.is_failure:
            return
        client.subscribe(
            [
                ("factory/system/heartbeat/simulator/M001", 1),
                ("factory/machines/M001/state", 1),
            ]
        )
        connected.set()

    def on_message(_client, _userdata, message):
        messages.put((message.topic, json.loads(message.payload.decode("utf-8"))))

    def on_edgex_connect(client, _userdata, _flags, reason_code, _properties):
        if reason_code.is_failure:
            return
        client.subscribe("factory/simulator/machine/M001/telemetry", qos=1)
        telemetry_connected.set()

    def on_telemetry(_client, _userdata, message):
        telemetry_messages.put(
            (message.topic, json.loads(message.payload.decode("utf-8")))
        )

    subscriber.on_connect = on_connect
    subscriber.on_message = on_message
    telemetry_subscriber.on_connect = on_edgex_connect
    telemetry_subscriber.on_message = on_telemetry
    simulator = None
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
                    "test-app-password",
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
                logs = subprocess.run(
                    ["docker", "logs", container],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                pytest.fail(f"Broker did not become ready:\n{logs.stdout}\n{logs.stderr}")
            time.sleep(0.25)

        port_result = subprocess.run(
            ["docker", "port", container, "1883/tcp"],
            check=True,
            capture_output=True,
            text=True,
            timeout=10,
        )
        host_port = int(port_result.stdout.strip().rsplit(":", 1)[1])
        subscriber.connect("127.0.0.1", host_port, keepalive=10)
        subscriber.loop_start()
        assert connected.wait(5), "MQTT test subscriber did not connect"
        telemetry_subscriber.connect("127.0.0.1", host_port, keepalive=10)
        telemetry_subscriber.loop_start()
        assert telemetry_connected.wait(5), "MQTT EdgeX subscriber did not connect"

        with tempfile.TemporaryDirectory(prefix="factoryos-simulator-test-") as state_dir:
            process_env = {
                **os.environ,
                "PYTHONPATH": os.pathsep.join(
                    filter(
                        None,
                        [
                            str(SIMULATOR_ROOT),
                            os.environ.get("PYTHONPATH", ""),
                        ],
                    )
                ),
                "MQTT_HOST": "127.0.0.1",
                "MQTT_PORT": str(host_port),
                "MQTT_USERNAME": "factoryos_simulator",
                "MQTT_SIMULATOR_PASSWORD": "test-simulator-password",
                "SIMULATOR_PROFILE": "normal",
                "SIMULATOR_INTERVAL_MS": "100",
                "SIMULATOR_SEED": "123",
                "SIMULATOR_STATE_DIR": state_dir,
            }
            simulator = subprocess.Popen(
                [sys.executable, "-m", "factoryos_simulator.main"],
                cwd=ROOT,
                env=process_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
            )
            telemetry_event = None
            heartbeat_event = None
            message_deadline = time.monotonic() + 15
            while (
                telemetry_event is None or heartbeat_event is None
            ) and time.monotonic() < message_deadline:
                try:
                    topic, payload = messages.get(timeout=0.5)
                except queue.Empty:
                    if simulator.poll() is not None:
                        output = simulator.stdout.read() if simulator.stdout else ""
                        pytest.fail(f"Simulator exited unexpectedly:\n{output}")
                    topic = ""
                    payload = {}
                if topic == "factory/system/heartbeat/simulator/M001":
                    heartbeat_event = payload
                try:
                    topic, payload = telemetry_messages.get_nowait()
                except queue.Empty:
                    continue
                if topic == "factory/simulator/machine/M001/telemetry":
                    telemetry_event = payload

            telemetry_topic = "factory/simulator/machine/M001/telemetry"
            telemetry_validator = _load_validator(
                ROOT / "contracts/v1/telemetry.schema.json"
            )
            heartbeat_validator = _load_validator(
                ROOT / "contracts/v1/heartbeat.schema.json"
            )
            assert telemetry_event is not None
            assert heartbeat_event is not None
            assert telemetry_validator.is_valid(telemetry_event)
            assert heartbeat_validator.is_valid(heartbeat_event)

            command_id = str(uuid.uuid4())
            command = {
                "schema_version": 1,
                "command_id": command_id,
                "machine_id": "M001",
                "action": "STOP",
                "params": {},
                "issued_by": "integration-test",
                "issued_at": datetime.now(timezone.utc).isoformat(),
            }
            publish_result = subscriber.publish(
                "factory/machines/M001/command",
                json.dumps(command),
                qos=1,
            )
            publish_result.wait_for_publish(timeout=5)

            results = []
            result_deadline = time.monotonic() + 10
            while len(results) < 2 and time.monotonic() < result_deadline:
                try:
                    topic, payload = messages.get(timeout=0.5)
                except queue.Empty:
                    continue
                if topic == "factory/machines/M001/state" and payload.get("command_id") == command_id:
                    results.append(payload)

            assert [result["status"] for result in results] == ["ACK", "COMPLETED"]
            assert results[-1]["machine_state"] == "STOPPED"

            emergency_profile_command = {
                "schema_version": 1,
                "command_id": str(uuid.uuid4()),
                "profile": "emergency_shutdown",
                "issued_by": "integration-test",
                "issued_at": datetime.now(timezone.utc).isoformat(),
            }
            subscriber.publish(
                "factory/simulator/profile",
                json.dumps(emergency_profile_command),
                qos=1,
            ).wait_for_publish(timeout=5)
            emergency_state = _wait_for_state_event(
                messages,
                "emergency_shutdown",
                "ESTOP",
                command_id=emergency_profile_command["command_id"],
                timeout=10,
            )
            state_validator = _load_validator(
                ROOT / "contracts/v1/machine-state.schema.json"
            )
            assert state_validator.is_valid(emergency_state)

            normal_profile_command = {
                "schema_version": 1,
                "command_id": str(uuid.uuid4()),
                "profile": "normal",
                "issued_by": "integration-test",
                "issued_at": datetime.now(timezone.utc).isoformat(),
            }
            subscriber.publish(
                "factory/simulator/profile",
                json.dumps(normal_profile_command),
                qos=1,
            ).wait_for_publish(timeout=5)
            normal_state = _wait_for_state_event(
                messages,
                "normal",
                "ESTOP",
                command_id=normal_profile_command["command_id"],
                timeout=10,
            )
            assert state_validator.is_valid(normal_state)

            reset_command = {
                **command,
                "command_id": str(uuid.uuid4()),
                "action": "RESET_FAULT",
                "issued_at": datetime.now(timezone.utc).isoformat(),
            }
            subscriber.publish(
                "factory/machines/M001/command",
                json.dumps(reset_command),
                qos=1,
            ).wait_for_publish(timeout=5)
            reset_results = []
            reset_deadline = time.monotonic() + 10
            while len(reset_results) < 2 and time.monotonic() < reset_deadline:
                try:
                    topic, payload = messages.get(timeout=0.5)
                except queue.Empty:
                    continue
                if topic == "factory/machines/M001/state" and payload.get(
                    "command_id"
                ) == reset_command["command_id"]:
                    reset_results.append(payload)
            assert [result["status"] for result in reset_results] == [
                "ACK",
                "COMPLETED",
            ]
            assert reset_results[-1]["machine_state"] == "STOPPED"
    finally:
        if simulator is not None and simulator.poll() is None:
            simulator.terminate()
            try:
                simulator.wait(timeout=10)
            except subprocess.TimeoutExpired:
                simulator.kill()
                simulator.wait(timeout=5)
        subscriber.disconnect()
        subscriber.loop_stop()
        telemetry_subscriber.disconnect()
        telemetry_subscriber.loop_stop()
        subprocess.run(
            ["docker", "rm", "-f", container],
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
        )


def _load_validator(path: Path):
    from jsonschema import Draft202012Validator, FormatChecker

    schema = json.loads(path.read_text(encoding="utf-8"))
    return Draft202012Validator(schema, format_checker=FormatChecker())


def _wait_for_state_event(messages, profile, machine_state, *, command_id, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            topic, payload = messages.get(timeout=0.5)
        except queue.Empty:
            continue
        if (
            topic == "factory/machines/M001/state"
            and payload.get("event_type") == "STATE_CHANGED"
            and payload.get("profile") == profile
            and payload.get("machine_state") == machine_state
            and payload.get("command_id") == command_id
        ):
            return payload
    pytest.fail(f"Timed out waiting for {profile} state event.")
