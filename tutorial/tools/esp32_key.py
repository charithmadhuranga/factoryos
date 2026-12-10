#!/usr/bin/env python3
"""Queue one key for the running esp32_console.py (`e` = local E-stop, `s` = status).

    python3 tutorial/tools/esp32_key.py e --control /tmp/esp32.keys
"""
from __future__ import annotations

import argparse
import time
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("key", choices=["e", "s"])
    parser.add_argument("--control", type=Path, required=True)
    args = parser.parse_args()
    if not args.control.exists():
        raise SystemExit("esp32_console.py is not running (control file missing)")
    with args.control.open("a") as f:
        f.write(args.key)
    deadline = time.time() + 3
    while time.time() < deadline:
        if not args.control.read_text():
            print(f"sent '{args.key}'")
            return 0
        time.sleep(0.1)
    raise SystemExit("console did not pick up the key within 3 s")


if __name__ == "__main__":
    raise SystemExit(main())
