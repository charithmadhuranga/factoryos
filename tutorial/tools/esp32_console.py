#!/usr/bin/env python3
"""Hold the ESP32 serial port open for a recording session.

Opening the CP2102 port toggles the board's auto-reset lines, so a key sent by
a fresh process reboots the board instead of reaching the firmware. This
process opens the port once, logs the console (MAC addresses masked) and
forwards keys that `esp32_key.py` drops into the control file.

    python3 tutorial/tools/esp32_console.py --control /tmp/esp32.keys --log /tmp/esp32.log
"""
from __future__ import annotations

import argparse
import re
import time
from pathlib import Path

import serial

MAC = re.compile(rb"([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}")
ALLOWED = {"e", "s"}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", default="/dev/ttyUSB0")
    parser.add_argument("--control", type=Path, required=True)
    parser.add_argument("--log", type=Path, required=True)
    args = parser.parse_args()
    args.control.write_text("")
    device = serial.Serial()
    device.port, device.baudrate, device.timeout = args.port, 115200, 0.2
    device.dtr = device.rts = False
    device.open()
    with args.log.open("ab") as log:
        while True:
            data = device.read(1024)
            if data:
                log.write(MAC.sub(b"<mac>", data))
                log.flush()
            keys = args.control.read_text() if args.control.exists() else ""
            if keys:
                args.control.write_text("")
                for key in keys:
                    if key in ALLOWED:
                        device.write(key.encode())
                        log.write(f"\n[console] sent '{key}' at {time.strftime('%H:%M:%S')}\n".encode())


if __name__ == "__main__":
    raise SystemExit(main())
