import json
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from factoryos_simulator.command import CommandError, CommandLedger, CommandProcessor
from factoryos_simulator.config import (
    ConfigurationError,
    load_factory_config,
    validate_profile,
)
from factoryos_simulator.model import FactorySimulator, MachineState, MachineSimulator
from factoryos_simulator.state_store import SimulatorStateStore


ROOT = Path(__file__).resolve().parents[1]
SIMULATOR_CONFIG = ROOT / "simulator" / "config"
COMMAND_SCHEMA = ROOT / "contracts" / "v1" / "command.schema.json"


@pytest.fixture
def factory_config():
    return load_factory_config(
        SIMULATOR_CONFIG / "factory.yaml",
        SIMULATOR_CONFIG / "machines.yaml",
    )


@pytest.fixture
def factory(factory_config):
    return FactorySimulator(
        factory_config.machines,
        seed=42,
        thermal_time_constant_sec=factory_config.thermal_time_constant_sec,
    )


def build_command(machine_id="M001", action="STOP", params=None, *, expires_at=None):
    command = {
        "schema_version": 1,
        "command_id": str(uuid.uuid4()),
        "machine_id": machine_id,
        "action": action,
        "params": params or {},
        "issued_by": "test-operator",
        "issued_at": datetime.now(timezone.utc).isoformat(),
    }
    if expires_at is not None:
        command["expires_at"] = expires_at
    return command


def new_processor(factory, tmp_path, state_store=None):
    return CommandProcessor(
        factory,
        CommandLedger(tmp_path / "command-ledger.sqlite3"),
        COMMAND_SCHEMA,
        persist_machine=state_store.save_machine if state_store else None,
        persist_factory=state_store.save if state_store else None,
    )


def test_factory_configuration_defines_all_ten_documented_machines(factory_config):
    assert len(factory_config.machines) == 10
    assert [machine.machine_id for machine in factory_config.machines] == [
        f"M{i:03}" for i in range(1, 11)
    ]
    assert len({machine.device_id for machine in factory_config.machines}) == 10
    assert {machine.machine_id for machine in factory_config.machines} == {
        f"M{i:03}" for i in range(1, 11)
    }


def test_machine_configuration_rejects_duplicate_ids_and_invalid_sensors(tmp_path):
    factory_path = tmp_path / "factory.yaml"
    machines_path = tmp_path / "machines.yaml"
    factory_path.write_text(
        "schema_version: 1\nheartbeat_interval_sec: 5\nthermal_time_constant_sec: 180\n",
        encoding="utf-8",
    )
    machines_path.write_text(
        """
schema_version: 1
machines:
  - machine_id: M001
    device_id: device-one
    name: One
    area: Test
    machine_type: motor
    nominal_rpm: 100
    ambient_temperature: 20
    thermal_rise: 30
    load_factor: 1
    sensors:
      - {name: rpm, unit: rpm, nominal: 100, minimum: 0, maximum: 200, noise: 1}
  - machine_id: M001
    device_id: device-two
    name: Two
    area: Test
    machine_type: motor
    nominal_rpm: 100
    ambient_temperature: 20
    thermal_rise: 30
    load_factor: 1
    sensors:
      - {name: rpm, unit: rpm, nominal: 100, minimum: 0, maximum: 200, noise: 1}
""",
        encoding="utf-8",
    )
    with pytest.raises(ConfigurationError, match="Machine IDs must be unique"):
        load_factory_config(factory_path, machines_path)

    machines_path.write_text(
        """
schema_version: 1
machines:
  - machine_id: M001
    device_id: device-one
    name: One
    area: Test
    machine_type: motor
    nominal_rpm: 100
    ambient_temperature: 20
    thermal_rise: 30
    load_factor: 1
    sensors:
      - {name: rpm, unit: rpm, nominal: 100, minimum: 0, maximum: 200, noise: -1}
""",
        encoding="utf-8",
    )
    with pytest.raises(ConfigurationError, match="nominal, bounds, and noise must be finite"):
        load_factory_config(factory_path, machines_path)


def test_each_machine_event_validates_against_telemetry_contract(factory, load_contract):
    validator = load_contract("telemetry.schema.json")
    events = factory.tick(2.0)
    assert len(events) == 10
    assert all(validator.is_valid(event) for event in events)
    assert len({event["event_id"] for event in events}) == 10
    assert all(event["timestamp"].endswith("Z") for event in events)
    assert all(event["operating_hours"] >= 0 for event in events)


def test_machine_heartbeat_events_validate_against_contract(factory, load_contract):
    validator = load_contract("heartbeat.schema.json")
    heartbeats = factory.heartbeats()
    assert len(heartbeats) == 10
    assert all(validator.is_valid(heartbeat) for heartbeat in heartbeats)


def test_profiles_are_allowlisted_and_seeded_signals_are_repeatable(factory_config):
    first = MachineSimulator(factory_config.machines[0], seed=9, boot_id="test")
    second = MachineSimulator(factory_config.machines[0], seed=9, boot_id="test")
    assert first.step(1, timestamp="2026-12-03T00:00:00Z") == second.step(
        1, timestamp="2026-12-03T00:00:00Z"
    )
    with pytest.raises(ConfigurationError, match="Unknown simulator profile"):
        validate_profile("real_plc")


def test_temperature_profile_ramps_toward_critical_temperature(factory):
    machine = factory.get_machine("M001")
    factory.set_profile("overheating")
    temperatures = []
    for _ in range(12):
        telemetry = machine.step(20, timestamp="2026-12-03T00:00:00Z")
        temperatures.append(telemetry["measurements"]["temperature"]["value"])
    assert temperatures[0] < 96
    assert temperatures[-1] > 75
    assert temperatures == sorted(temperatures)


def test_heavy_load_and_vibration_profiles_affect_measurements(factory_config):
    normal = MachineSimulator(factory_config.machines[0], seed=7, boot_id="same")
    heavy = MachineSimulator(
        factory_config.machines[0], profile="heavy_load", seed=7, boot_id="same"
    )
    normal_event = normal.step(8, timestamp="2026-12-03T00:00:00Z")
    heavy_event = heavy.step(8, timestamp="2026-12-03T00:00:00Z")
    assert (
        heavy_event["measurements"]["rpm"]["value"]
        > normal_event["measurements"]["rpm"]["value"]
    )

    vibration = MachineSimulator(
        factory_config.machines[0], profile="vibration_fault", seed=7, boot_id="same"
    )
    vibration_event = vibration.step(8, timestamp="2026-12-03T00:00:00Z")
    assert (
        vibration_event["measurements"]["vibration"]["value"]
        > normal_event["measurements"]["vibration"]["value"] * 3
    )


def test_profiles_keep_measurements_inside_configured_sensor_ranges(factory_config):
    for profile in (
        "normal",
        "heavy_load",
        "overheating",
        "vibration_fault",
        "sensor_disconnection",
        "emergency_shutdown",
    ):
        factory = FactorySimulator(
            factory_config.machines,
            profile=profile,
            seed=21,
            thermal_time_constant_sec=factory_config.thermal_time_constant_sec,
        )
        for _ in range(10):
            events = factory.tick(20)
            for event in events:
                configured_machine = next(
                    machine
                    for machine in factory_config.machines
                    if machine.machine_id == event["machine_id"]
                )
                configured_sensors = {
                    sensor.name: sensor for sensor in configured_machine.sensors
                }
                for name, reading in event["measurements"].items():
                    sensor = configured_sensors[name]
                    assert sensor.minimum <= reading["value"] <= sensor.maximum


def test_sensor_disconnection_marks_quality_bad_without_fabricating_data(factory):
    factory.set_profile("sensor_disconnection")
    event = factory.tick(2)[0]
    assert event["measurements"]
    assert {reading["quality"] for reading in event["measurements"].values()} == {"BAD"}


def test_emergency_profile_latches_estop_until_profile_reset(factory):
    factory.set_profile("emergency_shutdown")
    machine = factory.get_machine("M001")
    assert machine.state == MachineState.ESTOP
    assert machine.transition("RESET_FAULT") == (False, "INVALID_STATE")
    machine.set_profile("normal")
    assert machine.state == MachineState.ESTOP
    assert machine.transition("RESET_FAULT") == (True, "COMPLETED")
    assert machine.state == MachineState.STOPPED


def test_state_transitions_stop_start_and_reject_invalid_actions(factory):
    machine = factory.get_machine("M001")
    assert machine.transition("STOP") == (True, "COMPLETED")
    assert machine.state == MachineState.STOPPED
    assert machine.transition("START") == (True, "COMPLETED")
    assert machine.state == MachineState.RUNNING
    assert machine.transition("RESET_FAULT") == (False, "INVALID_STATE")


def test_machine_state_and_counters_survive_simulator_restart(factory_config, tmp_path):
    original = FactorySimulator(
        factory_config.machines,
        seed=3,
        thermal_time_constant_sec=factory_config.thermal_time_constant_sec,
    )
    original.tick(120)
    original.set_profile("overheating")
    store = SimulatorStateStore(tmp_path / "state.sqlite3")
    store.save(original)

    restarted = FactorySimulator(
        factory_config.machines,
        seed=3,
        thermal_time_constant_sec=factory_config.thermal_time_constant_sec,
    )
    store.restore(restarted)

    assert restarted.snapshots() == original.snapshots()
    assert store.snapshot_count() == 10


def test_command_is_acked_then_completed_and_deduplicated_after_restart(
    factory, tmp_path, load_contract
):
    state_store = SimulatorStateStore(tmp_path / "simulator-state.sqlite3")
    processor = new_processor(factory, tmp_path, state_store)
    validator = load_contract("command-result.schema.json")
    command = build_command()
    emissions = []

    first = processor.handle(command, emissions.append)
    assert [response["status"] for response in first] == ["ACK", "COMPLETED"]
    assert emissions == first
    assert all(validator.is_valid(response) for response in first)
    assert factory.get_machine("M001").state == MachineState.STOPPED

    restarted_factory = FactorySimulator(
        tuple(machine.config for machine in factory.machines.values()),
        seed=42,
    )
    state_store.restore(restarted_factory)
    restarted_processor = new_processor(restarted_factory, tmp_path, state_store)
    replayed = []
    second = restarted_processor.handle(command, replayed.append)
    assert second == first
    assert replayed == first
    assert restarted_factory.get_machine("M001").state == MachineState.STOPPED


def test_command_rejects_invalid_state_and_persists_failed_result(factory, tmp_path):
    processor = new_processor(factory, tmp_path)
    command = build_command(action="START")
    responses = []
    result = processor.handle(command, responses.append)
    assert [message["status"] for message in result] == ["FAILED"]
    assert result[0]["reason_code"] == "INVALID_STATE"

    factory.get_machine("M001").transition("STOP")
    retried = []
    processor.handle(command, retried.append)
    assert retried == result
    assert factory.get_machine("M001").state == MachineState.STOPPED


def test_command_expiry_and_id_reuse_do_not_trigger_side_effects(factory, tmp_path):
    processor = new_processor(factory, tmp_path)
    expired_time = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
    expired_command = build_command(expires_at=expired_time)
    expired = processor.handle(expired_command, lambda _response: None)
    assert expired[0]["reason_code"] == "COMMAND_EXPIRED"
    assert factory.get_machine("M001").state == MachineState.RUNNING

    command = build_command()
    processor.handle(command, lambda _response: None)
    reused = {**command, "action": "START"}
    rejected = processor.handle(reused, lambda _response: None)
    assert rejected[0]["reason_code"] == "COMMAND_ID_REUSE"
    assert factory.get_machine("M001").state == MachineState.STOPPED


def test_factory_profile_command_is_correlated_idempotent_and_latches_estop(
    factory, factory_config, tmp_path, load_contract
):
    state_store = SimulatorStateStore(tmp_path / "simulator-state.sqlite3")
    processor = new_processor(factory, tmp_path, state_store)
    profile_command = {
        "schema_version": 1,
        "command_id": str(uuid.uuid4()),
        "profile": "emergency_shutdown",
        "issued_by": "test-engineer",
        "issued_at": datetime.now(timezone.utc).isoformat(),
    }
    emissions = []
    responses = processor.handle_profile(profile_command, emissions.append)

    acknowledgements = [r for r in responses if r.get("status") == "ACK"]
    completions = [r for r in responses if r.get("status") == "COMPLETED"]
    state_events = [r for r in responses if r.get("event_type") == "STATE_CHANGED"]
    assert len(acknowledgements) == 10
    assert len(completions) == 10
    assert len(state_events) == 10
    assert all(r["command_id"] == profile_command["command_id"] for r in responses)
    assert all(
        load_contract("command-result.schema.json").is_valid(response)
        for response in acknowledgements + completions
    )
    assert all(
        load_contract("machine-state.schema.json").is_valid(event)
        for event in state_events
    )
    assert all(
        machine.state == MachineState.ESTOP for machine in factory.machines.values()
    )

    restarted = FactorySimulator(
        factory_config.machines,
        seed=42,
        thermal_time_constant_sec=factory_config.thermal_time_constant_sec,
    )
    state_store.restore(restarted)
    replayed = []
    restarted_processor = new_processor(restarted, tmp_path, state_store)
    assert (
        restarted_processor.handle_profile(profile_command, replayed.append)
        == responses
    )
    assert replayed == responses
    assert all(
        machine.state == MachineState.ESTOP for machine in restarted.machines.values()
    )


def test_command_rejects_schema_invalid_and_unknown_machine(factory, tmp_path):
    processor = new_processor(factory, tmp_path)
    with pytest.raises(CommandError, match="schema validation"):
        processor.handle({"command_id": "bad"}, lambda _response: None)

    command = build_command(machine_id="M999")
    with pytest.raises(ValueError, match="Unknown machine"):
        processor.handle(command, lambda _response: None)


def test_power_meter_accumulates_energy_from_measured_power(factory):
    meter = factory.get_machine("M009")
    first = meter.step(3600, timestamp="2026-12-03T00:00:00Z")
    second = meter.step(3600, timestamp="2026-12-03T01:00:00Z")
    assert second["measurements"]["kwh"]["value"] > first["measurements"]["kwh"]["value"]



def test_alarm_defaults_are_parsed_and_ordered(factory_config):
    m001 = next(machine for machine in factory_config.machines if machine.machine_id == "M001")
    temperature = next(sensor for sensor in m001.sensors if sensor.name == "temperature")
    assert temperature.alarm is not None
    assert temperature.alarm.warning_high == 75
    assert temperature.alarm.critical_high == 90
    assert temperature.alarm.hysteresis > 0
    m009 = next(machine for machine in factory_config.machines if machine.machine_id == "M009")
    voltage = next(sensor for sensor in m009.sensors if sensor.name == "voltage")
    assert voltage.alarm.critical_low < voltage.alarm.warning_low < voltage.alarm.warning_high


def test_misordered_alarm_limits_are_rejected(tmp_path):
    machines = (SIMULATOR_CONFIG / "machines.yaml").read_text().replace(
        "warning_high: 75, critical_high: 90", "warning_high: 95, critical_high: 90", 1
    )
    (tmp_path / "machines.yaml").write_text(machines)
    (tmp_path / "factory.yaml").write_text((SIMULATOR_CONFIG / "factory.yaml").read_text())
    with pytest.raises(ConfigurationError, match="ordered"):
        load_factory_config(tmp_path / "factory.yaml", tmp_path / "machines.yaml")


def test_cnc_production_counters_are_cumulative_and_scrap_bounded(factory):
    machine = factory.get_machine("M006")
    previous_produced = 0.0
    for _ in range(400):
        event = machine.step(5.0)
        produced = event["measurements"]["parts_produced"]["value"]
        scrapped = event["measurements"]["parts_scrapped"]["value"]
        assert produced >= previous_produced
        assert 0 <= scrapped <= produced
        assert event["measurements"]["parts_produced"]["unit"] == "count"
        previous_produced = produced
    assert previous_produced > 100
    machine.transition("STOP")
    for _ in range(10):
        stopped_event = machine.step(5.0)
    assert stopped_event["measurements"]["parts_produced"]["value"] == previous_produced


def test_vibration_fault_trips_rotating_machine_and_requires_reset(factory_config):
    factory = FactorySimulator(
        factory_config.machines,
        seed=7,
        fault_trip_after_sec=30,
    )
    factory.set_profile("vibration_fault")
    factory.tick(20)
    assert factory.drain_events() == []
    factory.tick(15)
    events = factory.drain_events()
    tripped = {event["machine_id"] for event in events}
    assert {"M001", "M002", "M006", "M007", "M008"} == tripped
    assert all(event["reason"] == "VIBRATION_TRIP" for event in events)
    assert factory.get_machine("M003").state == MachineState.RUNNING
    machine = factory.get_machine("M001")
    assert machine.state == MachineState.FAULT
    assert machine.transition("START") == (False, "INVALID_STATE")
    assert machine.transition("RESET_FAULT") == (True, "COMPLETED")
    assert machine.transition("START") == (True, "COMPLETED")


def test_state_change_events_validate_against_contract(factory_config, load_contract):
    validator = load_contract("machine-state.schema.json")
    factory = FactorySimulator(factory_config.machines, seed=1, fault_trip_after_sec=1)
    factory.set_profile("vibration_fault")
    factory.tick(2)
    events = factory.drain_events()
    assert events
    for event in events:
        validator.validate(event)


def test_snapshots_without_new_counters_still_restore(factory):
    machine = factory.get_machine("M006")
    snapshot = machine.snapshot()
    for key in ("fault_timer", "parts_produced", "parts_scrapped", "cycle_progress"):
        snapshot.pop(key)
    machine.restore(snapshot)
    assert machine.parts_produced == 0
