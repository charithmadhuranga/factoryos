#include "fos_model.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace fos {

namespace {
bool same(const char* a, const char* b) { return std::strcmp(a, b) == 0; }
}  // namespace

MachineModel::MachineModel(const MachineConfig& config, const FactoryConfig& factory, uint32_t seed)
    : config_(config), factory_(factory), temperature_(config.ambient_temperature), rng_(seed) {}

void MachineModel::set_profile(Profile profile) {
    profile_ = profile;
    if (profile_ == Profile::EMERGENCY_SHUTDOWN) state_ = MachineState::ESTOP;
}

bool MachineModel::transition_allowed(Action action, const char*& reason) const {
    bool allowed;
    switch (action) {
        case Action::START:
            allowed = state_ == MachineState::STOPPED || state_ == MachineState::IDLE;
            break;
        case Action::STOP:
            allowed = state_ == MachineState::RUNNING || state_ == MachineState::IDLE;
            break;
        case Action::RESET_FAULT:
            allowed = state_ == MachineState::FAULT ||
                      (state_ == MachineState::ESTOP && profile_ != Profile::EMERGENCY_SHUTDOWN);
            break;
        default:
            reason = "INVALID_ACTION";
            return false;
    }
    reason = allowed ? "COMPLETED" : "INVALID_STATE";
    return allowed;
}

bool MachineModel::transition(Action action, const char*& reason) {
    if (!transition_allowed(action, reason)) return false;
    state_ = action == Action::START ? MachineState::RUNNING : MachineState::STOPPED;
    reason = "COMPLETED";
    return true;
}

bool MachineModel::local_estop() {
    if (state_ == MachineState::ESTOP) return false;
    state_ = MachineState::ESTOP;
    fault_timer_ = 0.0;
    push_event(StateReason::LOCAL_ESTOP);
    return true;
}

bool MachineModel::has_sensor(const char* name) const {
    for (size_t i = 0; i < config_.sensor_count; ++i) {
        if (same(config_.sensors[i].name, name)) return true;
    }
    return false;
}

void MachineModel::push_event(StateReason reason) {
    if (event_count_ < sizeof(events_) / sizeof(events_[0])) events_[event_count_++] = reason;
}

bool MachineModel::pop_event(StateReason& reason) {
    if (event_count_ == 0) return false;
    reason = events_[0];
    for (uint8_t i = 1; i < event_count_; ++i) events_[i - 1] = events_[i];
    --event_count_;
    return true;
}

void MachineModel::update_fault_trip(double elapsed_seconds) {
    if (factory_.fault_trip_after_sec <= 0 || !has_sensor("vibration") || profile_ != Profile::VIBRATION_FAULT ||
        state_ != MachineState::RUNNING) {
        fault_timer_ = 0.0;
        return;
    }
    fault_timer_ += elapsed_seconds;
    if (fault_timer_ >= factory_.fault_trip_after_sec) {
        fault_timer_ = 0.0;
        state_ = MachineState::FAULT;
        push_event(StateReason::VIBRATION_TRIP);
    }
}

void MachineModel::update_production(double elapsed_seconds) {
    const ProductionConfig& production = config_.production;
    if (!production.enabled || state_ != MachineState::RUNNING) return;
    double multiplier = 1.0;
    if (profile_ == Profile::HEAVY_LOAD) multiplier = 2.0;
    if (profile_ == Profile::OVERHEATING) multiplier = 4.0;
    if (profile_ == Profile::VIBRATION_FAULT) multiplier = 8.0;
    const double scrap_rate = std::min(0.95, production.base_scrap_rate * multiplier);
    std::uniform_real_distribution<double> uniform(0.0, 1.0);
    cycle_progress_ += speed_fraction_ * elapsed_seconds / production.cycle_time_sec;
    while (cycle_progress_ >= 1.0) {
        cycle_progress_ -= 1.0;
        ++parts_produced_;
        if (uniform(rng_) < scrap_rate) ++parts_scrapped_;
    }
}

void MachineModel::step(double elapsed_seconds, Reading& out) {
    update_fault_trip(elapsed_seconds);
    const bool running = state_ == MachineState::RUNNING;
    if (running) {
        speed_fraction_ = std::min(1.0, speed_fraction_ + elapsed_seconds / 8.0);
        operating_hours_ += elapsed_seconds / 3600.0;
    } else {
        speed_fraction_ = std::max(0.0, speed_fraction_ - elapsed_seconds / 5.0);
    }

    double load_multiplier = config_.load_factor * (profile_ == Profile::HEAVY_LOAD ? 1.35 : 1.0);
    if (!running) load_multiplier = 0.0;
    double thermal_multiplier = 1.0;
    if (profile_ == Profile::HEAVY_LOAD) {
        thermal_multiplier = 1.18;
    } else if (profile_ == Profile::OVERHEATING && running) {
        thermal_multiplier = std::max(1.0, (96.0 - config_.ambient_temperature) / std::max(config_.thermal_rise, 1.0));
    }
    const double thermal_target =
        config_.ambient_temperature + config_.thermal_rise * speed_fraction_ * thermal_multiplier;
    const double alpha = std::min(1.0, elapsed_seconds / factory_.thermal_time_constant_sec);
    temperature_ += (thermal_target - temperature_) * alpha;

    const bool heavy = profile_ == Profile::HEAVY_LOAD && running;
    bool kw_computed = false;
    double kw_value = 0.0;
    for (size_t i = 0; i < config_.sensor_count && i < kMaxSensors; ++i) {
        const SensorConfig& sensor = config_.sensors[i];
        const char* name = sensor.name;
        double value;
        if (same(name, "temperature")) {
            value = temperature_;
        } else if (same(name, "rpm")) {
            value = config_.nominal_rpm * speed_fraction_;
            if (heavy) value *= 1.05;
        } else if (same(name, "vibration")) {
            value = sensor.nominal * (0.25 + 0.75 * speed_fraction_);
            if (heavy) {
                value *= 1.3;
            } else if (profile_ == Profile::VIBRATION_FAULT && running) {
                value *= 3.5;
            }
        } else if (same(name, "flow_rate")) {
            value = sensor.nominal * speed_fraction_ * load_multiplier;
        } else if (same(name, "current") || same(name, "kw")) {
            value = running ? sensor.nominal * (0.1 + 0.9 * speed_fraction_) * load_multiplier : 0.0;
        } else if (same(name, "kwh")) {
            double power = 0.0;
            if (kw_computed) {
                power = kw_value;
            } else {
                for (size_t j = 0; j < config_.sensor_count; ++j) {
                    if (same(config_.sensors[j].name, "kw")) power = config_.sensors[j].nominal;
                }
            }
            energy_kwh_ += power * elapsed_seconds / 3600.0;
            value = energy_kwh_;
        } else if (same(name, "pressure")) {
            value = running ? sensor.nominal * (0.5 + 0.5 * speed_fraction_) : 0.0;
            if (heavy) value *= 1.15;
        } else if (same(name, "voltage")) {
            value = sensor.nominal;
        } else if (same(name, "power_factor")) {
            value = sensor.nominal - (heavy ? 0.03 : 0.0);
        } else if (same(name, "parts_produced")) {
            update_production(elapsed_seconds);
            out.values[i] = static_cast<double>(parts_produced_);
            continue;
        } else if (same(name, "parts_scrapped")) {
            out.values[i] = static_cast<double>(parts_scrapped_);
            continue;
        } else {
            value = sensor.nominal;
        }
        if (sensor.noise != 0.0) {
            std::normal_distribution<double> noise(0.0, sensor.noise);
            value += noise(rng_);
        }
        value = std::min(sensor.maximum, std::max(sensor.minimum, value));
        if (same(name, "kw")) {
            kw_computed = true;
            kw_value = value;
        }
        out.values[i] = value;
    }
    ++sequence_;
    out.bad_quality = profile_ == Profile::SENSOR_DISCONNECTION;
}

MachineSnapshot MachineModel::snapshot() const {
    MachineSnapshot s{};
    s.magic = kSnapshotMagic;
    s.version = kSnapshotVersion;
    s.state = static_cast<uint8_t>(state_);
    s.profile = static_cast<uint8_t>(profile_);
    s.operating_hours = operating_hours_;
    s.speed_fraction = speed_fraction_;
    s.temperature = temperature_;
    s.energy_kwh = energy_kwh_;
    s.fault_timer = fault_timer_;
    s.cycle_progress = cycle_progress_;
    s.sequence = sequence_;
    s.parts_produced = parts_produced_;
    s.parts_scrapped = parts_scrapped_;
    return s;
}

bool MachineModel::restore(const MachineSnapshot& s) {
    if (s.magic != kSnapshotMagic || s.version != kSnapshotVersion) return false;
    if (s.state > static_cast<uint8_t>(MachineState::ESTOP)) return false;
    if (s.profile > static_cast<uint8_t>(Profile::EMERGENCY_SHUTDOWN)) return false;
    const double numbers[] = {s.operating_hours, s.speed_fraction, s.temperature,
                              s.energy_kwh,      s.fault_timer,    s.cycle_progress};
    for (double value : numbers) {
        if (!std::isfinite(value)) return false;
    }
    if (s.operating_hours < 0 || s.speed_fraction < 0 || s.speed_fraction > 1 || s.energy_kwh < 0 ||
        s.fault_timer < 0 || s.cycle_progress < 0 || s.cycle_progress >= 1 || s.parts_scrapped > s.parts_produced) {
        return false;
    }
    for (size_t i = 0; i < config_.sensor_count; ++i) {
        const SensorConfig& sensor = config_.sensors[i];
        if (same(sensor.name, "temperature") && (s.temperature < sensor.minimum || s.temperature > sensor.maximum)) {
            return false;
        }
    }
    state_ = static_cast<MachineState>(s.state);
    profile_ = static_cast<Profile>(s.profile);
    operating_hours_ = s.operating_hours;
    speed_fraction_ = s.speed_fraction;
    temperature_ = s.temperature;
    energy_kwh_ = s.energy_kwh;
    fault_timer_ = s.fault_timer;
    cycle_progress_ = s.cycle_progress;
    sequence_ = s.sequence;
    parts_produced_ = s.parts_produced;
    parts_scrapped_ = s.parts_scrapped;
    return true;
}

}  // namespace fos
