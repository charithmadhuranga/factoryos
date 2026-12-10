// FactoryOS ESP32 device simulator: configuration types and contract enums.
//
// This library has no Arduino dependency so it can be unit-tested on the host
// (pio test -e native). Everything here is simulated; no type in this library
// represents or drives physical equipment.
#pragma once

#include <cstddef>
#include <cstdint>

namespace fos {

constexpr size_t kMaxSensors = 8;
constexpr size_t kMaxMachines = 4;

struct SensorConfig {
    const char* name;
    const char* unit;
    double nominal;
    double minimum;
    double maximum;
    double noise;
};

struct ProductionConfig {
    bool enabled;
    double cycle_time_sec;
    double base_scrap_rate;
};

struct MachineConfig {
    const char* machine_id;
    const char* device_id;
    const char* name;
    double nominal_rpm;
    double ambient_temperature;
    double thermal_rise;
    double load_factor;
    const SensorConfig* sensors;
    size_t sensor_count;
    ProductionConfig production;
};

struct FactoryConfig {
    double heartbeat_interval_sec;
    double thermal_time_constant_sec;
    double fault_trip_after_sec;  // <= 0 disables the vibration trip
    uint32_t telemetry_interval_ms;
};

// contracts/v1 enums.
enum class MachineState : uint8_t { RUNNING, IDLE, STOPPED, FAULT, ESTOP };
enum class Profile : uint8_t {
    NORMAL,
    HEAVY_LOAD,
    OVERHEATING,
    VIBRATION_FAULT,
    SENSOR_DISCONNECTION,
    EMERGENCY_SHUTDOWN,
};
enum class Action : uint8_t { START, STOP, RESET_FAULT, SET_PROFILE };
// machine-state.schema.json "reason".
enum class StateReason : uint8_t { PROFILE_CHANGED, VIBRATION_TRIP, COMMAND, LOCAL_ESTOP };

const char* to_string(MachineState state);
const char* to_string(Profile profile);
const char* to_string(StateReason reason);
bool parse_state(const char* text, MachineState& out);
bool parse_profile(const char* text, Profile& out);
bool parse_action(const char* text, Action& out);

}  // namespace fos
