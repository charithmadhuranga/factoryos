#!/usr/bin/env python3
"""Capture the ESP32's serial log and render it as an SVG terminal image.

    python scripts/serial_snapshot.py --port /dev/ttyUSB0 --out log.svg [--reset] [--seconds 40] [--send e@18]

Used by `make esp32-log-snapshot` to produce docs/screenshots/esp32-serial-log.svg
from a real device run. The Wi-Fi network name and the board's MAC address are
masked in the image. Needs pyserial (bundled with PlatformIO's Python).
"""

from __future__ import annotations

import argparse
import html
import re
import sys
import time
from pathlib import Path

import serial  # pyserial

LINE = re.compile(r"\[factoryos\s+(\d+)\] (.*)")
COLOURS = {
    "error": "#f87171",
    "warn": "#fbbf24",
    "ok": "#34d399",
    "info": "#93c5fd",
    "text": "#e5e7eb",
    "dim": "#6b7280",
}


def mask(text: str) -> str:
    text = re.sub(r'joining "[^"]*"', 'joining "<wifi-ssid>"', text)
    return re.sub(r"factoryos-esp32-([0-9a-f]{6})[0-9a-f]{6}", r"factoryos-esp32-\1xxxxxx", text)


def colour(message: str) -> str:
    if "refused" in message or "rejected" in message or "NOT PROVISIONED" in message:
        return COLOURS["error"]
    if "E-stop" in message or "ESTOP" in message:
        return COLOURS["warn"]
    if message.startswith(("wifi: connected", "time: synchronized", "command: processed")) or "mqtt=up" in message:
        return COLOURS["ok"]
    if message.startswith(("machine:", "mqtt:", "state:", "input:")):
        return COLOURS["info"]
    return COLOURS["text"]


def capture(port: str, seconds: float, reset: bool, sends: list[tuple[str, float]]) -> list[tuple[int, str]]:
    device = serial.Serial(port, 115200, timeout=0.2)
    if reset:
        device.dtr = False
        device.rts = True
        time.sleep(0.1)
        device.rts = False
    started = time.time()
    pending = sorted(sends, key=lambda item: item[1])
    buffer = b""
    while time.time() - started < seconds:
        while pending and time.time() - started >= pending[0][1]:
            device.write(pending.pop(0)[0].encode())
        buffer += device.read(4096)
    device.close()
    lines = []
    for raw in buffer.decode(errors="replace").splitlines():
        match = LINE.search(raw)
        if match:
            lines.append((int(match.group(1)), mask(match.group(2))))
    return lines


def render(lines: list[tuple[int, str]], title: str) -> str:
    char_w, line_h, pad = 7.8, 19, 18
    texts = [f"[{ms / 1000:8.3f}s] {message}" for ms, message in lines]
    width = int(max(len(t) for t in texts) * char_w + pad * 2) if texts else 600
    width = max(width, 720)
    height = int(len(texts) * line_h + pad * 2 + 34)
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" '
        'font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="13">',
        f'<rect width="{width}" height="{height}" rx="10" fill="#0b1220"/>',
        f'<rect width="{width}" height="30" rx="10" fill="#1f2937"/><rect y="20" width="{width}" height="10" fill="#1f2937"/>',
        '<circle cx="18" cy="15" r="5" fill="#f87171"/><circle cx="36" cy="15" r="5" fill="#fbbf24"/>'
        '<circle cx="54" cy="15" r="5" fill="#34d399"/>',
        f'<text x="{width / 2}" y="19" fill="#9ca3af" text-anchor="middle">{html.escape(title)}</text>',
    ]
    y = 30 + pad + 6
    for (ms, message), _text in zip(lines, texts):
        out.append(
            f'<text x="{pad}" y="{y}" xml:space="preserve"><tspan fill="{COLOURS["dim"]}">[{ms / 1000:8.3f}s]</tspan>'
            f'<tspan fill="{colour(message)}"> {html.escape(message)}</tspan></text>'
        )
        y += line_h
    out.append("</svg>")
    return "\n".join(out) + "\n"


def parse_send(value: str) -> tuple[str, float]:
    key, _, at = value.partition("@")
    if len(key) != 1 or not at:
        raise argparse.ArgumentTypeError("use KEY@SECONDS, for example e@18")
    return key, float(at)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", default="/dev/ttyUSB0")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--seconds", type=float, default=40)
    parser.add_argument("--reset", action="store_true", help="reset the board first to capture the boot sequence")
    parser.add_argument("--send", type=parse_send, action="append", default=[], help="KEY@SECONDS, e.g. e@18 or s@30")
    parser.add_argument("--title", default="make esp32-monitor  —  FactoryOS ESP32 device simulator")
    args = parser.parse_args()
    try:
        lines = capture(args.port, args.seconds, args.reset, args.send)
    except serial.SerialException as error:
        print(f"Cannot read {args.port}: {error}", file=sys.stderr)
        return 1
    if not lines:
        print("No FactoryOS log lines received. Is the firmware flashed?", file=sys.stderr)
        return 1
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(render(lines, args.title), encoding="utf-8")
    print(f"Wrote {args.out} ({len(lines)} lines)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
