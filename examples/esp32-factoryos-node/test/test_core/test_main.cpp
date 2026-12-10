// Host-side tests for the ESP32 simulator core: pio test -e native
//
// When FOS_CONTRACT_SAMPLES names a file, every message the tests produce is
// also written there (one JSON document per line, prefixed with its contract
// name) so tests/test_esp32_contract.py can validate them against contracts/v1.

#include <ArduinoJson.h>
#include <unity.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "fos_model.h"
#include "fos_protocol.h"
#include "fos_time.h"

using namespace fos;

namespace {

const SensorConfig kMotorSensors[] = {
    {"rpm", "rpm", 1450, 0, 1800, 2},
    {"temperature", "Cel", 58, -20, 125, 0.15},
    {"vibration", "mm/s", 2.4, 0, 20, 0.04},
};
const SensorConfig kCncSensors[] = {
    {"rpm", "rpm", 8200, 0, 10000, 5},
    {"temperature", "Cel", 68, -20, 125, 0.2},
    {"parts_produced", "count", 0, 0, 1e9, 0},
    {"parts_scrapped", "count", 0, 0, 1e9, 0},
};
const SensorConfig kMeterSensors[] = {
    {"kw", "kW", 18, 0, 100, 0},
    {"kwh", "kWh", 0, 0, 1e7, 0},
};
const MachineConfig kMotor = {"M001", "conveyor_motor_01", "Conveyor Motor 01", 1450, 24, 34, 1.0, kMotorSensors, 3,
                              {false, 1, 0}};
const MachineConfig kCnc = {"M006", "cnc_machine_01", "CNC Machine 01", 8200, 24, 44, 1.0, kCncSensors, 4,
                            {true, 12, 0.02}};
const MachineConfig kMeter = {"M009", "power_meter_01", "Power Meter 01", 0, 24, 0, 1.0, kMeterSensors, 2,
                              {false, 1, 0}};
const FactoryConfig kFactory = {5, 180, 120, 2000};

int64_t g_now = 1765360800000LL;  // 2025-12-10T10:00:00Z
uint32_t g_counter = 0;
FILE* g_samples = nullptr;

Runtime test_runtime() {
    Runtime runtime;
    runtime.now_ms = []() { return g_now; };
    runtime.random32 = []() { return ++g_counter * 2654435761u; };
    return runtime;
}

void sample(const char* contract, const std::string& json) {
    if (g_samples) std::fprintf(g_samples, "%s\t%s\n", contract, json.c_str());
}

JsonDocument parse(const std::string& json) {
    JsonDocument document;
    TEST_ASSERT_FALSE(deserializeJson(document, json));
    return document;
}

std::string command(const char* id, const char* machine, const char* action, const char* params = "{}",
                    const char* expires = "2025-12-10T10:00:10.000Z") {
    char buffer[512];
    std::snprintf(buffer, sizeof(buffer),
                  "{\"schema_version\":1,\"command_id\":\"%s\",\"machine_id\":\"%s\",\"action\":\"%s\","
                  "\"params\":%s,\"issued_by\":\"engineer\",\"issued_at\":\"2025-12-10T10:00:00.000Z\","
                  "\"expires_at\":\"%s\"}",
                  id, machine, action, params, expires);
    return buffer;
}

const char* kId1 = "3f1c9a52-6a7e-4d1b-9a43-0d2a4c1e7b11";
const char* kId2 = "8b0e4f6d-2c1a-4b7e-8f3d-5a9c2e1d0f22";

struct Fixture {
    MachineModel motor{kMotor, kFactory, 1};
    MachineModel cnc{kCnc, kFactory, 2};
    MachineModel* machines[2] = {&motor, &cnc};
    CommandProcessor processor{machines, 2, test_runtime()};
};

}  // namespace

void setUp() { g_now = 1765360800000LL; }
void tearDown() {}

// ------------------------------------------------------------------- time

void test_time_round_trip() {
    TEST_ASSERT_EQUAL_STRING("2025-12-10T10:00:00.000Z", format_utc_ms(g_now).c_str());
    TEST_ASSERT_EQUAL_STRING("1970-01-01T00:00:00.000Z", format_utc_ms(0).c_str());
    TEST_ASSERT_EQUAL_STRING("2024-02-29T23:59:59.999Z", format_utc_ms(1709251199999LL).c_str());
    int64_t parsed = 0;
    TEST_ASSERT_TRUE(parse_rfc3339_ms("2025-12-10T10:00:00.000Z", parsed));
    TEST_ASSERT_EQUAL_INT64(g_now, parsed);
    TEST_ASSERT_TRUE(parse_rfc3339_ms("2025-12-10T15:30:00+05:30", parsed));
    TEST_ASSERT_EQUAL_INT64(g_now, parsed);
    TEST_ASSERT_TRUE(parse_rfc3339_ms("2025-12-10T10:00:00.5Z", parsed));
    TEST_ASSERT_EQUAL_INT64(g_now + 500, parsed);
}

void test_time_rejects_invalid_values() {
    int64_t parsed = 0;
    const char* invalid[] = {"", "2025-12-10", "2025-12-10T10:00:00", "2025-13-10T10:00:00Z", "2025-02-30T10:00:00Z",
                             "2025-12-10T24:00:00Z", "2025-12-10T10:00:00Zjunk", "2025-12-10 10:00:00Z", nullptr};
    for (const char* text : invalid) TEST_ASSERT_FALSE(parse_rfc3339_ms(text, parsed));
}

// ------------------------------------------------------------------ model

void test_running_machine_ramps_up_and_heats() {
    MachineModel motor(kMotor, kFactory, 7);
    Reading reading{};
    for (int i = 0; i < 60; ++i) motor.step(2.0, reading);
    TEST_ASSERT_EQUAL(MachineState::RUNNING, motor.state());
    TEST_ASSERT_DOUBLE_WITHIN(20, 1450, reading.values[0]);  // rpm near nominal
    TEST_ASSERT_TRUE(reading.values[1] > 40 && reading.values[1] < 60);
    TEST_ASSERT_FALSE(reading.bad_quality);
    TEST_ASSERT_EQUAL_UINT64(60, motor.sequence());
}

void test_stop_and_start_follow_the_simulator_state_machine() {
    MachineModel motor(kMotor, kFactory, 7);
    const char* reason = nullptr;
    TEST_ASSERT_FALSE(motor.transition(Action::START, reason));
    TEST_ASSERT_EQUAL_STRING("INVALID_STATE", reason);
    TEST_ASSERT_TRUE(motor.transition(Action::STOP, reason));
    TEST_ASSERT_EQUAL(MachineState::STOPPED, motor.state());
    Reading reading{};
    for (int i = 0; i < 5; ++i) motor.step(2.0, reading);
    TEST_ASSERT_EQUAL_DOUBLE(0.0, motor.speed_fraction());
    TEST_ASSERT_TRUE(motor.transition(Action::START, reason));
    TEST_ASSERT_EQUAL(MachineState::RUNNING, motor.state());
}

void test_vibration_fault_trips_after_configured_time_and_resets() {
    MachineModel motor(kMotor, kFactory, 7);
    motor.set_profile(Profile::VIBRATION_FAULT);
    Reading reading{};
    StateReason event;
    for (int i = 0; i < 59; ++i) motor.step(2.0, reading);
    TEST_ASSERT_EQUAL(MachineState::RUNNING, motor.state());
    motor.step(2.0, reading);
    TEST_ASSERT_EQUAL(MachineState::FAULT, motor.state());
    TEST_ASSERT_TRUE(motor.pop_event(event));
    TEST_ASSERT_EQUAL(StateReason::VIBRATION_TRIP, event);
    TEST_ASSERT_FALSE(motor.pop_event(event));
    const char* reason = nullptr;
    TEST_ASSERT_TRUE(motor.transition(Action::RESET_FAULT, reason));
    TEST_ASSERT_EQUAL(MachineState::STOPPED, motor.state());
}

void test_machines_without_vibration_never_trip() {
    MachineModel meter(kMeter, kFactory, 3);
    meter.set_profile(Profile::VIBRATION_FAULT);
    Reading reading{};
    for (int i = 0; i < 200; ++i) meter.step(2.0, reading);
    TEST_ASSERT_EQUAL(MachineState::RUNNING, meter.state());
}

void test_emergency_shutdown_profile_blocks_reset_until_cleared() {
    MachineModel motor(kMotor, kFactory, 7);
    motor.set_profile(Profile::EMERGENCY_SHUTDOWN);
    TEST_ASSERT_EQUAL(MachineState::ESTOP, motor.state());
    const char* reason = nullptr;
    TEST_ASSERT_FALSE(motor.transition(Action::RESET_FAULT, reason));
    motor.set_profile(Profile::NORMAL);
    TEST_ASSERT_TRUE(motor.transition(Action::RESET_FAULT, reason));
    TEST_ASSERT_EQUAL(MachineState::STOPPED, motor.state());
}

void test_local_estop_raises_one_event_and_is_resettable() {
    MachineModel motor(kMotor, kFactory, 7);
    TEST_ASSERT_TRUE(motor.local_estop());
    TEST_ASSERT_FALSE(motor.local_estop());
    StateReason event;
    TEST_ASSERT_TRUE(motor.pop_event(event));
    TEST_ASSERT_EQUAL(StateReason::LOCAL_ESTOP, event);
    TEST_ASSERT_FALSE(motor.pop_event(event));
    const char* reason = nullptr;
    TEST_ASSERT_TRUE(motor.transition(Action::RESET_FAULT, reason));
}

void test_sensor_disconnection_marks_quality_bad() {
    MachineModel motor(kMotor, kFactory, 7);
    motor.set_profile(Profile::SENSOR_DISCONNECTION);
    Reading reading{};
    motor.step(2.0, reading);
    TEST_ASSERT_TRUE(reading.bad_quality);
}

void test_counters_are_monotonic_and_bounded() {
    MachineModel cnc(kCnc, kFactory, 11);
    MachineModel meter(kMeter, kFactory, 12);
    Reading reading{};
    double last_parts = 0, last_scrap = 0, last_kwh = 0;
    for (int i = 0; i < 900; ++i) {
        cnc.step(2.0, reading);
        TEST_ASSERT_TRUE(reading.values[2] >= last_parts);
        TEST_ASSERT_TRUE(reading.values[3] >= last_scrap);
        TEST_ASSERT_TRUE(reading.values[3] <= reading.values[2]);
        last_parts = reading.values[2];
        last_scrap = reading.values[3];
        meter.step(2.0, reading);
        TEST_ASSERT_TRUE(reading.values[1] >= last_kwh);
        last_kwh = reading.values[1];
    }
    TEST_ASSERT_TRUE(last_parts > 100);   // ~30 minutes at a 12 s cycle
    TEST_ASSERT_DOUBLE_WITHIN(0.6, 9.0, last_kwh);  // 18 kW for 0.5 h
}

void test_snapshot_round_trip_and_validation() {
    MachineModel cnc(kCnc, kFactory, 11);
    Reading reading{};
    for (int i = 0; i < 100; ++i) cnc.step(2.0, reading);
    cnc.set_profile(Profile::HEAVY_LOAD);
    const MachineSnapshot saved = cnc.snapshot();

    MachineModel restored(kCnc, kFactory, 99);
    TEST_ASSERT_TRUE(restored.restore(saved));
    TEST_ASSERT_EQUAL(Profile::HEAVY_LOAD, restored.profile());
    TEST_ASSERT_EQUAL_UINT64(cnc.sequence(), restored.sequence());
    TEST_ASSERT_EQUAL_DOUBLE(cnc.temperature(), restored.temperature());

    MachineSnapshot bad = saved;
    bad.magic = 0;
    TEST_ASSERT_FALSE(restored.restore(bad));
    bad = saved;
    bad.parts_scrapped = bad.parts_produced + 1;
    TEST_ASSERT_FALSE(restored.restore(bad));
    bad = saved;
    bad.temperature = 500;
    TEST_ASSERT_FALSE(restored.restore(bad));
    bad = saved;
    bad.state = 42;
    TEST_ASSERT_FALSE(restored.restore(bad));
}

// --------------------------------------------------------------- messages

void test_telemetry_matches_the_contract_shape() {
    MachineModel motor(kMotor, kFactory, 7);
    Reading reading{};
    motor.step(2.0, reading);
    const std::string json = telemetry_json(motor, reading, "0123abcd", g_now);
    sample("telemetry", json);
    JsonDocument document = parse(json);
    TEST_ASSERT_EQUAL(1, document["schema_version"].as<int>());
    TEST_ASSERT_EQUAL_STRING("esp32-M001-0123abcd-000000000001", document["event_id"]);
    TEST_ASSERT_EQUAL_STRING("conveyor_motor_01", document["device_id"]);
    TEST_ASSERT_EQUAL_STRING("2025-12-10T10:00:00.000Z", document["timestamp"]);
    TEST_ASSERT_EQUAL_STRING("RUNNING", document["machine_state"]);
    TEST_ASSERT_EQUAL(3, document["measurements"].size());
    TEST_ASSERT_EQUAL_STRING("Cel", document["measurements"]["temperature"]["unit"]);
    TEST_ASSERT_EQUAL_STRING("GOOD", document["measurements"]["rpm"]["quality"]);
    TEST_ASSERT_EQUAL_STRING("factory/simulator/machine/M001/telemetry", telemetry_topic("M001").c_str());

    MachineModel cnc(kCnc, kFactory, 7);
    cnc.step(2.0, reading);
    sample("telemetry", telemetry_json(cnc, reading, "0123abcd", g_now));
    MachineModel meter(kMeter, kFactory, 7);
    meter.set_profile(Profile::SENSOR_DISCONNECTION);
    meter.step(2.0, reading);
    sample("telemetry", telemetry_json(meter, reading, "0123abcd", g_now));
}

void test_heartbeat_and_state_event_shapes() {
    const HeartbeatDetails details{-61, 180000, 42, "1.0.0"};
    const std::string heartbeat = heartbeat_json("M001", g_now, details);
    sample("heartbeat", heartbeat);
    JsonDocument document = parse(heartbeat);
    TEST_ASSERT_EQUAL_STRING("esp32", document["source"]);
    TEST_ASSERT_EQUAL_STRING("HEALTHY", document["status"]);
    TEST_ASSERT_EQUAL_STRING("factory/system/heartbeat/esp32/M001", heartbeat_topic("M001").c_str());

    MachineModel motor(kMotor, kFactory, 7);
    motor.local_estop();
    const std::string event = state_event_json(motor, StateReason::LOCAL_ESTOP, nullptr, "abc", g_now);
    sample("machine-state", event);
    document = parse(event);
    TEST_ASSERT_EQUAL_STRING("STATE_CHANGED", document["event_type"]);
    TEST_ASSERT_EQUAL_STRING("ESTOP", document["machine_state"]);
    TEST_ASSERT_EQUAL_STRING("LOCAL_ESTOP", document["reason"]);
    TEST_ASSERT_TRUE(document["command_id"].isNull());
}

// --------------------------------------------------------------- commands

void test_valid_command_is_acknowledged_then_completed() {
    Fixture f;
    Outbox out;
    std::string error;
    const std::string stop = command(kId1, "M001", "STOP");
    TEST_ASSERT_EQUAL(CommandProcessor::Result::PROCESSED,
                      f.processor.handle_machine_command("factory/machines/M001/command", stop.c_str(), stop.size(),
                                                         out, error));
    TEST_ASSERT_EQUAL(2, out.size());
    TEST_ASSERT_EQUAL_STRING("factory/machines/M001/state", out[0].topic.c_str());
    JsonDocument ack = parse(out[0].payload);
    JsonDocument done = parse(out[1].payload);
    sample("command-result", out[0].payload);
    sample("command-result", out[1].payload);
    TEST_ASSERT_EQUAL_STRING("ACK", ack["status"]);
    TEST_ASSERT_EQUAL_STRING("RUNNING", ack["machine_state"]);  // accepted, not yet done
    TEST_ASSERT_EQUAL_STRING("COMPLETED", done["status"]);
    TEST_ASSERT_EQUAL_STRING("STOPPED", done["machine_state"]);
    TEST_ASSERT_EQUAL_STRING(kId1, done["command_id"]);
    TEST_ASSERT_EQUAL(MachineState::STOPPED, f.motor.state());
    TEST_ASSERT_EQUAL_UINT32(1u, f.processor.take_changed_mask());
    TEST_ASSERT_EQUAL_UINT32(0u, f.processor.take_changed_mask());
}

void test_duplicate_delivery_replays_without_acting_twice() {
    Fixture f;
    Outbox first, second;
    std::string error;
    const std::string stop = command(kId1, "M001", "STOP");
    f.processor.handle_machine_command("factory/machines/M001/command", stop.c_str(), stop.size(), first, error);
    const char* reason = nullptr;
    TEST_ASSERT_TRUE(f.motor.transition(Action::START, reason));  // state moved on since
    g_now += 3000;
    TEST_ASSERT_EQUAL(CommandProcessor::Result::REPLAYED,
                      f.processor.handle_machine_command("factory/machines/M001/command", stop.c_str(), stop.size(),
                                                         second, error));
    TEST_ASSERT_EQUAL(MachineState::RUNNING, f.motor.state());
    TEST_ASSERT_EQUAL(first.size(), second.size());
    for (size_t i = 0; i < first.size(); ++i) TEST_ASSERT_EQUAL_STRING(first[i].payload.c_str(), second[i].payload.c_str());
}

void test_reused_command_id_with_different_payload_fails() {
    Fixture f;
    Outbox out;
    std::string error;
    const std::string stop = command(kId1, "M001", "STOP");
    f.processor.handle_machine_command("factory/machines/M001/command", stop.c_str(), stop.size(), out, error);
    out.clear();
    const std::string start = command(kId1, "M001", "START");
    TEST_ASSERT_EQUAL(CommandProcessor::Result::REPLAYED,
                      f.processor.handle_machine_command("factory/machines/M001/command", start.c_str(), start.size(),
                                                         out, error));
    TEST_ASSERT_EQUAL(1, out.size());
    JsonDocument failure = parse(out[0].payload);
    sample("command-result", out[0].payload);
    TEST_ASSERT_EQUAL_STRING("FAILED", failure["status"]);
    TEST_ASSERT_EQUAL_STRING("COMMAND_ID_REUSE", failure["reason_code"]);
    TEST_ASSERT_EQUAL(MachineState::STOPPED, f.motor.state());
}

void test_expired_command_fails_and_changes_nothing() {
    Fixture f;
    Outbox out;
    std::string error;
    g_now += 10000;  // exactly at expires_at
    const std::string stop = command(kId1, "M001", "STOP");
    TEST_ASSERT_EQUAL(CommandProcessor::Result::PROCESSED,
                      f.processor.handle_machine_command("factory/machines/M001/command", stop.c_str(), stop.size(),
                                                         out, error));
    TEST_ASSERT_EQUAL(1, out.size());
    JsonDocument failure = parse(out[0].payload);
    TEST_ASSERT_EQUAL_STRING("COMMAND_EXPIRED", failure["reason_code"]);
    TEST_ASSERT_EQUAL(MachineState::RUNNING, f.motor.state());
    TEST_ASSERT_EQUAL_UINT32(0u, f.processor.take_changed_mask());
}

void test_invalid_transition_fails_with_reason() {
    Fixture f;
    Outbox out;
    std::string error;
    const std::string start = command(kId1, "M001", "START");
    f.processor.handle_machine_command("factory/machines/M001/command", start.c_str(), start.size(), out, error);
    TEST_ASSERT_EQUAL(1, out.size());
    JsonDocument failure = parse(out[0].payload);
    TEST_ASSERT_EQUAL_STRING("INVALID_STATE", failure["reason_code"]);
}

void test_machine_set_profile_command() {
    Fixture f;
    Outbox out;
    std::string error;
    const std::string set = command(kId1, "M006", "SET_PROFILE", "{\"profile\":\"overheating\"}");
    TEST_ASSERT_EQUAL(CommandProcessor::Result::PROCESSED,
                      f.processor.handle_machine_command("factory/machines/M006/command", set.c_str(), set.size(), out,
                                                         error));
    TEST_ASSERT_EQUAL(Profile::OVERHEATING, f.cnc.profile());
    TEST_ASSERT_EQUAL(2, out.size());
    TEST_ASSERT_EQUAL_UINT32(2u, f.processor.take_changed_mask());
}

void test_schema_violations_are_rejected_without_responses() {
    Fixture f;
    std::string error;
    const std::string cases[] = {
        "not json",
        "[1,2]",
        command("not-a-uuid", "M001", "STOP"),
        command(kId1, "M002", "STOP"),                        // machine_id differs from topic
        command(kId1, "M001", "EXPLODE"),                     // action not allowlisted
        command(kId1, "M001", "STOP", "{\"force\":true}"),    // params must be empty
        command(kId1, "M001", "SET_PROFILE", "{\"profile\":\"turbo\"}"),
        command(kId1, "M001", "STOP", "{}", "tomorrow"),
        "{\"schema_version\":2,\"command_id\":\"3f1c9a52-6a7e-4d1b-9a43-0d2a4c1e7b11\",\"machine_id\":\"M001\","
        "\"action\":\"STOP\",\"params\":{},\"issued_by\":\"x\",\"issued_at\":\"2025-12-10T10:00:00Z\"}",
        "{\"schema_version\":1,\"command_id\":\"3f1c9a52-6a7e-4d1b-9a43-0d2a4c1e7b11\",\"machine_id\":\"M001\","
        "\"action\":\"STOP\",\"params\":{},\"issued_by\":\"x\",\"issued_at\":\"2025-12-10T10:00:00Z\",\"extra\":1}",
        "{\"schema_version\":1,\"command_id\":\"3f1c9a52-6a7e-4d1b-9a43-0d2a4c1e7b11\",\"machine_id\":\"M001\","
        "\"action\":\"STOP\",\"params\":{},\"issued_at\":\"2025-12-10T10:00:00Z\"}",
    };
    for (const std::string& payload : cases) {
        Outbox out;
        TEST_ASSERT_EQUAL_MESSAGE(CommandProcessor::Result::REJECTED,
                                  f.processor.handle_machine_command("factory/machines/M001/command", payload.c_str(),
                                                                     payload.size(), out, error),
                                  payload.c_str());
        TEST_ASSERT_EQUAL(0, out.size());
    }
    TEST_ASSERT_EQUAL(MachineState::RUNNING, f.motor.state());
}

void test_commands_for_other_machines_are_ignored() {
    Fixture f;
    Outbox out;
    std::string error;
    const std::string stop = command(kId1, "M003", "STOP");
    TEST_ASSERT_EQUAL(CommandProcessor::Result::IGNORED,
                      f.processor.handle_machine_command("factory/machines/M003/command", stop.c_str(), stop.size(),
                                                         out, error));
    TEST_ASSERT_EQUAL(0, out.size());
}

void test_profile_command_answers_for_every_owned_machine() {
    Fixture f;
    Outbox out;
    std::string error;
    const std::string payload =
        std::string("{\"schema_version\":1,\"command_id\":\"") + kId2 +
        "\",\"profile\":\"emergency_shutdown\",\"issued_by\":\"admin\",\"issued_at\":\"2025-12-10T10:00:00.000Z\","
        "\"expires_at\":\"2025-12-10T10:00:10.000Z\"}";
    TEST_ASSERT_EQUAL(CommandProcessor::Result::PROCESSED,
                      f.processor.handle_profile_command(payload.c_str(), payload.size(), out, error));
    // 2 ACK + 2 COMPLETED + 2 STATE_CHANGED
    TEST_ASSERT_EQUAL(6, out.size());
    for (size_t i = 0; i < 4; ++i) {
        JsonDocument result = parse(out[i].payload);
        sample("command-result", out[i].payload);
        TEST_ASSERT_EQUAL_STRING(i < 2 ? "ACK" : "COMPLETED", result["status"]);
        TEST_ASSERT_FALSE(result["profile"].isNull());
    }
    JsonDocument completed = parse(out[2].payload);
    TEST_ASSERT_EQUAL_STRING("ESTOP", completed["machine_state"]);
    TEST_ASSERT_EQUAL_STRING("emergency_shutdown", completed["profile"]);
    for (size_t i = 4; i < 6; ++i) {
        JsonDocument event = parse(out[i].payload);
        sample("machine-state", out[i].payload);
        TEST_ASSERT_EQUAL_STRING("PROFILE_CHANGED", event["reason"]);
        TEST_ASSERT_EQUAL_STRING(kId2, event["command_id"]);
    }
    TEST_ASSERT_EQUAL(MachineState::ESTOP, f.motor.state());
    TEST_ASSERT_EQUAL(MachineState::ESTOP, f.cnc.state());
    TEST_ASSERT_EQUAL_UINT32(3u, f.processor.take_changed_mask());

    Outbox replay;
    TEST_ASSERT_EQUAL(CommandProcessor::Result::REPLAYED,
                      f.processor.handle_profile_command(payload.c_str(), payload.size(), replay, error));
    TEST_ASSERT_EQUAL(6, replay.size());
}

void test_expired_profile_command_fails_for_each_machine() {
    Fixture f;
    Outbox out;
    std::string error;
    g_now += 60000;
    const std::string payload =
        std::string("{\"schema_version\":1,\"command_id\":\"") + kId2 +
        "\",\"profile\":\"overheating\",\"issued_by\":\"admin\",\"issued_at\":\"2025-12-10T10:00:00.000Z\","
        "\"expires_at\":\"2025-12-10T10:00:10.000Z\"}";
    f.processor.handle_profile_command(payload.c_str(), payload.size(), out, error);
    TEST_ASSERT_EQUAL(2, out.size());
    for (const OutMessage& message : out) {
        JsonDocument failure = parse(message.payload);
        sample("command-result", message.payload);
        TEST_ASSERT_EQUAL_STRING("COMMAND_EXPIRED", failure["reason_code"]);
    }
    TEST_ASSERT_EQUAL(Profile::NORMAL, f.motor.profile());
}

void test_ledger_evicts_oldest_entries_beyond_capacity() {
    Fixture f;
    std::string error;
    char id[40];
    for (size_t i = 0; i <= CommandProcessor::kLedgerSize; ++i) {
        std::snprintf(id, sizeof(id), "00000000-0000-4000-8000-%012zu", i);
        const std::string set = command(id, "M006", "SET_PROFILE", "{\"profile\":\"normal\"}");
        Outbox out;
        TEST_ASSERT_EQUAL(CommandProcessor::Result::PROCESSED,
                          f.processor.handle_machine_command("factory/machines/M006/command", set.c_str(), set.size(),
                                                             out, error));
    }
    // The newest entries still deduplicate.
    std::snprintf(id, sizeof(id), "00000000-0000-4000-8000-%012zu", CommandProcessor::kLedgerSize);
    const std::string newest = command(id, "M006", "SET_PROFILE", "{\"profile\":\"normal\"}");
    Outbox out;
    TEST_ASSERT_EQUAL(CommandProcessor::Result::REPLAYED,
                      f.processor.handle_machine_command("factory/machines/M006/command", newest.c_str(),
                                                         newest.size(), out, error));
}

int main(int, char**) {
    const char* samples_path = std::getenv("FOS_CONTRACT_SAMPLES");
    if (samples_path && *samples_path) g_samples = std::fopen(samples_path, "w");
    UNITY_BEGIN();
    RUN_TEST(test_time_round_trip);
    RUN_TEST(test_time_rejects_invalid_values);
    RUN_TEST(test_running_machine_ramps_up_and_heats);
    RUN_TEST(test_stop_and_start_follow_the_simulator_state_machine);
    RUN_TEST(test_vibration_fault_trips_after_configured_time_and_resets);
    RUN_TEST(test_machines_without_vibration_never_trip);
    RUN_TEST(test_emergency_shutdown_profile_blocks_reset_until_cleared);
    RUN_TEST(test_local_estop_raises_one_event_and_is_resettable);
    RUN_TEST(test_sensor_disconnection_marks_quality_bad);
    RUN_TEST(test_counters_are_monotonic_and_bounded);
    RUN_TEST(test_snapshot_round_trip_and_validation);
    RUN_TEST(test_telemetry_matches_the_contract_shape);
    RUN_TEST(test_heartbeat_and_state_event_shapes);
    RUN_TEST(test_valid_command_is_acknowledged_then_completed);
    RUN_TEST(test_duplicate_delivery_replays_without_acting_twice);
    RUN_TEST(test_reused_command_id_with_different_payload_fails);
    RUN_TEST(test_expired_command_fails_and_changes_nothing);
    RUN_TEST(test_invalid_transition_fails_with_reason);
    RUN_TEST(test_machine_set_profile_command);
    RUN_TEST(test_schema_violations_are_rejected_without_responses);
    RUN_TEST(test_commands_for_other_machines_are_ignored);
    RUN_TEST(test_profile_command_answers_for_every_owned_machine);
    RUN_TEST(test_expired_profile_command_fails_for_each_machine);
    RUN_TEST(test_ledger_evicts_oldest_entries_beyond_capacity);
    const int failures = UNITY_END();
    if (g_samples) std::fclose(g_samples);
    return failures;
}
