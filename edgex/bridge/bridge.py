from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

import paho.mqtt.client as mqtt
import yaml
from jsonschema import Draft202012Validator, FormatChecker

LOGGER = logging.getLogger("factoryos.edgex.bridge")
DEFAULT_RAW_TOPIC = "factory/simulator/machine/+/telemetry"
DEFAULT_DEVICE_TOPIC_PREFIX = "factory/edgex/incoming"
DEFAULT_EXPORT_TOPIC = "factory/edgex/export"
DEFAULT_NORMALIZED_TOPIC_PREFIX = "factory/telemetry"
QOS = 1


class EventMappingError(ValueError):
    """Raised when an EdgeX or simulator message cannot be mapped safely."""


def load_device_mapping(config_path: Path) -> tuple[dict[str, str], dict[str, str]]:
    try:
        config = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError) as error:
        raise EventMappingError(f"Unable to load machine mapping: {error}") from error

    machines = config.get("machines") if isinstance(config, dict) else None
    if not isinstance(machines, list) or not machines:
        raise EventMappingError("Machine mapping must contain a non-empty machines list.")

    device_by_machine: dict[str, str] = {}
    machine_by_device: dict[str, str] = {}
    for machine in machines:
        if not isinstance(machine, dict):
            raise EventMappingError("Every machine mapping entry must be an object.")
        machine_id = machine.get("machine_id")
        device_id = machine.get("device_id")
        if not isinstance(machine_id, str) or not isinstance(device_id, str):
            raise EventMappingError("Machine mapping requires machine_id and device_id.")
        if machine_id in device_by_machine or device_id in machine_by_device:
            raise EventMappingError("Machine and device identifiers must be unique.")
        device_by_machine[machine_id] = device_id
        machine_by_device[device_id] = machine_id
    return device_by_machine, machine_by_device


def load_telemetry_validator(schema_path: Path) -> Draft202012Validator:
    try:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise EventMappingError(f"Unable to load telemetry contract: {error}") from error
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema, format_checker=FormatChecker())


def adapt_simulator_event(
    payload: dict[str, Any],
    device_by_machine: dict[str, str],
    validator: Draft202012Validator,
) -> tuple[str, dict[str, Any]]:
    _validate_telemetry(payload, validator)
    machine_id = payload["machine_id"]
    device_id = device_by_machine.get(machine_id)
    if device_id is None or payload["device_id"] != device_id:
        raise EventMappingError("Telemetry identity does not match configured machine mapping.")
    topic = f"{DEFAULT_DEVICE_TOPIC_PREFIX}/{device_id}/telemetry"
    return topic, {"telemetry": payload}


def normalize_edgex_event(
    payload: dict[str, Any],
    machine_by_device: dict[str, str],
    validator: Draft202012Validator,
) -> tuple[str, dict[str, Any]]:
    if payload.get("profileName") != "FactoryOS-Machine":
        raise EventMappingError("EdgeX event does not use the FactoryOS machine profile.")
    device_id = payload.get("deviceName")
    machine_id = machine_by_device.get(device_id) if isinstance(device_id, str) else None
    if machine_id is None:
        raise EventMappingError("EdgeX event references an unprovisioned device.")

    readings = payload.get("readings")
    if not isinstance(readings, list):
        raise EventMappingError("EdgeX event is missing its readings list.")
    telemetry_readings = [
        reading
        for reading in readings
        if isinstance(reading, dict) and reading.get("resourceName") == "telemetry"
    ]
    if len(telemetry_readings) != 1:
        raise EventMappingError("EdgeX event must contain exactly one telemetry reading.")

    reading = telemetry_readings[0]
    # EdgeX 4 carries Object readings in ``objectValue``; ``value`` is the
    # string form used by older services and test fixtures.
    event = reading.get("objectValue")
    if event is None:
        event = reading.get("value")
    if isinstance(event, str):
        try:
            event = json.loads(event)
        except json.JSONDecodeError as error:
            raise EventMappingError("EdgeX telemetry reading is not valid JSON.") from error
    if not isinstance(event, dict):
        raise EventMappingError("EdgeX telemetry reading must contain a JSON object.")

    _validate_telemetry(event, validator)
    if event["device_id"] != device_id or event["machine_id"] != machine_id:
        raise EventMappingError("EdgeX and FactoryOS event identities do not match.")
    return f"{DEFAULT_NORMALIZED_TOPIC_PREFIX}/{machine_id}", event


def _validate_telemetry(
    event: dict[str, Any], validator: Draft202012Validator
) -> None:
    errors = sorted(
        validator.iter_errors(event),
        key=lambda error: tuple(str(part) for part in error.absolute_path),
    )
    if errors:
        error = errors[0]
        location = ".".join(str(part) for part in error.absolute_path) or "event"
        raise EventMappingError(f"Invalid telemetry at {location}: {error.message}")


def _message_object(payload: bytes) -> dict[str, Any]:
    try:
        value = json.loads(payload)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise EventMappingError("MQTT payload is not valid JSON.") from error
    if not isinstance(value, dict):
        raise EventMappingError("MQTT payload must be a JSON object.")
    return value


def _mqtt_client(client_id: str, username: str, password: str) -> mqtt.Client:
    client = mqtt.Client(
        callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
        client_id=client_id,
        clean_session=False,
        protocol=mqtt.MQTTv311,
    )
    client.username_pw_set(username, password)
    client.reconnect_delay_set(min_delay=1, max_delay=30)
    return client


def _publish(client: mqtt.Client, topic: str, payload: dict[str, Any]) -> None:
    result = client.publish(topic, json.dumps(payload, separators=(",", ":")), qos=QOS)
    if result.rc != mqtt.MQTT_ERR_SUCCESS:
        LOGGER.error("Unable to queue EdgeX bridge output to %s (rc=%s)", topic, result.rc)


def run_ingress_bridge(
    host: str,
    port: int,
    username: str,
    password: str,
    device_by_machine: dict[str, str],
    validator: Draft202012Validator,
) -> None:
    client = _mqtt_client("factoryos-edgex-ingress", username, password)

    def on_connect(
        connected_client: mqtt.Client,
        _userdata: object,
        _flags: object,
        reason_code: mqtt.ReasonCode,
        _properties: object,
    ) -> None:
        if reason_code.is_failure:
            LOGGER.error("EdgeX ingress bridge MQTT connection rejected: %s", reason_code)
            return
        result, _message_id = connected_client.subscribe(DEFAULT_RAW_TOPIC, qos=QOS)
        if result != mqtt.MQTT_ERR_SUCCESS:
            LOGGER.error("Unable to subscribe to simulator telemetry (rc=%s)", result)
            return
        LOGGER.info("Subscribed to simulator telemetry input")

    def on_message(
        connected_client: mqtt.Client, _userdata: object, message: mqtt.MQTTMessage
    ) -> None:
        try:
            event = _message_object(message.payload)
            topic, adapted_event = adapt_simulator_event(
                event, device_by_machine, validator
            )
        except EventMappingError as error:
            LOGGER.warning("Discarded invalid simulator telemetry: %s", error)
            return
        _publish(connected_client, topic, adapted_event)

    client.on_connect = on_connect
    client.on_message = on_message
    client.connect(host, port, keepalive=60)
    client.loop_forever(retry_first_connection=True)


def run_normalizer(
    host: str,
    port: int,
    username: str,
    password: str,
    machine_by_device: dict[str, str],
    validator: Draft202012Validator,
) -> None:
    client = _mqtt_client("factoryos-edgex-normalizer", username, password)

    def on_connect(
        connected_client: mqtt.Client,
        _userdata: object,
        _flags: object,
        reason_code: mqtt.ReasonCode,
        _properties: object,
    ) -> None:
        if reason_code.is_failure:
            LOGGER.error("EdgeX normalizer MQTT connection rejected: %s", reason_code)
            return
        result, _message_id = connected_client.subscribe(DEFAULT_EXPORT_TOPIC, qos=QOS)
        if result != mqtt.MQTT_ERR_SUCCESS:
            LOGGER.error("Unable to subscribe to EdgeX export topic (rc=%s)", result)
            return
        LOGGER.info("Subscribed to EdgeX export input")

    def on_message(
        connected_client: mqtt.Client, _userdata: object, message: mqtt.MQTTMessage
    ) -> None:
        try:
            event = _message_object(message.payload)
            topic, normalized_event = normalize_edgex_event(
                event, machine_by_device, validator
            )
        except EventMappingError as error:
            LOGGER.warning("Discarded unmappable EdgeX event: %s", error)
            return
        _publish(connected_client, topic, normalized_event)

    client.on_connect = on_connect
    client.on_message = on_message
    client.connect(host, port, keepalive=60)
    client.loop_forever(retry_first_connection=True)


def main() -> None:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    config_path = Path(os.environ.get("MACHINES_CONFIG", "/config/machines.yaml"))
    schema_path = Path(os.environ.get("TELEMETRY_SCHEMA", "/contracts/v1/telemetry.schema.json"))
    device_by_machine, machine_by_device = load_device_mapping(config_path)
    validator = load_telemetry_validator(schema_path)
    host = os.environ.get("MQTT_HOST", "mosquitto")
    port = int(os.environ.get("MQTT_PORT", "1883"))
    username = os.environ["MQTT_USERNAME"]
    password = os.environ["MQTT_PASSWORD"]

    mode = os.environ.get("BRIDGE_MODE", "ingress")
    if mode == "ingress":
        run_ingress_bridge(host, port, username, password, device_by_machine, validator)
    elif mode == "normalize":
        run_normalizer(host, port, username, password, machine_by_device, validator)
    else:
        raise ValueError(f"Unsupported BRIDGE_MODE: {mode}")


if __name__ == "__main__":
    main()
