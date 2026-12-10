// FactoryOS ESP32 device simulator.
//
// Simulates the sensors and actuators of one or more FactoryOS machines
// (selected with ESP32_MACHINES) and speaks the same MQTT contract as the
// bundled Python simulator, so its data takes the normal path:
//
//   ESP32 -> factory/simulator/machine/{id}/telemetry -> EdgeX -> Node-RED
//   Node-RED -> factory/machines/{id}/command -> ESP32 -> .../state (ACK, result)
//
// SIMULATION ONLY. The machine "actuators" (motor speed, run/stop state) exist
// only in memory. The GPIOs used are the board's own BOOT button (a simulated
// local E-stop input) and on-board LED (a status indicator). No pin drives
// external equipment; do not wire this firmware to real machinery.

#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <mqtt_client.h>
#include <sys/time.h>

#include <algorithm>
#include <cstring>
#include <deque>

#include <fos_model.h>
#include <fos_protocol.h>
#include <fos_time.h>

#include "device_config.h"
#include "device_secrets.h"

#ifndef FOS_LED_PIN
#define FOS_LED_PIN 2  // on-board LED of most ESP32 DevKit boards
#endif
#ifndef FOS_ESTOP_PIN
#define FOS_ESTOP_PIN 0  // BOOT button, active low
#endif

namespace {

constexpr uint32_t kPersistIntervalMs = 60000;
constexpr uint32_t kStatusIntervalMs = 15000;
constexpr size_t kMaxPendingResults = 48;
constexpr size_t kInboxDepth = 8;
constexpr size_t kMaxTopic = 96;
constexpr size_t kMaxPayload = 1536;

struct InboundMessage {
    char topic[kMaxTopic];
    char payload[kMaxPayload];
    uint16_t length;
};

fos::MachineModel* g_machines[fos::kMaxMachines] = {};
fos::CommandProcessor* g_processor = nullptr;
fos::Runtime g_runtime;
std::string g_boot_id;
std::string g_client_id;
Preferences g_preferences;

esp_mqtt_client_handle_t g_mqtt = nullptr;
QueueHandle_t g_inbox = nullptr;
volatile bool g_mqtt_connected = false;
volatile uint32_t g_inbox_dropped = 0;
volatile int g_last_refusal = 0;

// Command results and state events must not be lost while the broker is
// briefly unreachable; telemetry and heartbeats are periodic and are not queued.
std::deque<fos::OutMessage> g_pending_results;
uint32_t g_published = 0;
uint32_t g_telemetry_skipped = 0;
uint32_t g_results_dropped = 0;

bool g_time_synced = false;
bool g_wifi_was_connected = false;
uint32_t g_last_tick_ms = 0;
uint32_t g_last_heartbeat_ms = 0;
uint32_t g_last_persist_ms = 0;
uint32_t g_last_status_ms = 0;
uint32_t g_last_wifi_attempt_ms = 0;

int g_button_stable = HIGH;
int g_button_reading = HIGH;
uint32_t g_button_changed_ms = 0;

int64_t now_ms() {
    timeval tv;
    gettimeofday(&tv, nullptr);
    return static_cast<int64_t>(tv.tv_sec) * 1000LL + tv.tv_usec / 1000;
}

bool provisioned() { return std::strlen(device_secrets::kWifiSsid) > 0 && std::strlen(device_secrets::kMqttHost) > 0; }

void log_line(const char* format, ...) {
    char buffer[256];
    va_list args;
    va_start(args, format);
    vsnprintf(buffer, sizeof(buffer), format, args);
    va_end(args);
    Serial.printf("[factoryos %10lu] %s\n", static_cast<unsigned long>(millis()), buffer);
}

// ------------------------------------------------------------------ MQTT

void mqtt_event_handler(void*, esp_event_base_t, int32_t event_id, void* event_data) {
    auto event = static_cast<esp_mqtt_event_handle_t>(event_data);
    switch (static_cast<esp_mqtt_event_id_t>(event_id)) {
        case MQTT_EVENT_CONNECTED: {
            g_mqtt_connected = true;
            g_last_refusal = 0;
            for (size_t i = 0; i < device_config::kMachineCount; ++i) {
                esp_mqtt_client_subscribe(g_mqtt, fos::command_topic(device_config::kMachines[i].machine_id).c_str(), 1);
            }
            esp_mqtt_client_subscribe(g_mqtt, fos::kProfileTopic, 1);
            break;
        }
        case MQTT_EVENT_DISCONNECTED:
            g_mqtt_connected = false;
            break;
        case MQTT_EVENT_ERROR:
            if (event->error_handle != nullptr &&
                event->error_handle->error_type == MQTT_ERROR_TYPE_CONNECTION_REFUSED) {
                g_last_refusal = event->error_handle->connect_return_code;
            }
            break;
        case MQTT_EVENT_DATA: {
            // Commands are small; a fragmented (oversized) message is not a valid command.
            if (event->current_data_offset != 0 || event->data_len != event->total_data_len ||
                event->topic_len <= 0 || static_cast<size_t>(event->topic_len) >= kMaxTopic ||
                static_cast<size_t>(event->data_len) >= kMaxPayload) {
                ++g_inbox_dropped;
                break;
            }
            static InboundMessage message;  // MQTT task only; copied into the queue
            std::memcpy(message.topic, event->topic, event->topic_len);
            message.topic[event->topic_len] = '\0';
            std::memcpy(message.payload, event->data, event->data_len);
            message.payload[event->data_len] = '\0';
            message.length = static_cast<uint16_t>(event->data_len);
            if (xQueueSend(g_inbox, &message, 0) != pdTRUE) ++g_inbox_dropped;
            break;
        }
        default:
            break;
    }
}

void start_mqtt() {
    static std::string uri;
    uri = std::string("mqtt://") + device_secrets::kMqttHost + ":" + std::to_string(device_secrets::kMqttPort);
    esp_mqtt_client_config_t config = {};
    config.uri = uri.c_str();
    config.client_id = g_client_id.c_str();
    config.username = device_secrets::kMqttUsername;
    config.password = device_secrets::kMqttPassword;
    config.keepalive = 30;
    config.disable_clean_session = false;  // clean session, like the bundled simulator
    config.buffer_size = 2048;
    config.reconnect_timeout_ms = 5000;
    config.network_timeout_ms = 10000;
    config.task_stack = 6144;
    g_mqtt = esp_mqtt_client_init(&config);
    esp_mqtt_client_register_event(g_mqtt, static_cast<esp_mqtt_event_id_t>(ESP_EVENT_ANY_ID), mqtt_event_handler,
                                   nullptr);
    esp_mqtt_client_start(g_mqtt);
    log_line("mqtt: connecting to %s as %s (client %s)", uri.c_str(), device_secrets::kMqttUsername,
             g_client_id.c_str());
}

bool publish_now(const fos::OutMessage& message) {
    if (!g_mqtt_connected) return false;
    const int id = esp_mqtt_client_publish(g_mqtt, message.topic.c_str(), message.payload.data(),
                                           static_cast<int>(message.payload.size()), 1, 0);
    if (id < 0) return false;
    ++g_published;
    return true;
}

void publish_result(const fos::OutMessage& message) {
    if (g_pending_results.empty() && publish_now(message)) return;
    if (g_pending_results.size() >= kMaxPendingResults) {
        g_pending_results.pop_front();
        ++g_results_dropped;
    }
    g_pending_results.push_back(message);
}

void flush_pending_results() {
    while (!g_pending_results.empty() && publish_now(g_pending_results.front())) g_pending_results.pop_front();
}

// ------------------------------------------------------------ persistence

std::string snapshot_key(const fos::MachineModel& machine) { return std::string("s_") + machine.config().machine_id; }

void persist(size_t index) {
    const fos::MachineSnapshot snapshot = g_machines[index]->snapshot();
    g_preferences.putBytes(snapshot_key(*g_machines[index]).c_str(), &snapshot, sizeof(snapshot));
}

void persist_all() {
    for (size_t i = 0; i < device_config::kMachineCount; ++i) persist(i);
}

void persist_changed() {
    const uint32_t mask = g_processor->take_changed_mask();
    for (size_t i = 0; i < device_config::kMachineCount; ++i) {
        if (mask & (1u << i)) persist(i);
    }
}

void restore_all() {
    for (size_t i = 0; i < device_config::kMachineCount; ++i) {
        fos::MachineSnapshot snapshot{};
        const std::string key = snapshot_key(*g_machines[i]);
        if (g_preferences.getBytesLength(key.c_str()) != sizeof(snapshot)) continue;
        g_preferences.getBytes(key.c_str(), &snapshot, sizeof(snapshot));
        if (g_machines[i]->restore(snapshot)) {
            log_line("state: restored %s (%s, profile %s)", g_machines[i]->config().machine_id,
                     fos::to_string(g_machines[i]->state()), fos::to_string(g_machines[i]->profile()));
        } else {
            log_line("state: ignored invalid saved state for %s", g_machines[i]->config().machine_id);
        }
    }
}

// --------------------------------------------------------------- behaviour

void emit_model_events(size_t index) {
    // Before the clock is synchronized, events wait in the model (bounded) so
    // they are never published with a wrong timestamp.
    if (!g_time_synced) return;
    fos::StateReason reason;
    bool changed = false;
    while (g_machines[index]->pop_event(reason)) {
        changed = true;
        log_line("state: %s -> %s (%s)", g_machines[index]->config().machine_id,
                 fos::to_string(g_machines[index]->state()), fos::to_string(reason));
        publish_result({fos::state_topic(g_machines[index]->config().machine_id),
                        fos::state_event_json(*g_machines[index], reason, nullptr, fos::random_hex(g_runtime, 32),
                                              now_ms())});
    }
    if (changed) persist(index);
}

void tick() {
    const uint32_t now = millis();
    const double interval_sec = device_config::kFactory.telemetry_interval_ms / 1000.0;
    const double elapsed = std::max((now - g_last_tick_ms) / 1000.0, interval_sec);
    g_last_tick_ms = now;
    for (size_t i = 0; i < device_config::kMachineCount; ++i) {
        fos::Reading reading{};
        g_machines[i]->step(elapsed, reading);
        emit_model_events(i);
        const fos::OutMessage telemetry{fos::telemetry_topic(g_machines[i]->config().machine_id),
                                        fos::telemetry_json(*g_machines[i], reading, g_boot_id, now_ms())};
        if (!publish_now(telemetry)) ++g_telemetry_skipped;
    }
}

void publish_heartbeats() {
    const fos::HeartbeatDetails details{WiFi.RSSI(), ESP.getFreeHeap(), static_cast<uint32_t>(millis() / 1000),
                                        device_config::kFirmwareVersion};
    for (size_t i = 0; i < device_config::kMachineCount; ++i) {
        const char* id = g_machines[i]->config().machine_id;
        publish_now({fos::heartbeat_topic(id), fos::heartbeat_json(id, now_ms(), details)});
    }
}

void process_inbox() {
    InboundMessage message;
    while (xQueueReceive(g_inbox, &message, 0) == pdTRUE) {
        fos::Outbox out;
        std::string error;
        const bool profile = std::strcmp(message.topic, fos::kProfileTopic) == 0;
        const auto result = profile ? g_processor->handle_profile_command(message.payload, message.length, out, error)
                                    : g_processor->handle_machine_command(message.topic, message.payload,
                                                                          message.length, out, error);
        if (result == fos::CommandProcessor::Result::REJECTED) {
            log_line("command: rejected on %s: %s", message.topic, error.c_str());
        } else if (result != fos::CommandProcessor::Result::IGNORED) {
            log_line("command: %s on %s -> %u response(s)",
                     result == fos::CommandProcessor::Result::REPLAYED ? "replayed" : "processed", message.topic,
                     static_cast<unsigned>(out.size()));
        }
        for (const fos::OutMessage& response : out) publish_result(response);
        persist_changed();
    }
}

void local_estop() {
    log_line("input: local E-stop pressed (simulated). Recover with RESET_FAULT, then START.");
    for (size_t i = 0; i < device_config::kMachineCount; ++i) {
        g_machines[i]->local_estop();
        emit_model_events(i);
    }
}

void poll_button() {
    const int reading = digitalRead(FOS_ESTOP_PIN);
    if (reading != g_button_reading) {
        g_button_reading = reading;
        g_button_changed_ms = millis();
    }
    if (millis() - g_button_changed_ms > 50 && reading != g_button_stable) {
        g_button_stable = reading;
        if (g_button_stable == LOW) local_estop();
    }
}

void poll_serial() {
    while (Serial.available() > 0) {
        const int c = Serial.read();
        if (c == 'e' || c == 'E') local_estop();
        if (c == 's' || c == 'S') g_last_status_ms = 0;  // print status now
    }
}

void update_led() {
    bool alert = false;
    bool all_running = true;
    for (size_t i = 0; i < device_config::kMachineCount; ++i) {
        const fos::MachineState state = g_machines[i]->state();
        alert = alert || state == fos::MachineState::FAULT || state == fos::MachineState::ESTOP;
        all_running = all_running && state == fos::MachineState::RUNNING;
    }
    const uint32_t t = millis();
    bool on;
    if (!g_mqtt_connected) {
        on = (t % 1000) < 100;  // short blip: not connected to FactoryOS
    } else if (alert) {
        on = (t % 300) < 150;  // fast blink: FAULT or ESTOP
    } else if (all_running) {
        on = true;
    } else {
        on = (t % 2000) < 1000;  // slow blink: stopped / idle
    }
    digitalWrite(FOS_LED_PIN, on ? HIGH : LOW);
}

void print_status() {
    log_line("status: wifi=%s rssi=%d mqtt=%s published=%lu telemetry_skipped=%lu results_queued=%u "
             "results_dropped=%lu inbox_dropped=%lu heap=%lu",
             WiFi.status() == WL_CONNECTED ? "up" : "down", WiFi.RSSI(), g_mqtt_connected ? "up" : "down",
             static_cast<unsigned long>(g_published), static_cast<unsigned long>(g_telemetry_skipped),
             static_cast<unsigned>(g_pending_results.size()), static_cast<unsigned long>(g_results_dropped),
             static_cast<unsigned long>(g_inbox_dropped), static_cast<unsigned long>(ESP.getFreeHeap()));
    for (size_t i = 0; i < device_config::kMachineCount; ++i) {
        log_line("  %s %-24s %-8s profile=%-20s temp=%.1f speed=%.2f", g_machines[i]->config().machine_id,
                 g_machines[i]->config().name, fos::to_string(g_machines[i]->state()),
                 fos::to_string(g_machines[i]->profile()), g_machines[i]->temperature(),
                 g_machines[i]->speed_fraction());
    }
    if (g_last_refusal != 0) {
        log_line("mqtt: broker refused the connection (code %d). Check MQTT_DEVICE_PASSWORD and that the stack "
                 "runs with compose.esp32.yaml (make esp32-stack-up).",
                 g_last_refusal);
    }
}

void maintain_wifi() {
    const bool connected = WiFi.status() == WL_CONNECTED;
    if (connected != g_wifi_was_connected) {
        g_wifi_was_connected = connected;
        if (connected) {
            log_line("wifi: connected, ip=%s rssi=%d", WiFi.localIP().toString().c_str(), WiFi.RSSI());
        } else {
            log_line("wifi: disconnected; reconnecting");
        }
    }
    if (!connected && millis() - g_last_wifi_attempt_ms > 15000) {
        g_last_wifi_attempt_ms = millis();
        WiFi.disconnect();
        WiFi.begin(device_secrets::kWifiSsid, device_secrets::kWifiPassword);
    }
}

}  // namespace

void setup() {
    Serial.begin(115200);
    delay(200);
    pinMode(FOS_LED_PIN, OUTPUT);
    pinMode(FOS_ESTOP_PIN, INPUT_PULLUP);
    log_line("FactoryOS ESP32 device simulator %s (simulation only; no equipment is controlled)",
             device_config::kFirmwareVersion);

    g_runtime.now_ms = now_ms;
    g_runtime.random32 = []() { return static_cast<uint32_t>(esp_random()); };
    g_boot_id = fos::random_hex(g_runtime, 32);
    uint8_t mac[6];
    WiFi.macAddress(mac);
    char client_id[40];
    snprintf(client_id, sizeof(client_id), "factoryos-esp32-%02x%02x%02x%02x%02x%02x", mac[0], mac[1], mac[2], mac[3],
             mac[4], mac[5]);
    g_client_id = client_id;

    for (size_t i = 0; i < device_config::kMachineCount; ++i) {
        g_machines[i] = new fos::MachineModel(device_config::kMachines[i], device_config::kFactory, esp_random());
        log_line("machine: %s %s (%s), %u sensors", device_config::kMachines[i].machine_id,
                 device_config::kMachines[i].name, device_config::kMachines[i].device_id,
                 static_cast<unsigned>(device_config::kMachines[i].sensor_count));
    }
    g_preferences.begin("factoryos", false);
    restore_all();
    g_processor = new fos::CommandProcessor(g_machines, device_config::kMachineCount, g_runtime);
    g_inbox = xQueueCreate(kInboxDepth, sizeof(InboundMessage));

    if (!provisioned()) {
        log_line("NOT PROVISIONED: set ESP32_WIFI_SSID (and ESP32_WIFI_PASSWORD) in .env, then make esp32-upload.");
        return;
    }
    WiFi.mode(WIFI_STA);
    WiFi.setHostname(client_id);
    WiFi.setAutoReconnect(true);
    WiFi.begin(device_secrets::kWifiSsid, device_secrets::kWifiPassword);
    g_last_wifi_attempt_ms = millis();
    log_line("wifi: joining \"%s\"", device_secrets::kWifiSsid);
    configTime(0, 0, device_secrets::kNtpServer);
}

void loop() {
    poll_serial();
    poll_button();
    update_led();
    if (!provisioned()) {
        delay(10);
        return;
    }
    maintain_wifi();

    if (!g_time_synced) {
        // Events carry UTC timestamps; nothing is published before the clock is right.
        if (now_ms() >= fos::kMinimumValidEpochMs) {
            g_time_synced = true;
            log_line("time: synchronized, %s", fos::format_utc_ms(now_ms()).c_str());
            g_last_tick_ms = millis();
            g_last_persist_ms = millis();
            start_mqtt();
        } else {
            delay(10);
            return;
        }
    }

    process_inbox();
    flush_pending_results();
    const uint32_t now = millis();
    if (now - g_last_tick_ms >= device_config::kFactory.telemetry_interval_ms) tick();
    if (now - g_last_heartbeat_ms >= device_config::kFactory.heartbeat_interval_sec * 1000) {
        g_last_heartbeat_ms = now;
        publish_heartbeats();
    }
    if (now - g_last_persist_ms >= kPersistIntervalMs) {
        g_last_persist_ms = now;
        persist_all();
    }
    if (g_last_status_ms == 0 || now - g_last_status_ms >= kStatusIntervalMs) {
        g_last_status_ms = now == 0 ? 1 : now;
        print_status();
    }
    delay(5);
}
