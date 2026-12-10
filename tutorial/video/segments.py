"""Content spec for the FactoryOS narrated tutorial.

Each segment pairs narration/<id>.md with narration/<id>.mp3. Beats claim
half-open paragraph ranges that must tile the script exactly (``build.py
schedule`` enforces it). Paragraphs carrying a ``<!-- demo: ... -->`` cue
become ``clip`` beats automatically via ``cue_beats``: they cut to that window
of the real screen-demo recording in demo/recordings/.

Paragraph indices count from 0 after headings and comments are stripped (see
timing.read_paragraphs). Re-run ``build.py schedule`` after any script edit.

Chapter plan: architecture deep dive first (1-4), then running and using the
platform (5-7, 9, 11), with "under the hood" chapters after the command and
alarm demos (8, 10) and security/realtime last (12).
"""

from pathlib import Path

from timing import cue_beats, merge_beats

ROOT = Path(__file__).resolve().parent.parent
REC = "demo/recordings"

ORDER = ["intro", "ch1", "ch2", "ch3", "ch4", "ch5", "ch6", "ch7", "ch8",
         "ch9", "ch10", "ch11", "ch12", "end"]


def _clips(seg_id: str) -> list[dict]:
    return cue_beats(ROOT / f"narration/{seg_id}.md", recordings=REC)


def _chapter(number: int, title: str, sub: str) -> dict:
    return {"type": "title", "paras": (0, 1), "eyebrow": f"Chapter {number:02d}",
            "text": title, "sub": sub}


def _seg(seg_id: str, number: int, title: str, beats: list[dict]) -> dict:
    return {"id": seg_id, "number": number, "title": title,
            "script": f"narration/{seg_id}.md", "audio": f"narration/{seg_id}.mp3",
            "beats": beats}


SEGMENTS: dict[str, dict] = {
    "intro": {
        "id": "intro",
        "title": "FactoryOS",
        "script": "narration/intro.md",
        "audio": "narration/intro.mp3",
        "beats": [
            {"type": "title", "paras": (0, 1), "eyebrow": "Tutorial",
             "text": "FactoryOS", "sub": "Industrial edge monitoring and automation"},
            {"type": "statement", "paras": (1, 2),
             "text": "Factory simulator + ESP32 device simulator",
             "sub": "The whole platform on one laptop"},
            {"type": "grid", "paras": (2, 3), "cols": 3, "items": [
                {"title": "Telemetry", "text": "Live, normalized, with quality"},
                {"title": "Commands", "text": "Acknowledged, then completed"},
                {"title": "Alarms", "text": "Thresholds, ack, history"},
                {"title": "Analytics", "text": "TimescaleDB trends, CSV"},
                {"title": "Automation", "text": "Validated rules, dry run"},
                {"title": "ESP32 simulator", "text": "Device firmware over MQTT"},
            ]},
            {"type": "pipeline", "paras": (3, 4),
             "steps": ["MQTT", "EdgeX", "Node-RED", "Timescale"]},
            {"type": "statement", "paras": (4, 5),
             "text": "Simulation only",
             "sub": "FactoryOS never controls real equipment"},
        ],
    },

    # ------------------------------------------------ architecture deep dive
    "ch1": _seg("ch1", 1, "Architecture", [
        _chapter(1, "Architecture", "One path for every feature"),
        {"type": "pipeline", "paras": (1, 3),
         "steps": ["Simulator", "MQTT raw topics", "EdgeX", "Normalized contract"]},
        {"type": "pipeline", "paras": (3, 5),
         "steps": ["Node-RED", "Timescale", "API + SSE", "Dashboard"]},
        {"type": "statement", "paras": (5, 6),
         "text": "The browser never touches MQTT or the database",
         "sub": "Every read and write goes through the authenticated API"},
        {"type": "pipeline", "paras": (6, 7),
         "steps": ["Command published", "ACK", "Actual result"]},
        {"type": "statement", "paras": (7, 8),
         "text": "ACK is acceptance, not completion"},
        {"type": "statement", "paras": (8, 9),
         "text": "At least once in, stored once",
         "sub": "Every message carries an ID; duplicates are ignored"},
        {"type": "bullets", "paras": (9, 10), "heading": "Coming up: under the hood",
         "items": ["Contracts and the simulator", "The EdgeX pipeline",
                   "Node-RED and TimescaleDB"]},
    ]),

    "ch2": _seg("ch2", 2, "Contracts and the simulator", [
        _chapter(2, "Contracts and the simulator", "Every message has a schema"),
        {"type": "grid", "paras": (1, 2), "cols": 2, "card_h": 0.9, "items": [
            "telemetry", "command", "command-result", "machine-state",
            "heartbeat", "simulator-profile", "alarm-transition", "automation-rule"]},
        {"type": "code", "paras": (2, 4), "heading": "contracts/v1/telemetry.schema.json",
         "lines": ['{ "schema_version": 1,',
                   '  "event_id": "sim-M003-…-000042",',
                   '  "machine_id": "M003", "device_id": "industrial_pump_01",',
                   '  "timestamp": "2026-12-10T05:35:58.143Z",',
                   '  "machine_state": "RUNNING",',
                   '  "measurements": {',
                   '    "temperature": { "value": 61.2, "unit": "Cel", "quality": "GOOD" } } }']},
        {"type": "statement", "paras": (4, 5),
         "text": "One schema, validated on both sides"},
        {"type": "grid", "paras": (5, 6), "cols": 4, "items": [
            {"title": "Line A", "text": "Conveyors, CNC machines"},
            {"title": "Line B", "text": "Pumps, compressor"},
            {"title": "Environment", "text": "Fan, environmental unit"},
            {"title": "Power", "text": "Power meter"},
        ]},
        {"type": "bullets", "paras": (6, 7), "heading": "Each simulated machine",
         "items": ["State model: running, stopped, fault, E-stop",
                   "Temperature with a thermal time constant",
                   "Persistent faults trip the machine"]},
        {"type": "grid", "paras": (7, 8), "cols": 2, "card_h": 1.0, "items": [
            "normal", "heavy_load", "overheating",
            "vibration_fault", "sensor_disconnection", "emergency_shutdown"]},
        {"type": "statement", "paras": (8, 9),
         "text": "Delivered twice, executed once",
         "sub": "Command IDs are remembered and answered, not re-run"},
    ]),

    "ch3": _seg("ch3", 3, "Inside the EdgeX pipeline", [
        _chapter(3, "Inside the EdgeX pipeline", "Follow one reading"),
        {"type": "code", "paras": (1, 2), "heading": "1 · Raw simulator event",
         "lines": ["factory/simulator/machine/{machine_id}/telemetry"]},
        {"type": "pipeline", "paras": (2, 3),
         "steps": ["Validate raw event", "machine_id → device", 'Wrap {"telemetry": …}']},
        {"type": "code", "paras": (3, 4), "heading": "2 · EdgeX device service input",
         "lines": ["factory/edgex/incoming/{device_id}/telemetry"]},
        {"type": "bullets", "paras": (4, 6), "heading": "Inside EdgeX 4.0",
         "items": ["core-metadata: device + read-only JSON resource",
                   "device-mqtt: message → EdgeX event",
                   "core-data: stores the event",
                   "Own message bus and database"]},
        {"type": "code", "paras": (6, 7), "heading": "3 · Application service export",
         "lines": ["factory/edgex/export"]},
        {"type": "code", "paras": (7, 8), "heading": "4 · Normalized, unchanged contract",
         "lines": ["factory/telemetry/{machine_id}"]},
        {"type": "statement", "paras": (8, 9),
         "text": "Adapters change. The contract does not."},
        {"type": "grid", "paras": (9, 10), "cols": 3, "items": [
            {"title": "Simulator", "text": "raw topics only"},
            {"title": "EdgeX services", "text": "ingress / export identities"},
            {"title": "Node-RED", "text": "normalized + commands"},
            {"title": "ESP32", "text": "own listener and ACL"},
            {"title": "Browser", "text": "no broker credentials"},
            {"title": "Broker", "text": "per-topic access lists"},
        ]},
    ]),

    "ch4": _seg("ch4", 4, "Node-RED and TimescaleDB", [
        _chapter(4, "Node-RED and TimescaleDB", "From message to stored reading"),
        {"type": "grid", "paras": (1, 2), "cols": 3, "items": [
            "Telemetry ingestion", "Alarm engine", "Commands & machine state",
            "Automation runtime", "Health & heartbeats", "API & scheduled jobs"]},
        {"type": "statement", "paras": (2, 3),
         "text": "Thin flows, tested modules",
         "sub": "Logic lives in versioned JavaScript, not in function nodes"},
        {"type": "pipeline", "paras": (3, 4),
         "steps": ["Schema check", "Device mapping", "Accept / reject"]},
        {"type": "statement", "paras": (4, 5),
         "text": "Rejected, with a reason",
         "sub": "Visible on the system health page, never silently dropped"},
        {"type": "code", "paras": (5, 6), "heading": "Idempotent by design",
         "lines": ["PRIMARY KEY (time, machine_id, sensor_name, source_event_id)",
                   "", "-- a redelivered event inserts nothing"]},
        {"type": "statement", "paras": (6, 7),
         "text": "Database down? Defer and retry.",
         "sub": "Never lost, never reported as stored"},
        {"type": "bullets", "paras": (7, 8), "heading": "telemetry hypertable",
         "items": ["Compressed after 7 days", "Dropped after 365 days", "Both by policy"]},
        {"type": "code", "paras": (8, 9), "heading": "telemetry_hourly",
         "lines": ["time_bucket('1 hour', time)",
                   "min(value), avg(value), max(value), count(*)",
                   "materialized_only = false   -- real-time aggregation"]},
        {"type": "statement", "paras": (9, 10),
         "text": "Stored in UTC", "sub": "Converted to local time only for display"},
    ]),

    # ------------------------------------------------- using the platform
    "ch5": _seg("ch5", 5, "Running the stack", [
        _chapter(5, "Running the stack", "Pinned services in Docker Compose"),
        {"type": "code", "paras": (1, 2), "heading": "Start everything",
         "lines": ["$ make demo", "",
                   "  secrets → build → up --wait → health checks",
                   "  Dashboard: http://127.0.0.1:8080"]},
        {"type": "code", "paras": (2, 3), "heading": "Logins",
         "lines": ["$ make credentials", "", "  Administrator · Engineer · Operator"]},
        {"type": "code", "paras": (3, 4), "heading": "With the ESP32 board",
         "lines": ["$ make esp32-demo", "",
                   "  device listener :1884 → flash firmware → M001 on hardware"]},
        {"type": "code", "paras": (4, 5), "heading": "Reset and stop",
         "lines": ["$ make demo-reset", "$ make down"]},
        {"type": "statement", "paras": (5, 6),
         "text": "127.0.0.1:8080", "sub": "Open the dashboard and sign in"},
    ]),

    "ch6": _seg("ch6", 6, "Monitoring", merge_beats(
        [_chapter(6, "Monitoring", "Overview, live telemetry, analytics")],
        _clips("ch6"),
    )),

    "ch7": _seg("ch7", 7, "Commands and the ESP32", merge_beats(
        [
            _chapter(7, "Commands and the ESP32", "Control a machine, safely"),
            {"type": "bullets", "paras": (4, 6), "heading": "M001 is a real ESP32",
             "items": ["PlatformIO + Arduino firmware",
                       "Simulated speed, temperature, vibration",
                       "Same MQTT contract as the simulator",
                       "Local E-stop on the BOOT button"]},
        ],
        _clips("ch7"),
    )),

    "ch8": _seg("ch8", 8, "Under the hood: commands", [
        _chapter(8, "Under the hood: commands", "From button press to real result"),
        {"type": "code", "paras": (1, 2), "heading": "1 · Recorded first",
         "lines": ["commands: command_id · expected_results · expires_at (+10 s)"]},
        {"type": "code", "paras": (2, 3), "heading": "2 · Then published",
         "lines": ["factory/machines/{machine_id}/command", "",
                   "broker down → PUBLISH_FAILED (not 'sent')"]},
        {"type": "pipeline", "paras": (3, 4),
         "steps": ["ACK", "COMPLETED / FAILED", "Resulting state"]},
        {"type": "grid", "paras": (4, 5), "cols": 2, "items": [
            {"title": "TIMED_OUT", "text": "Outcome unknown, not failed"},
            {"title": "LATE_RESULT", "text": "Kept and flagged when it arrives"},
        ]},
        {"type": "pipeline", "paras": (5, 6),
         "steps": ["ACK + COMPLETED, same ms", "COMPLETED wins the lock", "Late ACK"]},
        {"type": "statement", "paras": (6, 7),
         "text": "A late ACK can never undo a final result",
         "sub": "Fixed while recording this tutorial, now covered by a test"},
        {"type": "statement", "paras": (7, 8),
         "text": "Firmware ledger: last 32 command IDs",
         "sub": "Each with a fingerprint of its payload"},
        {"type": "grid", "paras": (8, 9), "cols": 3, "items": [
            {"title": "Repeat", "text": "Answered from the ledger"},
            {"title": "COMMAND_ID_REUSE", "text": "Same ID, new payload"},
            {"title": "COMMAND_EXPIRED", "text": "Past its expiry"},
        ]},
        {"type": "bullets", "paras": (9, 10), "heading": "ESP32 firmware",
         "items": ["Waits for NTP before publishing", "MQTT QoS 1",
                   "State persisted in flash (NVS)"]},
        {"type": "statement", "paras": (10, 11),
         "text": "One owner per machine",
         "sub": "Board on listener :1884; simulator skips M001"},
    ]),

    "ch9": _seg("ch9", 9, "Alarms and automation", merge_beats(
        [
            _chapter(9, "Alarms and automation", "From detection to response"),
            {"type": "statement", "paras": (5, 6),
             "text": "Alarms detect. Automation responds."},
            {"type": "bullets", "paras": (10, 11), "heading": "Every enabled rule is",
             "items": ["Rate limited", "Duplicate suppressed", "Loop protected", "Audited"]},
        ],
        _clips("ch9"),
    )),

    "ch10": _seg("ch10", 10, "Under the hood: alarms and rules", [
        _chapter(10, "Under the hood: alarms and rules", "Predictable by design"),
        {"type": "pipeline", "paras": (1, 2),
         "steps": ["Accepted reading", "Warning / critical limits", "Alarm level"]},
        {"type": "grid", "paras": (2, 3), "cols": 2, "items": [
            {"title": "Hysteresis", "text": "Clear only past the band"},
            {"title": "Cooldown", "text": "No instant reopen"},
        ]},
        {"type": "grid", "paras": (3, 4), "cols": 3, "items": [
            {"title": "Bad quality", "text": "Data quality alarm"},
            {"title": "Machine fault", "text": "Fault alarm"},
            {"title": "Stale data", "text": "Silent for 30 s"},
        ]},
        {"type": "statement", "paras": (4, 5),
         "text": "One open alarm per key",
         "sub": "Enforced by a unique index; work per key runs in order"},
        {"type": "pipeline", "paras": (5, 6),
         "steps": ["Open", "Update", "Ack", "Resolve"]},
        {"type": "pipeline", "paras": (6, 7),
         "steps": ["Trigger", "Conditions", "Delay", "Actions"]},
        {"type": "bullets", "paras": (7, 8), "heading": "Allow-listed actions",
         "items": ["Create a notification", "Send a simulator command (confirmed)"]},
        {"type": "statement", "paras": (8, 9),
         "text": "Draft vs. published",
         "sub": "Edits never change the running version"},
        {"type": "code", "paras": (9, 10), "heading": "Exactly once per trigger",
         "lines": ["UNIQUE (rule_id, rule_version, trigger_event_id)"]},
        {"type": "grid", "paras": (10, 11), "cols": 2, "items": [
            {"title": "30 / minute", "text": "Default rate limit"},
            {"title": "Depth 3", "text": "Rule chains stop here"},
        ]},
    ]),

    "ch11": _seg("ch11", 11, "Operations and platform", merge_beats(
        [_chapter(11, "Operations and platform", "Energy, production, EdgeX, Node-RED, access")],
        _clips("ch11"),
    )),

    "ch12": _seg("ch12", 12, "Security and realtime", [
        _chapter(12, "Security and realtime", "Defended at the server"),
        {"type": "bullets", "paras": (1, 2), "heading": "Nginx: the only exposed port",
         "items": ["Serves the dashboard, proxies the API",
                   "Strict security headers",
                   "Content-Security-Policy: self only"]},
        {"type": "statement", "paras": (2, 3),
         "text": "Everything else stays internal",
         "sub": "Node-RED editor: own login, loopback only"},
        {"type": "grid", "paras": (3, 4), "cols": 3, "items": [
            {"title": "bcrypt", "text": "Password hashes"},
            {"title": "HttpOnly cookie", "text": "SameSite session"},
            {"title": "CSRF token", "text": "On every write"},
        ]},
        {"type": "grid", "paras": (4, 5), "cols": 2, "items": [
            {"title": "5 failures", "text": "Locked for 15 minutes"},
            {"title": "Constant time", "text": "No username probing"},
        ]},
        {"type": "statement", "paras": (5, 6),
         "text": "Permissions are checked on the server",
         "sub": "A hidden button is convenience, not protection"},
        {"type": "pipeline", "paras": (6, 7),
         "steps": ["Events", "Nginx", "Server-sent events", "Browser"]},
        {"type": "statement", "paras": (7, 8),
         "text": "Reconnect, then resync over HTTP",
         "sub": "No silent gaps"},
        {"type": "bullets", "paras": (8, 9), "heading": "Pushed to the browser",
         "items": ["permissions_changed → console reloads", "session_ended → sign in again"]},
        {"type": "statement", "paras": (9, 10),
         "text": "Secrets: generated locally",
         "sub": "Never committed, never logged"},
    ]),

    "end": {
        "id": "end",
        "title": "Wrap-up",
        "script": "narration/end.md",
        "audio": "narration/end.mp3",
        "beats": [
            {"type": "statement", "paras": (0, 1),
             "text": "Industrial edge monitoring and automation",
             "sub": "On a laptop"},
            {"type": "pipeline", "paras": (1, 2),
             "steps": ["Devices", "MQTT", "EdgeX", "Node-RED", "Dashboard"]},
            {"type": "code", "paras": (2, 3), "heading": "Try it",
             "lines": ["$ git clone https://github.com/charithmadhuranga/factoryos", "$ make demo"]},
            {"type": "statement", "paras": (3, 4),
             "text": "Subscribe to Proto Vision Lab",
             "sub": "Turn on notifications for more videos"},
            {"type": "outro", "paras": (4, 5),
             "text": "Thank you for watching!", "sub": "GitHub link in the description"},
        ],
    },
}
