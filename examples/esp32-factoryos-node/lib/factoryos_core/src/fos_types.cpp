#include "fos_types.h"

#include <cstring>

namespace fos {

namespace {
const char* const kStates[] = {"RUNNING", "IDLE", "STOPPED", "FAULT", "ESTOP"};
const char* const kProfiles[] = {
    "normal", "heavy_load", "overheating", "vibration_fault", "sensor_disconnection", "emergency_shutdown",
};
const char* const kActions[] = {"START", "STOP", "RESET_FAULT", "SET_PROFILE"};
const char* const kReasons[] = {"PROFILE_CHANGED", "VIBRATION_TRIP", "COMMAND", "LOCAL_ESTOP"};

template <typename T, size_t N>
bool parse_enum(const char* text, const char* const (&names)[N], T& out) {
    if (text == nullptr) return false;
    for (size_t i = 0; i < N; ++i) {
        if (std::strcmp(text, names[i]) == 0) {
            out = static_cast<T>(i);
            return true;
        }
    }
    return false;
}
}  // namespace

const char* to_string(MachineState state) { return kStates[static_cast<size_t>(state)]; }
const char* to_string(Profile profile) { return kProfiles[static_cast<size_t>(profile)]; }
const char* to_string(StateReason reason) { return kReasons[static_cast<size_t>(reason)]; }
bool parse_state(const char* text, MachineState& out) { return parse_enum(text, kStates, out); }
bool parse_profile(const char* text, Profile& out) { return parse_enum(text, kProfiles, out); }
bool parse_action(const char* text, Action& out) { return parse_enum(text, kActions, out); }

}  // namespace fos
