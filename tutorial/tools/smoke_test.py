#!/usr/bin/env python3
"""Prove the template pipeline works end-to-end on fixture narration.

Scaffolds ``templates/`` into a temp project, generates silent fixture mp3s,
then runs the three cheap gates:

  1. ``build.py diagram``  - DrawCMS spec -> build receipt (skipped if the
                             DrawCMS CLI is not installed)
  2. ``build.py schedule`` - paragraph tiling + audio-duration allocation
  3. a beats probe         - every beat builds and fits the frame (skipped
                             if manim is not importable)

Usage:
    python templates/smoke_test.py [--keep] [--dir DIR]

Exits 0 only if every gate that could run passed.
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

TEMPLATE = Path(__file__).resolve().parent
SEGMENT_IDS = ("intro", "ch1", "end")
# (seconds of silence per fixture mp3 - any duration works; timing scales)
FIXTURE_SECONDS = {"intro": 10, "ch1": 14, "end": 6}

PROBE = r"""
import sys, traceback
from pathlib import Path
sys.path.insert(0, "video")
from beats import SegmentScene
from segments import SEGMENTS, ORDER

has_arch = bool(list(Path(".drawcms").glob("*.built.json")))
bad, counts = [], {}
for sid in ORDER:
    seg = SEGMENTS[sid]

    class Dummy(SegmentScene):
        def __init__(self):
            pass

    d = Dummy.__new__(Dummy)
    d.seg_id = sid
    d._arch_cache, d._arch_maps = {}, {}
    d._arch_nodes, d._arch_edges, d._arch_labels = {}, {}, {}
    d._arch_wrap, d._arch_wrap_key = None, None
    d.mobjects = []
    n = 0
    for i, beat in enumerate(seg["beats"]):
        if beat["type"] == "architecture" and not has_arch:
            continue
        try:
            mob = SegmentScene._build_beat(d, beat, seg)
        except Exception as e:
            bad.append((sid, i, beat["type"], f"BUILD ERROR: {e}"))
            traceback.print_exc()
            continue
        n += 1
        try:
            if beat["type"] != "architecture":
                if mob.width > 14.4 or mob.height > 7.6:
                    bad.append((sid, i, beat["type"],
                                f"TOO BIG {mob.width:.2f}x{mob.height:.2f}"))
                c = mob.get_center()
                if abs(c[0]) > 7.3 or abs(c[1]) > 4.1:
                    bad.append((sid, i, beat["type"], f"OFF CENTER {c}"))
                if mob.get_top()[1] > 3.3 and beat["type"] != "title":
                    bad.append((sid, i, beat["type"],
                                f"HITS HEADER top={mob.get_top()[1]:.2f}"))
            else:
                if mob.width > 14.0 or mob.height > 6.8:
                    bad.append((sid, i, beat["type"],
                                f"ARCH TOO BIG {mob.width:.2f}x{mob.height:.2f}"))
        except Exception as e:
            bad.append((sid, i, beat["type"], f"BOUNDS ERROR: {e}"))
    counts[sid] = n

print("beats built per segment:", counts, "total:", sum(counts.values()))
if bad:
    print("PROBLEMS:", len(bad))
    for b in bad:
        print("  ", b)
    sys.exit(1)
print("probe OK")
"""


def run(cmd: list[str], *, cwd: Path, ok_codes: tuple[int, ...] = (0,)) -> int:
    print(f"  $ {' '.join(str(c) for c in cmd)}")
    proc = subprocess.run([str(c) for c in cmd], cwd=cwd, text=True,
                          capture_output=True)
    if proc.returncode not in ok_codes:
        sys.stdout.write(proc.stdout or "")
        sys.stderr.write(proc.stderr or "")
        sys.exit(f"command failed (exit {proc.returncode}): {cmd[0]}")
    if proc.stdout:
        sys.stdout.write(proc.stdout)
    return proc.returncode


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--keep", action="store_true",
                    help="keep the temp project for inspection")
    ap.add_argument("--dir", type=Path, default=None,
                    help="scaffold into this directory instead of a temp one")
    args = ap.parse_args()

    root = args.dir or Path(tempfile.mkdtemp(prefix="yvc-smoke-"))
    root.mkdir(parents=True, exist_ok=True)
    print(f"scaffolding template into {root}")

    # 1. copy the pipeline code + fixtures + diagram spec
    shutil.copytree(TEMPLATE / "video", root / "video",
                    ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copytree(TEMPLATE / "fixtures" / "narration",
                    root / "narration")
    shutil.copytree(TEMPLATE / ".drawcms", root / ".drawcms")

    # 2. silent fixture mp3s (any duration works - timing scales to fit)
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg not found on PATH - required for the whole pipeline")
    for sid in SEGMENT_IDS:
        run([
            "ffmpeg", "-y", "-f", "lavfi",
            "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
            "-t", str(FIXTURE_SECONDS[sid]),
            "-c:a", "libmp3lame", "-b:a", "128k",
            root / "narration" / f"{sid}.mp3",
        ], cwd=root)

    py = sys.executable
    build = root / "video" / "build.py"

    # 3. DrawCMS receipts (optional - only if the CLI is installed)
    drawcms_cli = Path(
        __import__("os").environ.get(
            "DRAWCMS_CLI",
            str(Path.home() / ".agents/skills/drawcms/bin/drawcms.mjs")))
    if drawcms_cli.exists() and shutil.which("node"):
        print("[1/3] building DrawCMS receipts ...")
        run([py, build, "diagram"], cwd=root)
    else:
        print(f"[1/3] SKIPPED - DrawCMS CLI not found ({drawcms_cli}); "
              "architecture beats will not be probed")

    # 4. schedule: paragraphs must tile, durations must sum to the audio
    print("[2/3] validating the schedule ...")
    run([py, build, "schedule"], cwd=root)
    if not (root / "schedule.json").exists():
        sys.exit("schedule.json was not written")

    # 5. beats probe: every beat builds and fits (needs manim)
    print("[3/3] building every beat ...")
    if subprocess.run([py, "-c", "import manim"], cwd=root,
                      capture_output=True).returncode == 0:
        run([py, "-c", PROBE], cwd=root)
    else:
        print("SKIPPED - manim is not importable with this Python "
              "(create the project venv: uv pip install manim)")

    print("SMOKE TEST PASSED")
    if not args.keep and args.dir is None:
        shutil.rmtree(root)
    else:
        print(f"project kept at {root}")


if __name__ == "__main__":
    main()
