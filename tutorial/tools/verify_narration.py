#!/usr/bin/env python3
"""Verify every narration markdown matches its mp3, word for word.

Transcribes each ``<name>.mp3`` next to ``<name>.md`` with faster-whisper,
normalises both sides (lowercase, punctuation stripped, whitespace
collapsed) and reports a word-sequence similarity ratio. A pair below the
threshold means the script and the recording have drifted apart -- fix the
markdown (or re-record) before building any visuals.

Usage:
    python verify_narration.py [narration_dir] [--model base]
                               [--device cpu] [--threshold 0.93]
                               [--json out.json]

Exit code 0 only when every pair meets the threshold.

Tips for clean matches:
  * Write numbers the way they are spoken: "4,059" in the script is
    transcribed as "four thousand and fifty nine" -- spell it out, or the
    ratio drops even though nothing is actually wrong.
  * Keep the markdown to the narration only: no stage directions, no
    markdown emphasis (*stars*), no speaker labels.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from difflib import SequenceMatcher
from pathlib import Path

PUNCT_RE = re.compile(r"[^\w\s']")


def normalise(text: str) -> list[str]:
    text = text.lower().replace("'", "")
    text = PUNCT_RE.sub(" ", text)
    return text.split()


def read_script(md: Path) -> str:
    """Narration text of a markdown: drop heading lines, join the rest."""
    # HTML comments (demo-clip cues, notes) are not spoken.
    text = re.sub(r"<!--.*?-->", " ", md.read_text(encoding="utf-8"), flags=re.DOTALL)
    lines = [ln for ln in text.splitlines() if not ln.lstrip().startswith("#")]
    return " ".join(lines)


def decode_audio(path: Path):
    """16 kHz mono float32 samples via ffmpeg.

    faster-whisper's own decoder needs a recent PyAV, while Manim pins an
    older one in the same venv; decoding with ffmpeg avoids the clash.
    """
    import subprocess
    import numpy as np
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-f", "s16le", "-ac", "1",
                          "-ar", "16000", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.int16).astype(np.float32) / 32768.0


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("dir", nargs="?", default="narration",
                    help="folder holding .md/.mp3 pairs (default: narration)")
    ap.add_argument("--model", default="base",
                    help="faster-whisper model size (default: base)")
    ap.add_argument("--device", default="cpu",
                    help="whisper device: cpu, cuda, auto (default: cpu)")
    ap.add_argument("--threshold", type=float, default=0.93,
                    help="minimum word-sequence ratio (default: 0.93)")
    ap.add_argument("--json", type=Path, default=None,
                    help="also write results to this JSON file")
    args = ap.parse_args()

    root = Path(args.dir)
    if not root.is_dir():
        sys.exit(f"not a directory: {root}")
    pairs = sorted(p for p in root.glob("*.md"))
    if not pairs:
        sys.exit(f"no .md files in {root}")
    missing = [p.stem for p in pairs if not p.with_suffix(".mp3").exists()]
    if missing:
        sys.exit(f"no mp3 for: {', '.join(missing)}")

    try:
        from faster_whisper import WhisperModel
    except ImportError:
        sys.exit("faster-whisper is not installed: "
                 "uv pip install --python .venv/bin/python faster-whisper")

    print(f"loading whisper model '{args.model}' on {args.device} ...")
    compute = "int8" if args.device == "cpu" else "default"
    try:
        model = WhisperModel(args.model, device=args.device,
                             compute_type=compute)
    except Exception as download_error:
        # Model download failed (offline / CDN hiccup): fall back to whatever
        # is already cached locally rather than failing the whole check.
        try:
            model = WhisperModel(args.model, device=args.device,
                                 compute_type=compute, local_files_only=True)
            print("  (download failed - using cached model files)")
        except Exception:
            raise download_error

    results = []
    failed = 0
    print(f"{'pair':<24} {'ratio':>6}  verdict")
    print("-" * 46)
    for md in pairs:
        script = normalise(read_script(md))
        segments, _info = model.transcribe(decode_audio(md.with_suffix(".mp3")),
                                           beam_size=5)
        asr = normalise(" ".join(s.text for s in segments))
        ratio = (SequenceMatcher(None, script, asr).ratio()
                 if script and asr else 0.0)
        ok = ratio >= args.threshold
        failed += 0 if ok else 1
        results.append({"pair": md.stem, "ratio": round(ratio, 4),
                        "ok": ok, "script_words": len(script),
                        "asr_words": len(asr)})
        print(f"{md.stem:<24} {ratio:>6.3f}  {'MATCH' if ok else 'MISMATCH'}")
        if not ok:
            print(f"  script: {' '.join(script[:18])} ...")
            print(f"  asr   : {' '.join(asr[:18])} ...")

    if args.json:
        args.json.write_text(json.dumps(results, indent=2), encoding="utf-8")
        print(f"wrote {args.json}")
    if failed:
        sys.exit(f"{failed} pair(s) below {args.threshold} -- fix the "
                 "narration/markdown before building visuals")
    print("all pairs match")


if __name__ == "__main__":
    main()
