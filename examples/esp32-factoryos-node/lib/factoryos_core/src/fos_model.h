// Simulated machine: a port of simulator/factoryos_simulator/model.py so a
// machine behaves the same whether the bundled simulator or an ESP32 runs it.
#pragma once

#include <cstdint>
#include <random>

#include "fos_types.h"

namespace fos {

struct Reading {
    double values[kMaxSensors];
    bool bad_quality;
};

// Persisted between reboots so cumulative counters (kWh, parts, hours) never
// go backwards, which the energy and production rollups rely on.
struct MachineSnapshot {
    uint32_t magic;
    uint16_t version;
    uint8_t state;
    uint8_t profile;
    double operating_hours;
    double speed_fraction;
    double temperature;
    double energy_kwh;
    double fault_timer;
    double cycle_progress;
    uint64_t sequence;
    uint32_t parts_produced;
    uint32_t parts_scrapped;
};

constexpr uint32_t kSnapshotMagic = 0x464F5331;  // "FOS1"
constexpr uint16_t kSnapshotVersion = 1;

class MachineModel {
public:
    MachineModel(const MachineConfig& config, const FactoryConfig& factory, uint32_t seed);

    const MachineConfig& config() const { return config_; }
    MachineState state() const { return state_; }
    Profile profile() const { return profile_; }
    double operating_hours() const { return operating_hours_; }
    double temperature() const { return temperature_; }
    double speed_fraction() const { return speed_fraction_; }
    uint64_t sequence() const { return sequence_; }

    void set_profile(Profile profile);
    // Returns the contract reason code ("COMPLETED" or a failure code).
    bool transition_allowed(Action action, const char*& reason) const;
    bool transition(Action action, const char*& reason);
    // Simulated local E-stop input (the board's BOOT button). Returns true when
    // the state changed and a LOCAL_ESTOP state event is pending.
    bool local_estop();

    // Advances the model by elapsed_seconds and fills one reading per sensor.
    void step(double elapsed_seconds, Reading& out);

    // State events raised by the model itself (vibration trip, local E-stop).
    bool pop_event(StateReason& reason);

    MachineSnapshot snapshot() const;
    // Validates and applies a snapshot; leaves the model unchanged on failure.
    bool restore(const MachineSnapshot& snapshot);

private:
    void update_fault_trip(double elapsed_seconds);
    void update_production(double elapsed_seconds);
    bool has_sensor(const char* name) const;
    void push_event(StateReason reason);

    const MachineConfig& config_;
    const FactoryConfig& factory_;
    MachineState state_ = MachineState::RUNNING;
    Profile profile_ = Profile::NORMAL;
    double operating_hours_ = 0.0;
    double speed_fraction_ = 0.0;
    double temperature_;
    double energy_kwh_ = 0.0;
    double fault_timer_ = 0.0;
    double cycle_progress_ = 0.0;
    uint64_t sequence_ = 0;
    uint32_t parts_produced_ = 0;
    uint32_t parts_scrapped_ = 0;
    std::mt19937 rng_;
    StateReason events_[4];
    uint8_t event_count_ = 0;
};

}  // namespace fos
