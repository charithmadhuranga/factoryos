import json
from pathlib import Path

import pytest

from edgex.bridge.bridge import (
    EventMappingError,
    adapt_simulator_event,
    load_device_mapping,
    load_telemetry_validator,
    normalize_edgex_event,
)


ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def edge_mapping():
    return load_device_mapping(ROOT / "simulator/config/machines.yaml")


@pytest.fixture
def telemetry_validator():
    return load_telemetry_validator(ROOT / "contracts/v1/telemetry.schema.json")


@pytest.fixture
def telemetry_event():
    return {
        "schema_version": 1,
        "event_id": "sim-M001-000001",
        "machine_id": "M001",
        "device_id": "conveyor_motor_01",
        "timestamp": "2026-12-03T12:00:00Z",
        "machine_state": "RUNNING",
        "measurements": {
            "rpm": {"value": 1450, "unit": "rpm", "quality": "GOOD"},
            "temperature": {"value": 54.2, "unit": "Cel", "quality": "GOOD"},
        },
    }


def test_mapping_covers_all_configured_machines(edge_mapping):
    device_by_machine, machine_by_device = edge_mapping

    assert len(device_by_machine) == 10
    assert device_by_machine["M001"] == "conveyor_motor_01"
    assert machine_by_device["power_meter_01"] == "M009"


def test_ingress_adapter_preserves_event_and_uses_device_service_topic(
    edge_mapping, telemetry_validator, telemetry_event
):
    device_by_machine, _ = edge_mapping

    topic, payload = adapt_simulator_event(
        telemetry_event, device_by_machine, telemetry_validator
    )

    assert topic == "factory/edgex/incoming/conveyor_motor_01/telemetry"
    assert payload == {"telemetry": telemetry_event}


@pytest.mark.parametrize("serialize_value", [False, True])
def test_normalizer_preserves_factory_contract_from_edgex_reading(
    edge_mapping, telemetry_validator, telemetry_event, serialize_value
):
    _, machine_by_device = edge_mapping
    reading_value = (
        json.dumps(telemetry_event) if serialize_value else telemetry_event
    )
    edgex_event = {
        "profileName": "FactoryOS-Machine",
        "deviceName": "conveyor_motor_01",
        "readings": [{"resourceName": "telemetry", "value": reading_value}],
    }

    topic, normalized = normalize_edgex_event(
        edgex_event, machine_by_device, telemetry_validator
    )

    assert topic == "factory/telemetry/M001"
    assert normalized == telemetry_event


def test_normalizer_reads_edgex4_object_value(
    edge_mapping, telemetry_validator, telemetry_event
):
    """EdgeX 4.0 app services export Object readings in ``objectValue``."""
    _, machine_by_device = edge_mapping
    edgex_event = {
        "apiVersion": "v3",
        "profileName": "FactoryOS-Machine",
        "deviceName": "conveyor_motor_01",
        "readings": [
            {
                "resourceName": "telemetry",
                "valueType": "Object",
                "value": "",
                "objectValue": telemetry_event,
            }
        ],
    }

    topic, normalized = normalize_edgex_event(
        edgex_event, machine_by_device, telemetry_validator
    )

    assert topic == "factory/telemetry/M001"
    assert normalized == telemetry_event


def test_normalizer_rejects_unprovisioned_or_mismatched_device(
    edge_mapping, telemetry_validator, telemetry_event
):
    _, machine_by_device = edge_mapping
    edgex_event = {
        "profileName": "FactoryOS-Machine",
        "deviceName": "unknown-device",
        "readings": [{"resourceName": "telemetry", "value": telemetry_event}],
    }

    with pytest.raises(EventMappingError, match="unprovisioned"):
        normalize_edgex_event(edgex_event, machine_by_device, telemetry_validator)

    edgex_event["deviceName"] = "conveyor_motor_02"
    with pytest.raises(EventMappingError, match="identities do not match"):
        normalize_edgex_event(edgex_event, machine_by_device, telemetry_validator)


def test_normalizer_rejects_missing_or_duplicate_telemetry_reading(
    edge_mapping, telemetry_validator, telemetry_event
):
    _, machine_by_device = edge_mapping
    edgex_event = {
        "profileName": "FactoryOS-Machine",
        "deviceName": "conveyor_motor_01",
        "readings": [
            {"resourceName": "telemetry", "value": telemetry_event},
            {"resourceName": "telemetry", "value": telemetry_event},
        ],
    }

    with pytest.raises(EventMappingError, match="exactly one"):
        normalize_edgex_event(edgex_event, machine_by_device, telemetry_validator)


def test_ingress_rejects_telemetry_whose_device_id_does_not_match_machine(
    edge_mapping, telemetry_validator, telemetry_event
):
    device_by_machine, _ = edge_mapping
    telemetry_event["device_id"] = "conveyor_motor_02"

    with pytest.raises(EventMappingError, match="identity does not match"):
        adapt_simulator_event(telemetry_event, device_by_machine, telemetry_validator)

