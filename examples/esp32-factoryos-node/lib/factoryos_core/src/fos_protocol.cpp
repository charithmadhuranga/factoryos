#include "fos_protocol.h"

#include <ArduinoJson.h>

#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstring>

#include "fos_time.h"

namespace fos {

const char* const kProfileTopic = "factory/simulator/profile";

namespace {

double round_to(double value, double scale) { return std::round(value * scale) / scale; }

size_t utf8_length(const char* text) {
    size_t count = 0;
    for (const unsigned char* p = reinterpret_cast<const unsigned char*>(text); *p; ++p) {
        if ((*p & 0xC0) != 0x80) ++count;
    }
    return count;
}

bool only_keys(JsonObjectConst object, const char* const* allowed, size_t allowed_count) {
    for (JsonPairConst pair : object) {
        bool found = false;
        for (size_t i = 0; i < allowed_count; ++i) {
            if (std::strcmp(pair.key().c_str(), allowed[i]) == 0) found = true;
        }
        if (!found) return false;
    }
    return true;
}

bool valid_schema_version(JsonVariantConst value) { return value.is<int>() && value.as<int>() == 1; }

bool valid_datetime(JsonVariantConst value, int64_t* epoch_ms = nullptr) {
    if (!value.is<const char*>()) return false;
    int64_t parsed;
    if (!parse_rfc3339_ms(value.as<const char*>(), parsed)) return false;
    if (epoch_ms) *epoch_ms = parsed;
    return true;
}

bool valid_issuer(JsonVariantConst value) {
    if (!value.is<const char*>()) return false;
    const size_t length = utf8_length(value.as<const char*>());
    return length >= 1 && length <= 100;
}

std::string serialize(const JsonDocument& document) {
    std::string out;
    serializeJson(document, out);
    return out;
}

}  // namespace

bool is_uuid(const char* text) {
    if (text == nullptr || std::strlen(text) != 36) return false;
    for (size_t i = 0; i < 36; ++i) {
        const bool dash = i == 8 || i == 13 || i == 18 || i == 23;
        if (dash ? text[i] != '-' : !std::isxdigit(static_cast<unsigned char>(text[i]))) return false;
    }
    return true;
}

bool is_machine_id(const char* text) {
    return text != nullptr && std::strlen(text) == 4 && text[0] == 'M' && std::isdigit(static_cast<unsigned char>(text[1])) &&
           std::isdigit(static_cast<unsigned char>(text[2])) && std::isdigit(static_cast<unsigned char>(text[3]));
}

uint32_t fnv1a(const char* data, size_t length) {
    uint32_t hash = 2166136261u;
    for (size_t i = 0; i < length; ++i) {
        hash ^= static_cast<uint8_t>(data[i]);
        hash *= 16777619u;
    }
    return hash;
}

std::string telemetry_topic(const char* machine_id) {
    return std::string("factory/simulator/machine/") + machine_id + "/telemetry";
}
std::string state_topic(const char* machine_id) { return std::string("factory/machines/") + machine_id + "/state"; }
std::string command_topic(const char* machine_id) { return std::string("factory/machines/") + machine_id + "/command"; }
std::string heartbeat_topic(const char* machine_id) {
    return std::string("factory/system/heartbeat/esp32/") + machine_id;
}

std::string random_hex(const Runtime& runtime, size_t length) {
    static const char kHex[] = "0123456789abcdef";
    std::string out;
    out.reserve(length);
    while (out.size() < length) {
        uint32_t value = runtime.random32();
        for (int i = 0; i < 8 && out.size() < length; ++i) {
            out.push_back(kHex[value & 0xF]);
            value >>= 4;
        }
    }
    return out;
}

std::string telemetry_json(const MachineModel& machine, const Reading& reading, const std::string& boot_id,
                           int64_t now_ms) {
    const MachineConfig& config = machine.config();
    char event_id[96];
    std::snprintf(event_id, sizeof(event_id), "esp32-%s-%s-%012llu", config.machine_id, boot_id.c_str(),
                  static_cast<unsigned long long>(machine.sequence()));
    JsonDocument document;
    document["schema_version"] = 1;
    document["event_id"] = event_id;
    document["machine_id"] = config.machine_id;
    document["device_id"] = config.device_id;
    document["timestamp"] = format_utc_ms(now_ms);
    document["machine_state"] = to_string(machine.state());
    document["operating_hours"] = round_to(machine.operating_hours(), 1e6);
    JsonObject measurements = document["measurements"].to<JsonObject>();
    const char* quality = reading.bad_quality ? "BAD" : "GOOD";
    for (size_t i = 0; i < config.sensor_count && i < kMaxSensors; ++i) {
        JsonObject measurement = measurements[config.sensors[i].name].to<JsonObject>();
        measurement["value"] = round_to(reading.values[i], 1e4);
        measurement["unit"] = config.sensors[i].unit;
        measurement["quality"] = quality;
    }
    return serialize(document);
}

std::string state_event_json(const MachineModel& machine, StateReason reason, const char* command_id,
                             const std::string& event_suffix, int64_t now_ms) {
    JsonDocument document;
    document["schema_version"] = 1;
    document["event_type"] = "STATE_CHANGED";
    document["event_id"] = std::string("esp32-state-") + machine.config().machine_id + "-" + event_suffix;
    document["machine_id"] = machine.config().machine_id;
    document["machine_state"] = to_string(machine.state());
    document["profile"] = to_string(machine.profile());
    document["reason"] = to_string(reason);
    document["timestamp"] = format_utc_ms(now_ms);
    if (command_id != nullptr) document["command_id"] = command_id;
    return serialize(document);
}

std::string heartbeat_json(const char* machine_id, int64_t now_ms, const HeartbeatDetails& details) {
    JsonDocument document;
    document["schema_version"] = 1;
    document["source"] = "esp32";
    document["machine_id"] = machine_id;
    document["timestamp"] = format_utc_ms(now_ms);
    document["status"] = "HEALTHY";
    JsonObject extra = document["details"].to<JsonObject>();
    extra["rssi_dbm"] = details.rssi_dbm;
    extra["free_heap_bytes"] = details.free_heap_bytes;
    extra["uptime_sec"] = details.uptime_sec;
    extra["firmware"] = details.firmware_version;
    return serialize(document);
}

CommandProcessor::CommandProcessor(MachineModel* const* machines, size_t count, Runtime runtime)
    : machines_(machines), count_(count), runtime_(std::move(runtime)) {}

uint32_t CommandProcessor::take_changed_mask() {
    const uint32_t mask = changed_mask_;
    changed_mask_ = 0;
    return mask;
}

MachineModel* CommandProcessor::find_machine(const char* machine_id, size_t& index) const {
    for (size_t i = 0; i < count_; ++i) {
        if (std::strcmp(machines_[i]->config().machine_id, machine_id) == 0) {
            index = i;
            return machines_[i];
        }
    }
    return nullptr;
}

CommandProcessor::LedgerEntry* CommandProcessor::find_entry(const std::string& command_id) {
    for (LedgerEntry& entry : ledger_) {
        if (entry.used && entry.command_id == command_id) return &entry;
    }
    return nullptr;
}

void CommandProcessor::record(const std::string& command_id, uint32_t fingerprint, const Outbox& responses) {
    LedgerEntry& entry = ledger_[next_slot_];
    next_slot_ = (next_slot_ + 1) % kLedgerSize;
    entry.used = true;
    entry.command_id = command_id;
    entry.fingerprint = fingerprint;
    entry.responses = responses;
}

std::string CommandProcessor::result_json(const char* command_id, const MachineModel& machine, const char* status,
                                          const char* reason_code, bool include_profile) const {
    JsonDocument document;
    document["schema_version"] = 1;
    document["command_id"] = command_id;
    document["machine_id"] = machine.config().machine_id;
    document["status"] = status;
    document["machine_state"] = to_string(machine.state());
    if (include_profile) document["profile"] = to_string(machine.profile());
    document["timestamp"] = format_utc_ms(runtime_.now_ms());
    if (reason_code != nullptr) document["reason_code"] = reason_code;
    return serialize(document);
}

CommandProcessor::Result CommandProcessor::handle_machine_command(const char* topic, const char* payload,
                                                                  size_t length, Outbox& out, std::string& error) {
    // factory/machines/{id}/command
    static const char kPrefix[] = "factory/machines/";
    static const char kSuffix[] = "/command";
    const size_t topic_length = std::strlen(topic);
    const size_t prefix_length = sizeof(kPrefix) - 1;
    const size_t suffix_length = sizeof(kSuffix) - 1;
    if (topic_length != prefix_length + 4 + suffix_length || std::strncmp(topic, kPrefix, prefix_length) != 0 ||
        std::strcmp(topic + prefix_length + 4, kSuffix) != 0) {
        error = "unexpected command topic";
        return Result::REJECTED;
    }
    const std::string topic_machine(topic + prefix_length, 4);
    size_t index = 0;
    MachineModel* machine = find_machine(topic_machine.c_str(), index);
    if (machine == nullptr) return Result::IGNORED;

    JsonDocument document;
    if (deserializeJson(document, payload, length) || !document.is<JsonObjectConst>()) {
        error = "command is not a JSON object";
        return Result::REJECTED;
    }
    JsonObjectConst command = document.as<JsonObjectConst>();
    static const char* const kAllowed[] = {"schema_version", "command_id", "machine_id", "action",
                                           "params",         "issued_by",  "issued_at",  "expires_at"};
    Action action;
    int64_t expires_ms = 0;
    const bool has_expiry = command["expires_at"].is<const char*>();
    if (!only_keys(command, kAllowed, sizeof(kAllowed) / sizeof(kAllowed[0])) ||
        !valid_schema_version(command["schema_version"]) || !is_uuid(command["command_id"].as<const char*>()) ||
        !is_machine_id(command["machine_id"].as<const char*>()) ||
        !parse_action(command["action"].as<const char*>(), action) || !command["params"].is<JsonObjectConst>() ||
        !valid_issuer(command["issued_by"]) || !valid_datetime(command["issued_at"]) ||
        (!command["expires_at"].isNull() && !valid_datetime(command["expires_at"], &expires_ms))) {
        error = "command failed schema validation";
        return Result::REJECTED;
    }
    if (topic_machine != command["machine_id"].as<const char*>()) {
        error = "command machine_id does not match topic";
        return Result::REJECTED;
    }
    JsonObjectConst params = command["params"].as<JsonObjectConst>();
    Profile requested_profile = Profile::NORMAL;
    if (action == Action::SET_PROFILE) {
        static const char* const kProfileParams[] = {"profile"};
        if (params.size() != 1 || !only_keys(params, kProfileParams, 1) ||
            !parse_profile(params["profile"].as<const char*>(), requested_profile)) {
            error = "SET_PROFILE params must be {profile}";
            return Result::REJECTED;
        }
    } else if (params.size() != 0) {
        error = "params must be empty for this action";
        return Result::REJECTED;
    }

    const std::string command_id = command["command_id"].as<const char*>();
    const uint32_t fingerprint = fnv1a(payload, length);
    if (LedgerEntry* entry = find_entry(command_id)) {
        if (entry->fingerprint != fingerprint) {
            out.push_back({state_topic(machine->config().machine_id),
                           result_json(command_id.c_str(), *machine, "FAILED", "COMMAND_ID_REUSE", false)});
            return Result::REPLAYED;
        }
        out.insert(out.end(), entry->responses.begin(), entry->responses.end());
        return Result::REPLAYED;
    }

    const std::string topic_out = state_topic(machine->config().machine_id);
    Outbox responses;
    if (has_expiry && expires_ms <= runtime_.now_ms()) {
        responses.push_back({topic_out, result_json(command_id.c_str(), *machine, "FAILED", "COMMAND_EXPIRED", false)});
    } else {
        const char* reason = nullptr;
        const bool allowed =
            action == Action::SET_PROFILE ? true : machine->transition_allowed(action, reason);
        if (!allowed) {
            responses.push_back({topic_out, result_json(command_id.c_str(), *machine, "FAILED", reason, false)});
        } else {
            responses.push_back({topic_out, result_json(command_id.c_str(), *machine, "ACK", nullptr, false)});
            bool changed = true;
            if (action == Action::SET_PROFILE) {
                machine->set_profile(requested_profile);
            } else {
                changed = machine->transition(action, reason);
            }
            if (changed) {
                changed_mask_ |= 1u << index;
                responses.push_back(
                    {topic_out, result_json(command_id.c_str(), *machine, "COMPLETED", nullptr, false)});
            } else {
                responses.push_back({topic_out, result_json(command_id.c_str(), *machine, "FAILED", reason, false)});
            }
        }
    }
    record(command_id, fingerprint, responses);
    out.insert(out.end(), responses.begin(), responses.end());
    return Result::PROCESSED;
}

CommandProcessor::Result CommandProcessor::handle_profile_command(const char* payload, size_t length, Outbox& out,
                                                                  std::string& error) {
    JsonDocument document;
    if (deserializeJson(document, payload, length) || !document.is<JsonObjectConst>()) {
        error = "profile command is not a JSON object";
        return Result::REJECTED;
    }
    JsonObjectConst command = document.as<JsonObjectConst>();
    static const char* const kAllowed[] = {"schema_version", "command_id", "profile",
                                           "issued_by",      "issued_at",  "expires_at"};
    Profile profile;
    int64_t expires_ms = 0;
    const bool has_expiry = command["expires_at"].is<const char*>();
    if (!only_keys(command, kAllowed, sizeof(kAllowed) / sizeof(kAllowed[0])) ||
        !valid_schema_version(command["schema_version"]) || !is_uuid(command["command_id"].as<const char*>()) ||
        !parse_profile(command["profile"].as<const char*>(), profile) || !valid_issuer(command["issued_by"]) ||
        !valid_datetime(command["issued_at"]) ||
        (!command["expires_at"].isNull() && !valid_datetime(command["expires_at"], &expires_ms))) {
        error = "profile command failed schema validation";
        return Result::REJECTED;
    }
    if (count_ == 0) return Result::IGNORED;

    const std::string command_id = command["command_id"].as<const char*>();
    const uint32_t fingerprint = fnv1a(payload, length);
    if (LedgerEntry* entry = find_entry(command_id)) {
        if (entry->fingerprint != fingerprint) {
            for (size_t i = 0; i < count_; ++i) {
                out.push_back({state_topic(machines_[i]->config().machine_id),
                               result_json(command_id.c_str(), *machines_[i], "FAILED", "COMMAND_ID_REUSE", true)});
            }
            return Result::REPLAYED;
        }
        out.insert(out.end(), entry->responses.begin(), entry->responses.end());
        return Result::REPLAYED;
    }

    Outbox responses;
    if (has_expiry && expires_ms <= runtime_.now_ms()) {
        for (size_t i = 0; i < count_; ++i) {
            responses.push_back({state_topic(machines_[i]->config().machine_id),
                                 result_json(command_id.c_str(), *machines_[i], "FAILED", "COMMAND_EXPIRED", true)});
        }
    } else {
        MachineState previous_state[kMaxMachines];
        Profile previous_profile[kMaxMachines];
        for (size_t i = 0; i < count_; ++i) {
            previous_state[i] = machines_[i]->state();
            previous_profile[i] = machines_[i]->profile();
            responses.push_back({state_topic(machines_[i]->config().machine_id),
                                 result_json(command_id.c_str(), *machines_[i], "ACK", nullptr, true)});
        }
        for (size_t i = 0; i < count_; ++i) machines_[i]->set_profile(profile);
        for (size_t i = 0; i < count_; ++i) {
            responses.push_back({state_topic(machines_[i]->config().machine_id),
                                 result_json(command_id.c_str(), *machines_[i], "COMPLETED", nullptr, true)});
        }
        for (size_t i = 0; i < count_; ++i) {
            changed_mask_ |= 1u << i;
            if (previous_state[i] != machines_[i]->state() || previous_profile[i] != machines_[i]->profile()) {
                responses.push_back({state_topic(machines_[i]->config().machine_id),
                                     state_event_json(*machines_[i], StateReason::PROFILE_CHANGED, command_id.c_str(),
                                                      random_hex(runtime_, 32), runtime_.now_ms())});
            }
        }
    }
    record(command_id, fingerprint, responses);
    out.insert(out.end(), responses.begin(), responses.end());
    return Result::PROCESSED;
}

}  // namespace fos
