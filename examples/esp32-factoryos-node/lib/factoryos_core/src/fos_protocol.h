// MQTT topics, contract messages (contracts/v1), and command processing for
// the ESP32 device simulator. Mirrors simulator/factoryos_simulator/command.py:
//
// - Commands are validated against command.schema.json /
//   simulator-profile.schema.json; invalid commands are logged and dropped.
// - QoS 1 is at-least-once: a repeated command_id replays the recorded
//   responses instead of acting twice; a reused ID with a different payload
//   fails with COMMAND_ID_REUSE.
// - ACK means accepted, not done: COMPLETED/FAILED follows separately.
// - Expired commands fail with COMMAND_EXPIRED and change nothing.
#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>
#include <vector>

#include "fos_model.h"

namespace fos {

struct OutMessage {
    std::string topic;
    std::string payload;
};
using Outbox = std::vector<OutMessage>;

struct Runtime {
    std::function<int64_t()> now_ms;     // UTC wall clock, epoch milliseconds
    std::function<uint32_t()> random32;  // hardware RNG on the device
};

struct HeartbeatDetails {
    int rssi_dbm;
    uint32_t free_heap_bytes;
    uint32_t uptime_sec;
    const char* firmware_version;
};

std::string telemetry_topic(const char* machine_id);
std::string state_topic(const char* machine_id);
std::string command_topic(const char* machine_id);
std::string heartbeat_topic(const char* machine_id);
extern const char* const kProfileTopic;

std::string random_hex(const Runtime& runtime, size_t length);
std::string telemetry_json(const MachineModel& machine, const Reading& reading, const std::string& boot_id,
                           int64_t now_ms);
std::string state_event_json(const MachineModel& machine, StateReason reason, const char* command_id,
                             const std::string& event_suffix, int64_t now_ms);
std::string heartbeat_json(const char* machine_id, int64_t now_ms, const HeartbeatDetails& details);

class CommandProcessor {
public:
    enum class Result { PROCESSED, REPLAYED, REJECTED, IGNORED };
    static constexpr size_t kLedgerSize = 32;

    CommandProcessor(MachineModel* const* machines, size_t count, Runtime runtime);

    // factory/machines/{id}/command. IGNORED when the machine is not ours.
    Result handle_machine_command(const char* topic, const char* payload, size_t length, Outbox& out,
                                  std::string& error);
    // factory/simulator/profile: applies to every machine this device owns.
    Result handle_profile_command(const char* payload, size_t length, Outbox& out, std::string& error);

    // Bit i set: machine i changed state/profile in the last call (persist it).
    uint32_t take_changed_mask();

private:
    struct LedgerEntry {
        bool used = false;
        std::string command_id;
        uint32_t fingerprint = 0;
        Outbox responses;
    };

    MachineModel* find_machine(const char* machine_id, size_t& index) const;
    LedgerEntry* find_entry(const std::string& command_id);
    void record(const std::string& command_id, uint32_t fingerprint, const Outbox& responses);
    std::string result_json(const char* command_id, const MachineModel& machine, const char* status,
                            const char* reason_code, bool include_profile) const;

    MachineModel* const* machines_;
    size_t count_;
    Runtime runtime_;
    LedgerEntry ledger_[kLedgerSize];
    size_t next_slot_ = 0;
    uint32_t changed_mask_ = 0;
};

// Exposed for tests.
bool is_uuid(const char* text);
bool is_machine_id(const char* text);
uint32_t fnv1a(const char* data, size_t length);

}  // namespace fos
