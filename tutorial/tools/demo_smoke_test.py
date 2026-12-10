#!/usr/bin/env python3
"""Smoke test for the screen-demo mode.

Scaffolds templates/demo/ + the fixture app into a temp project, serves the
fixture on 127.0.0.1:8765, then runs record → overlays → compose → concat →
grid and checks the outputs exist with sane durations.

    python templates/demo_smoke_test.py --venv /path/to/.venv [--keep]

Needs: a venv with Manim, ffmpeg/ffprobe on PATH, Node, and Playwright with
Chromium reachable from the temp project (set DEMO_NODE_MODULES to a
node_modules folder that has `playwright` or `@playwright/test`).
"""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

SKILL = Path(__file__).resolve().parent.parent
TPL = SKILL / "templates" / "demo"


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--venv", required=True, help="venv that has manim installed")
    p.add_argument("--keep", action="store_true", help="keep the temp project")
    a = p.parse_args()

    tmp = Path(tempfile.mkdtemp(prefix="demo-smoke-"))
    demo = tmp / "demo"
    shutil.copytree(TPL / "recorder", demo / "recorder")
    shutil.copytree(TPL / "video", demo / "video")
    for f in ("demo.json", "shots.mjs", "short.json", "demo.mobile.json", "short.mobile.json"):
        shutil.copy(TPL / "fixtures" / f, demo / f)
    (tmp / ".venv").symlink_to(Path(a.venv).resolve())

    handler = functools.partial(http.server.SimpleHTTPRequestHandler,
                                directory=str(TPL / "fixtures" / "site"))
    handler.log_message = lambda *x: None
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 8765), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    py = str(tmp / ".venv" / "bin" / "python")
    build = str(demo / "video" / "demo_build.py")
    ok = True
    try:
        short = str(demo / "video" / "short_build.py")
        steps = [(build, ["record"]), (build, ["overlays"]), (build, ["compose"]),
                 (build, ["concat"]), (build, ["grid", "final"]), (short, ["all"]),
                 ("node", [str(demo / "recorder" / "record.mjs"), str(demo), "--spec",
                           "demo.mobile.json", "--out", "recordings-mobile"]),
                 (short, ["all", "--spec", "short.mobile.json"])]
        for script, step in steps:
            print(f"\n=== {Path(script).stem} {' '.join(step)}")
            cmd = ["node", *step] if script == "node" else [py, script, *step]
            r = subprocess.run(cmd, cwd=tmp)
            if r.returncode:
                print(f"FAIL: {step[0]}")
                ok = False
                break
        if ok:
            spec = json.loads((demo / "demo.json").read_text())
            final = demo / "final" / f"{spec['slug']}.mp4"
            dur = float(subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of",
                 "csv=p=0", str(final)], capture_output=True, text=True).stdout or 0)
            short_mp4 = demo / "final" / "acme-lights-short.mp4"
            sw = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                                 "-show_entries", "stream=width,height", "-of", "csv=p=0",
                                 str(short_mp4)], capture_output=True, text=True).stdout.strip()
            mw = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                                 "-show_entries", "stream=width,height", "-of", "csv=p=0",
                                 str(demo / "final" / "acme-lights-short-mobile.mp4")],
                                capture_output=True, text=True).stdout.strip()
            rec_m = json.loads((demo / "recordings-mobile" / "overview.json").read_text())
            checks = {
                "mobile take is 1080x2160": rec_m["size"] == {"width": 1080, "height": 2160},
                "mobile short is 1080x1920": mw == "1080,1920",
                "final video": final.exists() and dur > 10,
                "short is 1080x1920": sw == "1080,1920",
                "short cover": (demo / "final" / "acme-lights-short-cover.jpg").exists(),
                "chapters": (demo / "final" / "chapters.txt").exists(),
                "grid": (demo / "review" / "grid_final.jpg").exists(),
                "captions recorded": all(
                    json.loads((demo / "recordings" / f"{s['id']}.json").read_text())["captions"]
                    for s in spec["sections"]),
            }
            for k, v in checks.items():
                print(f"{'PASS' if v else 'FAIL'}  {k}")
            ok = all(checks.values())
            print(f"\nfinal: {final}  ({dur:.1f}s)")
    finally:
        srv.shutdown()
        if not a.keep and ok:
            shutil.rmtree(tmp, ignore_errors=True)
        else:
            print(f"temp project kept at {tmp}")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
