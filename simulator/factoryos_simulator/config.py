from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml


PROFILES = {
    "normal",
    "heavy_load",
    "overheating",
    "vibration_fault",
    "sensor_disconnection",
    "emergency_shutdown",
}


class ConfigurationError(ValueError):
    """Raised when simulator configuration is invalid."""


ALARM_LIMIT_KEYS = ("critical_low", "warning_low", "warning_high", "critical_high")


@dataclass(frozen=True)
class AlarmConfig:
    """Default alarm limits; the application database owns the effective values."""

    warning_low: float | None = None
    critical_low: float | None = None
    warning_high: float | None = None
    critical_high: float | None = None
    hysteresis: float = 0.0
    cooldown_sec: int = 0


@dataclass(frozen=True)
class SensorConfig:
    name: str
    unit: str
    nominal: float
    minimum: float
    maximum: float
    noise: float
    alarm: AlarmConfig | None = None


@dataclass(frozen=True)
class ProductionConfig:
    cycle_time_sec: float
    base_scrap_rate: float


@dataclass(frozen=True)
class MachineConfig:
    machine_id: str
    device_id: str
    name: str
    area: str
    machine_type: str
    nominal_rpm: float
    ambient_temperature: float
    thermal_rise: float
    load_factor: float
    sensors: tuple[SensorConfig, ...]
    production: ProductionConfig | None = None


@dataclass(frozen=True)
class FactoryConfig:
    heartbeat_interval_sec: float
    thermal_time_constant_sec: float
    machines: tuple[MachineConfig, ...]
    fault_trip_after_sec: float | None = None


def _read_yaml(path: Path) -> dict[str, Any]:
    try:
        contents = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError) as error:
        raise ConfigurationError(f"Unable to load {path}: {error}") from error
    if not isinstance(contents, dict):
        raise ConfigurationError(f"{path} must contain a YAML object.")
    return contents


def load_factory_config(factory_path: Path, machines_path: Path) -> FactoryConfig:
    factory = _read_yaml(factory_path)
    machines_document = _read_yaml(machines_path)
    if factory.get("schema_version") != 1 or machines_document.get("schema_version") != 1:
        raise ConfigurationError("Only simulator config schema version 1 is supported.")

    heartbeat_interval = factory.get("heartbeat_interval_sec")
    thermal_time_constant = factory.get("thermal_time_constant_sec")
    if not isinstance(heartbeat_interval, (int, float)) or heartbeat_interval <= 0:
        raise ConfigurationError("heartbeat_interval_sec must be positive.")
    if not isinstance(thermal_time_constant, (int, float)) or thermal_time_constant <= 0:
        raise ConfigurationError("thermal_time_constant_sec must be positive.")

    fault_trip_after = factory.get("fault_trip_after_sec")
    if fault_trip_after is not None and (
        not isinstance(fault_trip_after, (int, float))
        or isinstance(fault_trip_after, bool)
        or not 0 < fault_trip_after < float("inf")
    ):
        raise ConfigurationError("fault_trip_after_sec must be a positive number.")

    raw_machines = machines_document.get("machines")
    if not isinstance(raw_machines, list) or not raw_machines:
        raise ConfigurationError("machines.yaml must define a non-empty machines list.")

    machines = tuple(_parse_machine(item) for item in raw_machines)
    ids = [machine.machine_id for machine in machines]
    device_ids = [machine.device_id for machine in machines]
    if len(set(ids)) != len(ids):
        raise ConfigurationError("Machine IDs must be unique.")
    if len(set(device_ids)) != len(device_ids):
        raise ConfigurationError("Device IDs must be unique.")
    return FactoryConfig(
        heartbeat_interval_sec=float(heartbeat_interval),
        thermal_time_constant_sec=float(thermal_time_constant),
        machines=machines,
        fault_trip_after_sec=None if fault_trip_after is None else float(fault_trip_after),
    )


def parse_machine_exclusions(
    raw: str | None, machines: tuple[MachineConfig, ...]
) -> frozenset[str]:
    """Parses SIMULATOR_EXCLUDE_MACHINES: machine IDs simulated by an external device.

    Unknown IDs are rejected so a typo cannot leave a machine simulated twice.
    """
    if raw is None or not raw.strip():
        return frozenset()
    requested = [item.strip() for item in raw.split(",") if item.strip()]
    configured = {machine.machine_id for machine in machines}
    unknown = sorted(set(requested) - configured)
    if unknown:
        raise ConfigurationError(
            f"SIMULATOR_EXCLUDE_MACHINES names unconfigured machines: {', '.join(unknown)}."
        )
    return frozenset(requested)


def _parse_machine(raw: Any) -> MachineConfig:
    if not isinstance(raw, dict):
        raise ConfigurationError("Every machine entry must be an object.")
    machine_id = raw.get("machine_id")
    device_id = raw.get("device_id")
    if not isinstance(machine_id, str) or not _is_machine_id(machine_id):
        raise ConfigurationError(f"Invalid machine_id: {machine_id!r}.")
    required_strings = ("device_id", "name", "area", "machine_type")
    for key in required_strings:
        if not isinstance(raw.get(key), str) or not raw[key].strip():
            raise ConfigurationError(f"{machine_id}: {key} must be a non-empty string.")

    numeric_fields = (
        "nominal_rpm",
        "ambient_temperature",
        "thermal_rise",
        "load_factor",
    )
    for key in numeric_fields:
        value = raw.get(key)
        if not isinstance(value, (int, float)) or not float("-inf") < value < float("inf"):
            raise ConfigurationError(f"{machine_id}: {key} must be a finite number.")
    if raw["nominal_rpm"] < 0 or raw["thermal_rise"] < 0 or raw["load_factor"] <= 0:
        raise ConfigurationError(f"{machine_id}: machine nominal values are out of range.")

    raw_sensors = raw.get("sensors")
    if not isinstance(raw_sensors, list) or not raw_sensors:
        raise ConfigurationError(f"{machine_id}: at least one sensor is required.")
    sensors: list[SensorConfig] = []
    seen_sensor_names: set[str] = set()
    for sensor in raw_sensors:
        if not isinstance(sensor, dict):
            raise ConfigurationError(f"{machine_id}: sensor entries must be objects.")
        name, unit = sensor.get("name"), sensor.get("unit")
        nominal = sensor.get("nominal")
        minimum = sensor.get("minimum")
        maximum = sensor.get("maximum")
        noise = sensor.get("noise", 0.0)
        if not isinstance(name, str) or not name or not isinstance(unit, str) or not unit:
            raise ConfigurationError(f"{machine_id}: sensor name and unit are required.")
        if name in seen_sensor_names:
            raise ConfigurationError(f"{machine_id}: sensor {name!r} is duplicated.")
        if (
            not isinstance(nominal, (int, float))
            or not isinstance(minimum, (int, float))
            or not isinstance(maximum, (int, float))
            or not isinstance(noise, (int, float))
            or not float("-inf") < nominal < float("inf")
            or not float("-inf") < minimum < float("inf")
            or not float("-inf") < maximum < float("inf")
            or not float("-inf") < noise < float("inf")
            or noise < 0
        ):
            raise ConfigurationError(
                f"{machine_id}.{name}: nominal, bounds, and noise must be finite."
            )
        if minimum > nominal or nominal > maximum:
            raise ConfigurationError(
                f"{machine_id}.{name}: nominal value must be within sensor bounds."
            )
        seen_sensor_names.add(name)
        sensors.append(
            SensorConfig(
                name=name,
                unit=unit,
                nominal=float(nominal),
                minimum=float(minimum),
                maximum=float(maximum),
                noise=float(noise),
                alarm=_parse_alarm(machine_id, name, sensor.get("alarm")),
            )
        )

    production = _parse_production(machine_id, raw.get("production"), seen_sensor_names)

    return MachineConfig(
        machine_id=machine_id,
        device_id=device_id,
        name=raw["name"],
        area=raw["area"],
        machine_type=raw["machine_type"],
        nominal_rpm=float(raw["nominal_rpm"]),
        ambient_temperature=float(raw["ambient_temperature"]),
        thermal_rise=float(raw["thermal_rise"]),
        load_factor=float(raw["load_factor"]),
        sensors=tuple(sensors),
        production=production,
    )


def _finite_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and float("-inf") < value < float("inf")
    )


def _parse_alarm(machine_id: str, sensor_name: str, raw: Any) -> AlarmConfig | None:
    if raw is None:
        return None
    label = f"{machine_id}.{sensor_name} alarm"
    if not isinstance(raw, dict):
        raise ConfigurationError(f"{label} must be an object.")
    unknown = set(raw) - {*ALARM_LIMIT_KEYS, "hysteresis", "cooldown_sec"}
    if unknown:
        raise ConfigurationError(f"{label} has unknown keys: {sorted(unknown)}.")
    limits: dict[str, float | None] = {}
    for key in ALARM_LIMIT_KEYS:
        value = raw.get(key)
        if value is not None and not _finite_number(value):
            raise ConfigurationError(f"{label}: {key} must be a finite number.")
        limits[key] = None if value is None else float(value)
    if all(value is None for value in limits.values()):
        raise ConfigurationError(f"{label} must define at least one limit.")
    ordered = [limits[key] for key in ALARM_LIMIT_KEYS if limits[key] is not None]
    if ordered != sorted(ordered):
        raise ConfigurationError(
            f"{label}: limits must be ordered critical_low <= warning_low < warning_high <= critical_high."
        )
    hysteresis = raw.get("hysteresis", 0)
    cooldown = raw.get("cooldown_sec", 0)
    if not _finite_number(hysteresis) or hysteresis < 0:
        raise ConfigurationError(f"{label}: hysteresis must be a non-negative number.")
    if not isinstance(cooldown, int) or isinstance(cooldown, bool) or cooldown < 0:
        raise ConfigurationError(f"{label}: cooldown_sec must be a non-negative integer.")
    return AlarmConfig(
        warning_low=limits["warning_low"],
        critical_low=limits["critical_low"],
        warning_high=limits["warning_high"],
        critical_high=limits["critical_high"],
        hysteresis=float(hysteresis),
        cooldown_sec=cooldown,
    )


def _parse_production(
    machine_id: str, raw: Any, sensor_names: set[str]
) -> ProductionConfig | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ConfigurationError(f"{machine_id}: production must be an object.")
    cycle_time = raw.get("cycle_time_sec")
    scrap_rate = raw.get("base_scrap_rate")
    if not _finite_number(cycle_time) or cycle_time <= 0:
        raise ConfigurationError(f"{machine_id}: production.cycle_time_sec must be positive.")
    if not _finite_number(scrap_rate) or not 0 <= scrap_rate < 1:
        raise ConfigurationError(
            f"{machine_id}: production.base_scrap_rate must be in [0, 1)."
        )
    if not {"parts_produced", "parts_scrapped"} <= sensor_names:
        raise ConfigurationError(
            f"{machine_id}: production requires parts_produced and parts_scrapped sensors."
        )
    return ProductionConfig(cycle_time_sec=float(cycle_time), base_scrap_rate=float(scrap_rate))


def validate_profile(profile: Any) -> str:
    if not isinstance(profile, str) or profile not in PROFILES:
        allowed = ", ".join(sorted(PROFILES))
        raise ConfigurationError(f"Unknown simulator profile {profile!r}; expected one of {allowed}.")
    return profile


def _is_machine_id(value: str) -> bool:
    return len(value) == 4 and value[0] == "M" and value[1:].isdigit()
