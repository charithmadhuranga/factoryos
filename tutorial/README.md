# FactoryOS tutorial videos

Source for two videos built with the
[youtube-video-creator-skill](https://github.com/charithmadhuranga/youtube-video-creator-skill):

1. **Project demo** (`demo/`): a narration-free screen recording of the real
   dashboard with title card, section bumpers and captions. About 3:45 at 1080p30.
2. **Narrated tutorial** (`narration/` + `video/`): intro, twelve chapters and an
   outro (about 18 minutes of narration) in Manim motion graphics. Chapters cut
   to windows of the demo recordings where a paragraph carries a
   `<!-- demo: section from-to -->` cue.

| Segment | Topic | Kind |
|---|---|---|
| `intro` | What FactoryOS is | motion graphics |
| `ch1` | Architecture overview | motion graphics |
| `ch2` | Contracts and the simulator | under the hood |
| `ch3` | Inside the EdgeX pipeline | under the hood |
| `ch4` | Node-RED and TimescaleDB | under the hood |
| `ch5` | Running the stack | motion graphics |
| `ch6` | Monitoring: overview, live, analytics | demo clips |
| `ch7` | Commands and the ESP32 | demo clips |
| `ch8` | Command lifecycle and firmware internals | under the hood |
| `ch9` | Alarms and automation | demo clips |
| `ch10` | Alarm and automation engines | under the hood |
| `ch11` | Energy, production, EdgeX, Node-RED, access | demo clips |
| `ch12` | Security and realtime | under the hood |
| `end` | Wrap-up | motion graphics |

Everything on screen is live state from a running stack. No responses are
mocked. FactoryOS stays simulation only, and the ESP32 controls nothing physical.

## Layout

| Path | What |
|---|---|
| `demo/demo.json` | Sections, viewport, intro/outro text |
| `demo/shots.mjs` | One Playwright function per section (setup logs in off camera) |
| `demo/recorder/record.mjs` | CDP screencast recorder (adds `skipUntil` time-skip cuts) |
| `demo/video/` | Overlays, compose, concat (`demo_theme.py` = FactoryOS palette) |
| `narration/*.md` | Narration scripts, one per segment |
| `video/segments.py` | Beats per segment; demo cues become clip beats |
| `tools/` | Reset script, ESP32 serial console, narration/cue checkers |

## Prerequisites

```bash
cd tutorial
uv venv .venv --python 3.12
uv pip install --python .venv/bin/python "manim>=0.22,<0.23" faster-whisper
npm i -D playwright@1.55.0 && npx playwright install chromium
```

You also need `ffmpeg`/`ffprobe` and the running stack: `make esp32-demo`, or
`make demo` if you leave out the ESP32 section.

## 1. Record and build the demo

```bash
# Hold the ESP32 port open: opening it fresh reboots the board.
~/.platformio/penv/bin/python tools/esp32_console.py \
    --control /tmp/factoryos-esp32.keys --log /tmp/factoryos-esp32.log &

tools/reset_demo.sh                      # normal profile, every machine RUNNING
DEMO_NODE_MODULES=$PWD/node_modules .venv/bin/python demo/video/demo_build.py record
tools/reset_demo.sh                      # the alarms section leaves 'overheating' on
.venv/bin/python demo/video/demo_build.py grid <section>   # review contact sheets
.venv/bin/python demo/video/demo_build.py overlays
.venv/bin/python demo/video/demo_build.py compose
.venv/bin/python demo/video/demo_build.py concat           # → demo/final/factoryos-demo.mp4
.venv/bin/python demo/video/demo_build.py chapters         # → demo/final/chapters.txt
```

Record one section with `record <id>`. Add `--headed` to watch it. The
`esp32` section sends the `e` key (simulated local E-stop) through the
console's control file, which you can override with `ESP32_CONTROL`.

## 2. Record the narration

For each `narration/<id>.md`, record `narration/<id>.mp3`:
`intro`, `ch1` … `ch12`, `end`.

- Read the text word for word. Skip the `# heading` line and the
  `<!-- demo: ... -->` comments, which are never spoken.
- Pause briefly between paragraphs. Each paragraph is one timing unit.
- One mp3 per file. Don't read two chapters into one recording.

## 3. Build the narrated tutorial

```bash
.venv/bin/python tools/verify_narration.py narration/ --json sync.json   # every pair must MATCH (≥ 0.93)
PYTHONPATH=video .venv/bin/python tools/check_cues.py narration/ --recordings demo/recordings
.venv/bin/python video/build.py schedule
.venv/bin/python video/build.py render
.venv/bin/python video/build.py mux
.venv/bin/python video/build.py concat
```

If you re-record a demo section, its timing changes. Re-check the cues in
that chapter before muxing again.
