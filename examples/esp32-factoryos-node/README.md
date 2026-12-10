# ESP32 device simulator

This example is PlatformIO/Arduino firmware that turns an ESP32 dev board into a FactoryOS machine simulator on your network. The board simulates the sensors and actuators of one or more registered machines (default **M001 · Conveyor Motor 01**) and talks to FactoryOS over MQTT. It uses the same contract as the bundled Python simulator, so its data takes the normal platform path:

```
ESP32 ──raw telemetry──▶ Mosquitto (device listener :1884) ──▶ EdgeX ingress validation ──▶ EdgeX
      ◀──commands─────── Node-RED (authorized API / automation)  ◀── normalized topics ◀────┘
```

> **Simulation only.** The machine's "actuators" (motor run/stop, speed ramp, heating) exist only in the firmware's memory. The only GPIOs used are on the board itself: the **BOOT** button acts as a simulated local E-stop input, and the **on-board LED** shows status. No pin drives external equipment. Do not wire this firmware, or anything derived from it, to real machinery.

![Serial log of the ESP32 device simulator](../../docs/screenshots/esp32-serial-log.svg)

*A real run, captured with `make esp32-log-snapshot`: boot, Wi-Fi, NTP, MQTT, a BOOT-button E-stop, and recovery commands from the dashboard.*

![M001 served by the ESP32 on the FactoryOS dashboard](../../docs/screenshots/dashboard-esp32-machine.png)

## What it simulates

| Part | Behaviour |
|---|---|
| Sensors | The sensors in `simulator/config/machines.yaml` for each selected machine, with the same units, ranges, noise, thermal model, and profile effects as the Python model. For M001 these are rpm, temperature and vibration. |
| Actuators | `START`, `STOP` and `RESET_FAULT` change the simulated run state. The motor speed ramps up and down, and temperature follows. `SET_PROFILE` and the factory-wide profile change behaviour (heavy load, overheating, vibration fault trip, sensor disconnection, emergency shutdown). |
| Local E-stop input | Pressing **BOOT** (or typing `e` in the serial monitor) puts every simulated machine into `ESTOP` and publishes a `STATE_CHANGED` event with reason `LOCAL_ESTOP`. Recover from the dashboard: **Reset fault**, then **Start**. |
| Status LED | Short blip: not connected to FactoryOS. On: all machines running. Slow blink: stopped or idle. Fast blink: FAULT or ESTOP. |
| Heartbeats | `factory/system/heartbeat/esp32/{machine}` every 5 s, with RSSI, free heap, uptime and firmware version. |

### Contract behaviour

The firmware follows the same command rules as `simulator/factoryos_simulator/command.py`:

- **Validation:** commands are validated against `contracts/v1`. Unknown fields, bad UUIDs, non-allowlisted actions and mismatched topics are logged and dropped.
- **Acknowledgement:** `ACK` means only that the command was accepted. `COMPLETED` or `FAILED` (with a `reason_code`) follows separately.
- **Duplicates:** QoS 1 can deliver a command twice. A repeated `command_id` replays the recorded responses and is not acted on again. A reused ID with a different payload fails with `COMMAND_ID_REUSE`. The ledger is kept in RAM, and the MQTT session is clean, like the bundled simulator's. Commands sent while the device is offline are not delivered later, so FactoryOS marks them `TIMED_OUT`.
- **Expiry:** an expired command fails with `COMMAND_EXPIRED` and changes nothing.
- **Clock:** nothing is published until NTP has set the clock, so every timestamp is real UTC.
- **Saved state:** state, profile and cumulative counters are saved in NVS every 60 s and after every change. Counters such as kWh and parts never go backwards after a reboot.

## Quick start

1. **Wi-Fi.** In the repository's private `.env` (created by `make bootstrap`), set:

   ```
   ESP32_WIFI_SSID=your-network
   ESP32_WIFI_PASSWORD=your-password
   ```

   The ESP32 must be on the same network as the FactoryOS host. `ESP32_MQTT_HOST` defaults to this host's primary LAN address. Set it if the board should use a different address.

2. **Run everything** from the repository root:

   ```sh
   make esp32-demo
   ```

   This starts the stack with the device listener (`make esp32-stack-up`), builds and flashes the firmware (`make esp32-upload`), and follows the serial log (`make esp32-monitor`). Within a few seconds the log shows `wifi: connected`, `time: synchronized` and `mqtt: connecting`. On the dashboard, M001 then reports fresh data from the ESP32.

3. **Try it:**
   - Stop or start **Conveyor Motor 01** from the dashboard. The serial log shows the command, and the LED changes.
   - Press **BOOT** on the board. M001 goes to `ESTOP` on the dashboard, with the reason in its timeline.
   - Run `make demo-scenario SCENARIO=overheating`. The ESP32 machine heats up with the others.

4. **Hand the machine back** to the bundled simulator: `make esp32-stack-down`.

## Make targets

| Target | Purpose |
|---|---|
| `make esp32-demo` | Stack with device listener, then flash, then serial monitor |
| `make esp32-stack-up` / `esp32-stack-down` | Start the stack with or without the device listener. `ESP32_MACHINES` moves between the bundled simulator and the board. |
| `make esp32-upload` | Generate config, build and flash (`ESP32_SERIAL_PORT`, default `/dev/ttyUSB0`) |
| `make esp32-run` | Flash, then monitor |
| `make esp32-monitor` | Serial log at 115200 baud. Keys: `e` = local E-stop, `s` = status now. Exit with Ctrl+C. |
| `make esp32-build` | Compile only (no board needed) |
| `make esp32-test` | Host unit tests (`pio test -e native`) plus validation of the firmware's messages against `contracts/v1` |
| `make esp32-erase CONFIRM=yes` | Erase the board, including saved machine state |
| `make esp32-log-snapshot` | Restart the board and render 40 s of its real serial log, including a simulated E-stop, to `docs/screenshots/esp32-serial-log.svg` (Wi-Fi name and MAC masked) |

## Configuration (`.env`)

| Key | Default | Meaning |
|---|---|---|
| `ESP32_MACHINES` | `M001` | Up to 4 comma-separated machine IDs the board simulates. The bundled simulator stops simulating them while the overlay is on. |
| `ESP32_WIFI_SSID`, `ESP32_WIFI_PASSWORD` | — | Network the board joins (2.4 GHz). |
| `ESP32_MQTT_HOST` | this host's LAN address | Broker address the board connects to. |
| `ESP32_MQTT_PORT` / `ESP32_MQTT_BIND` | `1884` / `0.0.0.0` | Device listener port and the host address it is published on. |
| `ESP32_NTP_SERVER` | `pool.ntp.org` | Time source. Use a LAN NTP server on networks without internet access. |
| `ESP32_SERIAL_PORT` | `/dev/ttyUSB0` | Serial port for upload and monitor. |
| `MQTT_DEVICE_PASSWORD` | generated | Password of the `factoryos_device` broker account (`make bootstrap-upgrade`). |

`scripts/generate_config.py` builds `include/device_config.h` from `simulator/config/machines.yaml` and `factory.yaml`, so the board always simulates the machines as FactoryOS has registered them. It also writes `include/device_secrets.h` (mode 0600) from `.env`. Both files are gitignored and regenerated on every build. Never commit `device_secrets.h`: it contains the Wi-Fi and broker credentials, which are compiled into the firmware image.

## Security notes

- The device listener (`compose.esp32.yaml`) is opt-in. It accepts only the `factoryos_device` account. That account can publish raw simulator telemetry, command results and state, and heartbeats under `esp32/`, and can read commands and profile changes (`mosquitto/config/aclfile-devices`). It cannot reach normalized telemetry, alarms, health or EdgeX topics. Its data passes the same EdgeX ingress validation as any simulator event.
- The listener is **plain MQTT without TLS**, meant for a trusted demo network. Anyone who can capture traffic on that network can read the device password. Do not use the overlay on untrusted networks, and do not combine it with `compose.prod.yaml` there.
- The device account has the same trust level as the bundled simulator. A holder of the password can publish data for any machine ID.
- With `ufw` or another host firewall, Docker-published ports usually bypass the firewall's rules. Restrict the listener with `ESP32_MQTT_BIND` (for example, to the LAN interface address) if needed.

## Layout

```
examples/esp32-factoryos-node/
├── platformio.ini              esp32dev (Arduino core 2.0.17) and native test environments
├── src/main.cpp                Wi-Fi, NTP, esp-mqtt (QoS 1), NVS, BOOT button and LED
├── lib/factoryos_core/src/     Hardware-independent core, unit-tested on the host
│   ├── fos_model.*             Machine model (port of simulator/factoryos_simulator/model.py)
│   ├── fos_protocol.*          Topics, contract messages, command validation, dedup ledger
│   ├── fos_time.*              RFC 3339 UTC formatting and parsing
│   └── fos_types.*             Configuration types and contract enums
├── scripts/generate_config.py  Generates include/device_config.h and include/device_secrets.h
├── scripts/serial_snapshot.py  Renders the board's serial log to an SVG for the docs
└── test/test_core/             Unity tests (pio test -e native)
```

## Troubleshooting

| Serial log | Cause and fix |
|---|---|
| `NOT PROVISIONED` | Set `ESP32_WIFI_SSID` in `.env`, then run `make esp32-upload`. |
| `wifi: disconnected; reconnecting` repeating | Wrong SSID or password, or a 5 GHz-only network. The ESP32 needs 2.4 GHz. |
| No `time: synchronized` | The network blocks NTP. Set `ESP32_NTP_SERVER` to a reachable server. |
| `broker refused the connection (code 5)` | The stack is running without `compose.esp32.yaml`, or `MQTT_DEVICE_PASSWORD` changed since flashing. Run `make esp32-stack-up`, then `make esp32-upload`. |
| `mqtt=down` without a refusal | The broker isn't reachable. Check `ESP32_MQTT_HOST`, the port (`ESP32_MQTT_PORT`), and any firewall between the board and the host. |
| Machine stale on the dashboard while the board says `mqtt=up` | Check `make logs SERVICE=edgex-ingress-bridge` for rejected events, and confirm that `ESP32_MACHINES` matches the IDs in the overlay (re-run `make esp32-stack-up`). |
