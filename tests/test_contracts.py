from datetime import datetime, timezone
from uuid import uuid4

import pytest


def timestamp() -> str:
    return datetime.now(timezone.utc).isoformat()


def valid_telemetry() -> dict:
    return {
        "schema_version": 1,
        "event_id": "sim-M001-000042",
        "machine_id": "M001",
        "device_id": "conveyor_motor_01",
        "timestamp": timestamp(),
        "machine_state": "RUNNING",
        "measurements": {
            "temperature": {"value": 54.2, "unit": "Cel", "quality": "GOOD"},
            "vibration": {"value": 2.4, "unit": "mm/s", "quality": "GOOD"},
            "rpm": {"value": 1450, "unit": "rpm", "quality": "GOOD"},
        },
    }


def test_all_contracts_are_valid_json_schema(load_contract):
    for contract in (
        "telemetry.schema.json",
        "heartbeat.schema.json",
        "command.schema.json",
        "command-result.schema.json",
        "machine-state.schema.json",
        "simulator-profile.schema.json",
        "alarm-transition.schema.json",
        "automation-event.schema.json",
    ):
        load_contract(contract)


def test_telemetry_accepts_good_event_and_rejects_bad_identity_or_quality(load_contract):
    validator = load_contract("telemetry.schema.json")
    event = valid_telemetry()
    assert validator.is_valid(event)

    bad_machine = {**event, "machine_id": "M1"}
    assert not validator.is_valid(bad_machine)

    bad_measurement = {
        **event,
        "measurements": {
            "temperature": {"value": 54.2, "unit": "Cel", "quality": "PERFECT"}
        },
    }
    assert not validator.is_valid(bad_measurement)

    with_extra_field = {**event, "untrusted": True}
    assert not validator.is_valid(with_extra_field)


def test_heartbeat_requires_exactly_one_machine_or_service(load_contract):
    validator = load_contract("heartbeat.schema.json")
    common = {
        "schema_version": 1,
        "source": "simulator",
        "timestamp": timestamp(),
        "status": "HEALTHY",
    }

    assert validator.is_valid({**common, "machine_id": "M001"})
    assert validator.is_valid({**common, "service_name": "simulator"})
    assert not validator.is_valid(common)
    assert not validator.is_valid(
        {**common, "machine_id": "M001", "service_name": "simulator"}
    )


def test_command_enforces_allowlisted_action_parameters(load_contract):
    validator = load_contract("command.schema.json")
    command = {
        "schema_version": 1,
        "command_id": str(uuid4()),
        "machine_id": "M001",
        "action": "SET_PROFILE",
        "params": {"profile": "overheating"},
        "issued_by": "operator",
        "issued_at": timestamp(),
    }
    assert validator.is_valid(command)

    invalid_profile = {**command, "params": {"profile": "production"}}
    assert not validator.is_valid(invalid_profile)

    invalid_action = {**command, "action": "EXECUTE_SCRIPT"}
    assert not validator.is_valid(invalid_action)

    unexpected_param = {
        **command,
        "action": "STOP",
        "params": {"override_interlock": True},
    }
    assert not validator.is_valid(unexpected_param)


def test_failed_command_result_requires_reason_code(load_contract):
    validator = load_contract("command-result.schema.json")
    result = {
        "schema_version": 1,
        "command_id": str(uuid4()),
        "machine_id": "M001",
        "status": "FAILED",
        "machine_state": "FAULT",
        "timestamp": timestamp(),
    }
    assert not validator.is_valid(result)
    assert validator.is_valid({**result, "reason_code": "INVALID_STATE"})

    ack = {**result, "status": "ACK"}
    assert validator.is_valid(ack)


def test_simulator_profile_and_state_events_validate(load_contract):
    profile_validator = load_contract("simulator-profile.schema.json")
    state_validator = load_contract("machine-state.schema.json")
    assert profile_validator.is_valid(
        {
            "schema_version": 1,
            "command_id": str(uuid4()),
            "profile": "emergency_shutdown",
            "issued_by": "operator",
            "issued_at": timestamp(),
        }
    )
    assert not profile_validator.is_valid(
        {
            "schema_version": 1,
            "command_id": str(uuid4()),
            "profile": "real_machine_control",
            "issued_by": "operator",
            "issued_at": timestamp(),
        }
    )
    assert state_validator.is_valid(
        {
            "schema_version": 1,
            "event_type": "STATE_CHANGED",
            "event_id": "sim-state-M001-event-1",
            "machine_id": "M001",
            "machine_state": "ESTOP",
            "profile": "emergency_shutdown",
            "timestamp": timestamp(),
        }
    )


@pytest.mark.parametrize("transition", ["ACTIVE", "ACKNOWLEDGED", "RESOLVED"])
def test_alarm_transition_contract(load_contract, transition):
    validator = load_contract("alarm-transition.schema.json")
    event = {
        "schema_version": 1,
        "event_id": "alarm-M001-0001",
        "alarm_id": str(uuid4()),
        "machine_id": "M001",
        "sensor_id": "M001-temperature",
        "transition": transition,
        "severity": "WARNING",
        "message": "Temperature high",
        "value_recorded": 76.0,
        "occurred_by": None,
        "timestamp": timestamp(),
    }
    assert validator.is_valid(event)
    assert not validator.is_valid({**event, "transition": "CLEARED"})


def test_automation_event_contract_captures_version_and_execution_result(load_contract):
    validator = load_contract("automation-event.schema.json")
    event = {
        "schema_version": 1,
        "event_id": "execution-001",
        "rule_id": str(uuid4()),
        "rule_version": 2,
        "trigger_event_id": "sim-M001-000042",
        "correlation_id": "corr-001",
        "status": "SUCCEEDED",
        "started_at": timestamp(),
        "completed_at": timestamp(),
        "summary": "Simulator command completed",
    }
    assert validator.is_valid(event)
    assert not validator.is_valid({**event, "status": "SUCCESS"})
