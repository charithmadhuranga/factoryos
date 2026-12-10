#!/usr/bin/env python3
"""Check demo-clip cues in narration scripts before (or after) recording.

For every ``<!-- demo: section from-to -->`` cue it prints the clip length,
the speaking time of the paragraph(s) it covers, and how the mux step will fit
the clip: speed (within CLIP_SPEED_RANGE) and any hold on the last frame.
Speaking time comes from the real mp3 when it exists (character-weighted, as
the scheduler does), otherwise from an estimate of --wps words per second.

    python templates/check_cues.py narration/ --recordings demo/recordings [--wps 2.4]

Exit code 1 when a cue points at a missing recording or past its end.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "video"))
from timing import allocate, probe_duration, read_cues, read_paragraphs  # noqa: E402

try:
    import theme as T  # noqa: E402
    SPEED = T.CLIP_SPEED_RANGE
except Exception:  # pragma: no cover
    SPEED = (0.5, 1.5)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("dir", type=Path)
    p.add_argument("--recordings", type=Path, default=Path("demo/recordings"))
    p.add_argument("--wps", type=float, default=2.4, help="estimated words per second")
    a = p.parse_args()
    bad = 0
    lo, hi = SPEED
    print(f"{'script':<8} {'para':>4}  {'clip':<28} {'clip s':>6} {'talk s':>6}  fit")
    for md in sorted(a.dir.glob("*.md")):
        cues = read_cues(md)
        if not cues:
            continue
        paras = read_paragraphs(md)
        mp3 = md.with_suffix(".mp3")
        times = allocate(paras, probe_duration(mp3)) if mp3.exists() else None
        for c in cues:
            rng = range(c["para"], c["para"] + c["n"])
            talk = (sum(times[i]["duration"] for i in rng) if times else
                    sum(len(paras[i].split()) for i in rng) / a.wps)
            src = a.recordings / f"{c['section']}.mp4"
            meta = a.recordings / f"{c['section']}.json"
            clip = c["to"] - c["from"]
            note = ""
            if not src.exists():
                note, bad = "MISSING RECORDING", bad + 1
            elif meta.exists() and c["to"] > json.loads(meta.read_text())["duration"] + 0.05:
                note, bad = "PAST END OF RECORDING", bad + 1
            else:
                speed = min(hi, max(lo, clip / max(talk, 0.1)))
                shown = clip / speed
                if shown < talk - 0.05:
                    note = f"x{speed:.2f}, holds last frame {talk - shown:.1f}s"
                elif shown > talk + 0.05:
                    note = f"x{speed:.2f}, trims {shown - talk:.1f}s"
                else:
                    note = f"x{speed:.2f}"
            label = f"{c['section']} {c['from']:.1f}-{c['to']:.1f}"
            print(f"{md.stem:<8} {c['para']:>4}  {label:<28} {clip:6.1f} {talk:6.1f}  {note}"
                  + ("" if times else "  (estimate)"))
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
