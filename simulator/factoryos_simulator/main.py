from __future__ import annotations

import json
import logging
import os
import signal
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import paho.mqtt.client as mqtt

from .command import CommandError, CommandLedger, CommandProcessor
from .config import (
    ConfigurationError,
    load_factory_config,
    parse_machine_exclusions,
    validate_profile,
)
from .model import FactorySimulator
from .state_store import SimulatorStateStore


LOGGER = logging.getLogger("factoryos.simulator")
ROOT = Path(__file__).resolve().parents[1]
CONFIG_ROOT = ROOT / "config"
CONTRACTS_ROOT = ROOT.parent / "contracts" / "v1"
STATE_ROOT = Path(os.environ.get("SIMULATOR_STATE_DIR", "/state"))


class SimulatorRuntime:
    def __init__(self) -> None:
        factory_config = load_factory_config(
            CONFIG_ROOT / "factory.yaml",
            CONFIG_ROOT / "machines.yaml",
        )
        initial_profile = validate_profile(os.environ.get("SIMULATOR_PROFILE", "normal"))
        seed = _optional_integer_environment("SIMULATOR_SEED")
        # Machines handed to an external device simulator (for example the ESP32
        # example firmware) are neither simulated nor answered here.
        self.excluded_machines = parse_machine_exclusions(
            os.environ.get("SIMULATOR_EXCLUDE_MACHINES"), factory_config.machines
        )
        if self.excluded_machines:
            LOGGER.info(
                "Machines simulated externally (not by this process): %s",
                ", ".join(sorted(self.excluded_machines)),
            )
        self.simulator = FactorySimulator(
            tuple(
                machine
                for machine in factory_config.machines
                if machine.machine_id not in self.excluded_machines
            ),
            profile=initial_profile,
            seed=seed,
            thermal_time_constant_sec=factory_config.thermal_time_constant_sec,
            fault_trip_after_sec=factory_config.fault_trip_after_sec,
        )
        self.state_store = SimulatorStateStore(
            STATE_ROOT / "simulator-state.sqlite3"
        )
        # Saved state of externally simulated machines is kept, so it resumes
        # when the machine is handed back to this simulator.
        self.state_store.restore(self.simulator, ignore=self.excluded_machines)
        self.heartbeat_interval = factory_config.heartbeat_interval_sec
        self.interval_seconds = _positive_float_environment(
            "SIMULATOR_INTERVAL_MS", default=2000.0
        ) / 1000.0
        self.mqtt_host = _required_environment("MQTT_HOST")
        self.mqtt_port = _integer_environment("MQTT_PORT", default=1883)
        if not 1 <= self.mqtt_port <= 65535:
            raise ConfigurationError("MQTT_PORT must be between 1 and 65535.")
        self.mqtt_username = os.environ.get("MQTT_USERNAME", "factoryos_simulator")
        self.mqtt_password = _required_environment("MQTT_SIMULATOR_PASSWORD")
        STATE_ROOT.mkdir(parents=True, exist_ok=True)
        self.processor = CommandProcessor(
            self.simulator,
            CommandLedger(STATE_ROOT / "command-ledger.sqlite3"),
            CONTRACTS_ROOT / "command.schema.json",
            persist_machine=self.state_store.save_machine,
            persist_factory=self.state_store.save,
        )
        self.stop_event = threading.Event()
        self.simulator_lock = threading.RLock()
        self._last_publish_warning = 0.0
        self._last_heartbeat = 0.0
        self.client = mqtt.Client(
            callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
            client_id=f"factoryos-simulator-{uuid.uuid4().hex[:12]}",
            clean_session=True,
        )
        self.client.username_pw_set(self.mqtt_username, self.mqtt_password)
        self.client.reconnect_delay_set(min_delay=1, max_delay=30)
        self.client.max_queued_messages_set(1000)
        self.client.on_connect = self._on_connect
        self.client.on_disconnect = self._on_disconnect
        self.client.on_message = self._on_message
        self.client.on_publish = self._on_publish

    def run(self) -> None:
        LOGGER.info("Starting simulator for %d configured machines", len(self.simulator.machines))
        self.client.connect_async(self.mqtt_host, self.mqtt_port, keepalive=30)
        self.client.loop_start()
        previous = time.monotonic()
        try:
            while not self.stop_event.is_set():
                loop_started = time.monotonic()
                elapsed = max(loop_started - previous, self.interval_seconds)
                previous = loop_started
                with self.simulator_lock:
                    events = self.simulator.tick(elapsed)
                    state_events = self.simulator.drain_events()
                    self.state_store.save(self.simulator)
                for event in events:
                    self._publish(
                        f"factory/simulator/machine/{event['machine_id']}/telemetry",
                        event,
                    )
                for state_event in state_events:
                    LOGGER.warning(
                        "Machine %s changed to %s (%s)",
                        state_event["machine_id"],
                        state_event["machine_state"],
                        state_event["reason"],
                    )
                    self._publish(
                        f"factory/machines/{state_event['machine_id']}/state",
                        state_event,
                    )
                self._publish_heartbeats()
                self._write_health_marker()
                remaining = self.interval_seconds - (time.monotonic() - loop_started)
                self.stop_event.wait(max(0.0, remaining))
        finally:
            self.client.disconnect()
            self.client.loop_stop()
            LOGGER.info("Simulator stopped cleanly")

    def stop(self, signum: int, _frame: Any) -> None:
        LOGGER.info("Received signal %s; shutting down", signum)
        self.stop_event.set()

    def _on_connect(self, client: mqtt.Client, _userdata: Any, _flags: Any, reason_code: Any, _properties: Any) -> None:
        if reason_code.is_failure:
            LOGGER.error("MQTT connection was rejected: %s", reason_code)
            return
        LOGGER.info("Connected to MQTT broker at %s:%d", self.mqtt_host, self.mqtt_port)
        subscriptions = [
            ("factory/machines/+/command", 1),
            ("factory/simulator/profile", 1),
        ]
        result, _mid = client.subscribe(subscriptions)
        if result != mqtt.MQTT_ERR_SUCCESS:
            LOGGER.error("Unable to subscribe to simulator command topics: %s", result)

    def _on_disconnect(self, _client: mqtt.Client, _userdata: Any, _disconnect_flags: Any, reason_code: Any, _properties: Any) -> None:
        if reason_code.is_failure:
            LOGGER.warning("MQTT disconnected; reconnecting: %s", reason_code)
        else:
            LOGGER.info("MQTT disconnected")

    def _on_publish(self, _client: mqtt.Client, _userdata: Any, _mid: int, reason_code: Any, _properties: Any) -> None:
        if reason_code.is_failure:
            LOGGER.error("MQTT broker rejected a published message: %s", reason_code)

    def _on_message(self, _client: mqtt.Client, _userdata: Any, message: mqtt.MQTTMessage) -> None:
        topic_parts = message.topic.split("/")
        try:
            payload = json.loads(message.payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            LOGGER.error("Rejected invalid JSON on %s: %s", message.topic, error)
            return
        if not isinstance(payload, dict):
            LOGGER.error("Rejected non-object command payload on %s", message.topic)
            return

        if message.topic == "factory/simulator/profile":
            self._handle_profile(payload)
            return
        if len(topic_parts) != 4 or topic_parts[:2] != ["factory", "machines"] or topic_parts[3] != "command":
            LOGGER.error("Rejected command on unexpected topic %s", message.topic)
            return
        topic_machine = topic_parts[2]
        if topic_machine in self.excluded_machines:
            LOGGER.debug("Ignoring command for externally simulated machine %s", topic_machine)
            return
        if payload.get("machine_id") != topic_machine:
            LOGGER.error("Rejected command whose machine_id does not match topic %s", message.topic)
            return

        try:
            with self.simulator_lock:
                self.processor.handle(
                    payload,
                    lambda response: self._publish(
                        f"factory/machines/{topic_machine}/state",
                        response,
                    ),
                )
        except sqlite3.Error:
            LOGGER.exception("Unable to persist simulator command outcome")
            return
        except (CommandError, ValueError) as error:
            LOGGER.error("Rejected command on %s: %s", message.topic, error)
            return
        else:
            LOGGER.debug("Processed command %s", payload.get("command_id", "<unknown>"))

    def _handle_profile(self, payload: dict[str, Any]) -> None:
        try:
            with self.simulator_lock:
                responses = self.processor.handle_profile(
                    payload,
                    lambda response: self._publish(
                        f"factory/machines/{response['machine_id']}/state",
                        response,
                    ),
                )
        except sqlite3.Error:
            LOGGER.exception("Unable to persist global simulator profile command")
            return
        except (CommandError, ValueError) as error:
            LOGGER.error("Rejected global profile update: %s", error)
            return
        LOGGER.info(
            "Processed factory profile command %s with %d responses",
            payload["command_id"],
            len(responses),
        )

    def _publish_heartbeats(self) -> None:
        now = time.monotonic()
        if now - self._last_heartbeat < self.heartbeat_interval:
            return
        self._last_heartbeat = now
        with self.simulator_lock:
            heartbeats = self.simulator.heartbeats()
        for heartbeat in heartbeats:
            topic = f"factory/system/heartbeat/simulator/{heartbeat['machine_id']}"
            self._publish(topic, heartbeat)

    def _publish(self, topic: str, payload: dict[str, Any]) -> None:
        result = self.client.publish(
            topic,
            json.dumps(payload, separators=(",", ":"), allow_nan=False),
            qos=1,
            retain=False,
        )
        if result.rc != mqtt.MQTT_ERR_SUCCESS:
            now = time.monotonic()
            if now - self._last_publish_warning >= 10:
                LOGGER.warning("MQTT publish unavailable for %s (result=%s)", topic, result.rc)
                self._last_publish_warning = now

    def _write_health_marker(self) -> None:
        marker = STATE_ROOT / "last-tick"
        marker.touch()

def _required_environment(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise ConfigurationError(f"Required environment variable {name} is missing.")
    return value


def _positive_float_environment(name: str, *, default: float) -> float:
    raw_value = os.environ.get(name)
    try:
        value = float(raw_value) if raw_value is not None else default
    except ValueError as error:
        raise ConfigurationError(f"{name} must be a positive number.") from error
    if value <= 0 or not float("-inf") < value < float("inf"):
        raise ConfigurationError(f"{name} must be a positive finite number.")
    return value


def _integer_environment(name: str, *, default: int) -> int:
    raw_value = os.environ.get(name)
    try:
        value = int(raw_value) if raw_value is not None else default
    except ValueError as error:
        raise ConfigurationError(f"{name} must be an integer.") from error
    return value


def _optional_integer_environment(name: str) -> int | None:
    raw_value = os.environ.get(name)
    if raw_value is None or raw_value == "":
        return None
    try:
        return int(raw_value)
    except ValueError as error:
        raise ConfigurationError(f"{name} must be an integer.") from error


def main() -> None:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    runtime = SimulatorRuntime()
    signal.signal(signal.SIGINT, runtime.stop)
    signal.signal(signal.SIGTERM, runtime.stop)
    runtime.run()


if __name__ == "__main__":
    main()
