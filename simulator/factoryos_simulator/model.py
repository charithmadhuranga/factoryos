from __future__ import annotations

import random
import math
import uuid
from datetime import datetime, timezone
from enum import StrEnum
from typing import Any

from .config import MachineConfig, PROFILES, validate_profile


class MachineState(StrEnum):
    RUNNING = "RUNNING"
    IDLE = "IDLE"
    STOPPED = "STOPPED"
    FAULT = "FAULT"
    ESTOP = "ESTOP"


class SimulatorProfile(StrEnum):
    NORMAL = "normal"
    HEAVY_LOAD = "heavy_load"
    OVERHEATING = "overheating"
    VIBRATION_FAULT = "vibration_fault"
    SENSOR_DISCONNECTION = "sensor_disconnection"
    EMERGENCY_SHUTDOWN = "emergency_shutdown"


def utc_timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class MachineSimulator:
    def __init__(
        self,
        config: MachineConfig,
        *,
        profile: str = "normal",
        seed: int | None = None,
        boot_id: str | None = None,
        thermal_time_constant_sec: float = 180.0,
        fault_trip_after_sec: float | None = None,
    ) -> None:
        self.config = config
        self.profile = validate_profile(profile)
        self.state = MachineState.RUNNING
        self.operating_hours = 0.0
        self.speed_fraction = 0.0
        self.temperature = config.ambient_temperature
        self.energy_kwh = 0.0
        self.sequence = 0
        self.boot_id = boot_id or uuid.uuid4().hex
        self.rng = random.Random(seed)
        self.thermal_time_constant_sec = thermal_time_constant_sec
        self.fault_trip_after_sec = fault_trip_after_sec
        self.fault_timer = 0.0
        self.parts_produced = 0
        self.parts_scrapped = 0
        self.cycle_progress = 0.0
        self.pending_events: list[dict[str, Any]] = []

    def set_profile(self, profile: str) -> None:
        self.profile = validate_profile(profile)
        if self.profile == SimulatorProfile.EMERGENCY_SHUTDOWN:
            self.state = MachineState.ESTOP

    def transition_allowed(self, action: str) -> tuple[bool, str]:
        if action == "START":
            allowed = self.state in (MachineState.STOPPED, MachineState.IDLE)
        elif action == "STOP":
            allowed = self.state in (MachineState.RUNNING, MachineState.IDLE)
        elif action == "RESET_FAULT":
            allowed = self.state == MachineState.FAULT or (
                self.state == MachineState.ESTOP
                and self.profile != SimulatorProfile.EMERGENCY_SHUTDOWN
            )
        else:
            return False, "INVALID_ACTION"
        return (True, "COMPLETED") if allowed else (False, "INVALID_STATE")

    def transition(self, action: str) -> tuple[bool, str]:
        allowed, reason = self.transition_allowed(action)
        if not allowed:
            return False, reason
        if action == "START":
            self.state = MachineState.RUNNING
        elif action == "STOP":
            self.state = MachineState.STOPPED
        else:
            self.state = MachineState.STOPPED
        return True, "COMPLETED"

    def snapshot(self) -> dict[str, Any]:
        return {
            "state": self.state.value,
            "profile": self.profile,
            "operating_hours": self.operating_hours,
            "speed_fraction": self.speed_fraction,
            "temperature": self.temperature,
            "energy_kwh": self.energy_kwh,
            "sequence": self.sequence,
            "fault_timer": self.fault_timer,
            "parts_produced": self.parts_produced,
            "parts_scrapped": self.parts_scrapped,
            "cycle_progress": self.cycle_progress,
        }

    def restore(self, snapshot: dict[str, Any]) -> None:
        try:
            state = MachineState(snapshot["state"])
            profile = validate_profile(snapshot["profile"])
            operating_hours = float(snapshot["operating_hours"])
            speed_fraction = float(snapshot["speed_fraction"])
            temperature = float(snapshot["temperature"])
            energy_kwh = float(snapshot["energy_kwh"])
            sequence = int(snapshot["sequence"])
            # Counters added after the first release default to zero for older snapshots.
            fault_timer = float(snapshot.get("fault_timer", 0.0))
            parts_produced = int(snapshot.get("parts_produced", 0))
            parts_scrapped = int(snapshot.get("parts_scrapped", 0))
            cycle_progress = float(snapshot.get("cycle_progress", 0.0))
        except (KeyError, TypeError, ValueError) as error:
            raise ValueError(f"Invalid persisted state for {self.config.machine_id}.") from error
        numeric_values = (
            operating_hours,
            speed_fraction,
            temperature,
            energy_kwh,
            fault_timer,
            cycle_progress,
        )
        if not all(math.isfinite(value) for value in numeric_values):
            raise ValueError(f"Non-finite persisted state for {self.config.machine_id}.")
        if (
            operating_hours < 0
            or not 0 <= speed_fraction <= 1
            or energy_kwh < 0
            or sequence < 0
            or fault_timer < 0
            or not 0 <= cycle_progress < 1
            or not 0 <= parts_scrapped <= parts_produced
        ):
            raise ValueError(f"Out-of-range persisted state for {self.config.machine_id}.")
        temperature_sensors = [
            sensor for sensor in self.config.sensors if sensor.name == "temperature"
        ]
        if temperature_sensors and not (
            temperature_sensors[0].minimum
            <= temperature
            <= temperature_sensors[0].maximum
        ):
            raise ValueError(f"Persisted temperature is out of range for {self.config.machine_id}.")
        self.state = state
        self.profile = profile
        self.operating_hours = operating_hours
        self.speed_fraction = speed_fraction
        self.temperature = temperature
        self.energy_kwh = energy_kwh
        self.sequence = sequence
        self.fault_timer = fault_timer
        self.parts_produced = parts_produced
        self.parts_scrapped = parts_scrapped
        self.cycle_progress = cycle_progress

    def drain_events(self) -> list[dict[str, Any]]:
        events, self.pending_events = self.pending_events, []
        return events

    def state_event(self, *, reason: str, command_id: str | None = None) -> dict[str, Any]:
        event: dict[str, Any] = {
            "schema_version": 1,
            "event_type": "STATE_CHANGED",
            "event_id": f"sim-state-{self.config.machine_id}-{uuid.uuid4().hex}",
            "machine_id": self.config.machine_id,
            "machine_state": self.state.value,
            "profile": self.profile,
            "reason": reason,
            "timestamp": utc_timestamp(),
        }
        if command_id is not None:
            event["command_id"] = command_id
        return event

    def _update_fault_trip(self, elapsed_seconds: float) -> None:
        has_vibration = any(sensor.name == "vibration" for sensor in self.config.sensors)
        if (
            self.fault_trip_after_sec is None
            or not has_vibration
            or self.profile != SimulatorProfile.VIBRATION_FAULT
            or self.state != MachineState.RUNNING
        ):
            self.fault_timer = 0.0
            return
        self.fault_timer += elapsed_seconds
        if self.fault_timer >= self.fault_trip_after_sec:
            self.fault_timer = 0.0
            self.state = MachineState.FAULT
            self.pending_events.append(self.state_event(reason="VIBRATION_TRIP"))

    def _update_production(self, elapsed_seconds: float) -> None:
        production = self.config.production
        if production is None or self.state != MachineState.RUNNING:
            return
        scrap_multiplier = {
            SimulatorProfile.HEAVY_LOAD: 2.0,
            SimulatorProfile.OVERHEATING: 4.0,
            SimulatorProfile.VIBRATION_FAULT: 8.0,
        }.get(self.profile, 1.0)
        scrap_rate = min(0.95, production.base_scrap_rate * scrap_multiplier)
        self.cycle_progress += self.speed_fraction * elapsed_seconds / production.cycle_time_sec
        while self.cycle_progress >= 1.0:
            self.cycle_progress -= 1.0
            self.parts_produced += 1
            if self.rng.random() < scrap_rate:
                self.parts_scrapped += 1

    def step(self, elapsed_seconds: float, *, timestamp: str | None = None) -> dict[str, Any]:
        if elapsed_seconds <= 0 or not float("-inf") < elapsed_seconds < float("inf"):
            raise ValueError("elapsed_seconds must be finite and greater than zero.")

        self._update_fault_trip(elapsed_seconds)
        profile = self.profile
        running = self.state == MachineState.RUNNING
        if running:
            self.speed_fraction = min(1.0, self.speed_fraction + elapsed_seconds / 8.0)
            self.operating_hours += elapsed_seconds / 3600.0
        else:
            self.speed_fraction = max(0.0, self.speed_fraction - elapsed_seconds / 5.0)

        load_multiplier = self.config.load_factor * (
            1.35 if profile == "heavy_load" else 1.0
        )
        if not running:
            load_multiplier = 0.0
        thermal_multiplier = 1.0
        if profile == "heavy_load":
            thermal_multiplier = 1.18
        elif profile == "overheating" and running:
            thermal_multiplier = max(
                1.0,
                (96.0 - self.config.ambient_temperature) / max(self.config.thermal_rise, 1.0),
            )
        thermal_target = self.config.ambient_temperature + (
            self.config.thermal_rise * self.speed_fraction * thermal_multiplier
        )
        alpha = min(1.0, elapsed_seconds / self.thermal_time_constant_sec)
        self.temperature += (thermal_target - self.temperature) * alpha

        raw_values: dict[str, float] = {}
        for sensor in self.config.sensors:
            name = sensor.name
            if name == "temperature":
                value = self.temperature
            elif name == "rpm":
                value = self.config.nominal_rpm * self.speed_fraction
                if profile == "heavy_load" and running:
                    value *= 1.05
            elif name == "vibration":
                value = sensor.nominal * (0.25 + 0.75 * self.speed_fraction)
                if profile == "heavy_load" and running:
                    value *= 1.3
                elif profile == "vibration_fault" and running:
                    value *= 3.5
            elif name == "flow_rate":
                value = sensor.nominal * self.speed_fraction * load_multiplier
            elif name in ("current", "kw"):
                value = sensor.nominal * (0.1 + 0.9 * self.speed_fraction) if running else 0.0
                if running:
                    value *= load_multiplier
            elif name == "kwh":
                energy_power = raw_values.get(
                    "kw",
                    next(
                        (item.nominal for item in self.config.sensors if item.name == "kw"),
                        0.0,
                    ),
                )
                self.energy_kwh += energy_power * elapsed_seconds / 3600.0
                value = self.energy_kwh
            elif name == "pressure":
                value = sensor.nominal * (0.5 + 0.5 * self.speed_fraction) if running else 0.0
                if profile == "heavy_load" and running:
                    value *= 1.15
            elif name == "voltage":
                value = sensor.nominal
            elif name == "power_factor":
                value = sensor.nominal - (0.03 if profile == "heavy_load" and running else 0.0)
            elif name in ("parts_produced", "parts_scrapped"):
                if name == "parts_produced":
                    self._update_production(elapsed_seconds)
                raw_values[name] = float(getattr(self, name))
                continue
            else:
                value = sensor.nominal

            if sensor.noise:
                value += self.rng.gauss(0.0, sensor.noise)
            raw_values[name] = min(sensor.maximum, max(sensor.minimum, value))

        self.sequence += 1
        quality = "BAD" if profile == "sensor_disconnection" else "GOOD"
        return {
            "schema_version": 1,
            "event_id": f"sim-{self.config.machine_id}-{self.boot_id}-{self.sequence:012d}",
            "machine_id": self.config.machine_id,
            "device_id": self.config.device_id,
            "timestamp": timestamp or utc_timestamp(),
            "machine_state": self.state.value,
            "operating_hours": round(self.operating_hours, 6),
            "measurements": {
                sensor.name: {
                    "value": round(raw_values[sensor.name], 4),
                    "unit": sensor.unit,
                    "quality": quality,
                }
                for sensor in self.config.sensors
            },
        }

    def heartbeat(self, *, timestamp: str | None = None) -> dict[str, Any]:
        return {
            "schema_version": 1,
            "source": "simulator",
            "machine_id": self.config.machine_id,
            "timestamp": timestamp or utc_timestamp(),
            "status": "HEALTHY",
        }

    def is_valid_profile(self, profile: str) -> bool:
        return profile in PROFILES


class FactorySimulator:
    def __init__(
        self,
        machines: tuple[MachineConfig, ...],
        *,
        profile: str = "normal",
        seed: int | None = None,
        thermal_time_constant_sec: float = 180.0,
        fault_trip_after_sec: float | None = None,
    ) -> None:
        validate_profile(profile)
        self.profile = profile
        self.machines = {
            machine.machine_id: MachineSimulator(
                machine,
                profile=profile,
                seed=None if seed is None else seed + index,
                thermal_time_constant_sec=thermal_time_constant_sec,
                fault_trip_after_sec=fault_trip_after_sec,
            )
            for index, machine in enumerate(machines)
        }

    def set_profile(self, profile: str) -> None:
        validate_profile(profile)
        self.profile = profile
        for machine in self.machines.values():
            machine.set_profile(profile)

    def tick(self, elapsed_seconds: float) -> list[dict[str, Any]]:
        return [machine.step(elapsed_seconds) for machine in self.machines.values()]

    def drain_events(self) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        for machine in self.machines.values():
            events.extend(machine.drain_events())
        return events

    def heartbeats(self) -> list[dict[str, Any]]:
        return [machine.heartbeat() for machine in self.machines.values()]

    def snapshots(self) -> dict[str, dict[str, Any]]:
        return {
            machine_id: machine.snapshot()
            for machine_id, machine in self.machines.items()
        }

    def restore(self, snapshots: dict[str, dict[str, Any]]) -> None:
        unknown_machines = set(snapshots) - set(self.machines)
        if unknown_machines:
            raise ValueError(
                f"Persisted state contains unconfigured machines: {sorted(unknown_machines)}."
            )
        for machine_id, snapshot in snapshots.items():
            if not isinstance(snapshot, dict):
                raise ValueError(f"Invalid persisted state for {machine_id}.")
            self.machines[machine_id].restore(snapshot)

    def get_machine(self, machine_id: str) -> MachineSimulator:
        try:
            return self.machines[machine_id]
        except KeyError as error:
            raise ValueError(f"Unknown machine {machine_id!r}.") from error

