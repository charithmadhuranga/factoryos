"""Build orchestrator for narration-synchronised tutorial videos.

Run from the project root (the folder holding ``video/``, the narration
markdowns and the mp3s — all paths resolve relative to this file):

    .venv/bin/python video/build.py diagram     # rebuild DrawCMS receipts
    .venv/bin/python video/build.py schedule    # validate sync schedules
    .venv/bin/python video/build.py render      # render all scenes (long!)
    .venv/bin/python video/build.py render ch1  # render one scene
    .venv/bin/python video/build.py mux         # attach narration audio
    .venv/bin/python video/build.py concat      # join into one video
    .venv/bin/python video/build.py all         # everything above

Rendered scenes land in ``manim_build/``, muxed chapters in ``final/``, and
the combined upload file in ``final/full.mp4``. Every step is idempotent:
finished outputs are skipped unless ``--force`` is given, so a failed run
can simply be restarted.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent  # project root
sys.path.insert(0, str(HERE))

from segments import ORDER, SEGMENTS  # noqa: E402
from timing import build_all, build_schedule, write_schedule  # noqa: E402
import theme as T  # noqa: E402

MANIM = ROOT / ".venv" / "bin" / "manim"
MEDIA = ROOT / "manim_build"
OUT = ROOT / "final"
SCHEDULE_PATH = ROOT / "schedule.json"
DRAWCMS_DIR = ROOT / ".drawcms"
SCENES = HERE / "scenes.py"
# The DrawCMS CLI that turns specs into build receipts; override with the
# DRAWCMS_CLI environment variable if it lives elsewhere.
DRAWCMS_SKILL = Path(
    os.environ.get("DRAWCMS_CLI",
                   str(Path.home() / ".agents/skills/drawcms/bin/drawcms.mjs"))
)

# 1920x1080 @ 30 fps, the format chosen for the YouTube upload.
RENDER_FLAGS = [
    # Manim keys its cache on a scene's starting state; beats that move through
    # time-driven updaters (pulses, live charts) would be served stale.
    "--disable_caching",
    "--fps", "30",
    "--resolution", "1920,1080",
    "--media_dir", str(MEDIA),
    "-v", "WARNING",
]


def scene_name(seg_id: str) -> str:
    if seg_id == "intro":
        return "Intro"
    if seg_id == "end":
        return "End"
    return f"Ch{int(seg_id[2:]):02d}"


def scene_video(seg_id: str) -> Path:
    return MEDIA / "videos" / "scenes" / "1080p30" / f"{scene_name(seg_id)}.mp4"


def muxed_video(seg_id: str) -> Path:
    idx = ORDER.index(seg_id) + 1
    return OUT / f"{idx:02d}-{seg_id}.mp4"


def resolve(ids: list[str]) -> list[str]:
    if not ids:
        return list(ORDER)
    unknown = [i for i in ids if i not in SEGMENTS]
    if unknown:
        sys.exit(f"unknown segment(s): {', '.join(unknown)}\n"
                 f"available: {', '.join(ORDER)}")
    return ids


def run(cmd: list[str], *, cwd: Path | None = None,
        capture: bool = False) -> subprocess.CompletedProcess:
    print(f"  $ {' '.join(str(c) for c in cmd)}")
    proc = subprocess.run(
        [str(c) for c in cmd], cwd=cwd, text=True,
        capture_output=capture,
    )
    if proc.returncode != 0:
        if capture:
            sys.stderr.write(proc.stdout or "")
            sys.stderr.write(proc.stderr or "")
        sys.exit(f"command failed (exit {proc.returncode})")
    return proc


# --------------------------------------------------------------------------
# steps
# --------------------------------------------------------------------------
def diagram_specs() -> list[Path]:
    """Every authored DrawCMS spec in ``.drawcms/`` (receipts excluded)."""
    return sorted(
        p for p in DRAWCMS_DIR.glob("*.json")
        if not p.name.endswith((".built.json", ".stash.json"))
        and p.name != "config.json"
    )


def cmd_diagram(_: argparse.Namespace) -> None:
    """Regenerate every DrawCMS build receipt Manim renders diagrams from."""
    if not DRAWCMS_SKILL.exists():
        sys.exit(f"DrawCMS CLI not found at {DRAWCMS_SKILL}")
    specs = diagram_specs()
    if not specs:
        sys.exit(f"no DrawCMS specs found in {DRAWCMS_DIR}")
    print(f"Rebuilding {len(specs)} DrawCMS diagram receipt(s) ...")
    for spec in specs:
        doc = json.loads(spec.read_text(encoding="utf-8"))
        dtype = doc.get("diagramType") or (doc.get("meta") or {}).get(
            "diagramType")
        if not dtype:
            sys.exit(f"{spec.name}: no diagramType found")
        proc = run(["node", DRAWCMS_SKILL, "build", dtype, spec, "--json"],
                   capture=True)
        try:
            receipt = json.loads(proc.stdout)
        except json.JSONDecodeError:
            sys.exit(f"DrawCMS returned non-JSON output:\n{proc.stdout[:2000]}")
        if not receipt.get("ok"):
            sys.exit(f"DrawCMS build failed for {spec.name}: "
                     f"{receipt.get('error')}")
        built = spec.with_name(f"{spec.stem}.built.json")
        built.write_text(json.dumps(receipt, indent=2), encoding="utf-8")
        summary = receipt.get("summary", {})
        print(f"  {spec.stem:<28} ok - {summary.get('nodes')} nodes, "
              f"{summary.get('edges')} edges, "
              f"{summary.get('storySteps')} story steps, "
              f"{len(receipt.get('warnings', []))} warnings")
        print(f"    wrote {built.relative_to(ROOT)}")


def build_schedules() -> dict:
    """Validate that every beat tiles its script; returns the schedule data."""
    segments = [SEGMENTS[i] for i in ORDER]
    return build_all(segments, ROOT)


def cmd_schedule(_: argparse.Namespace) -> None:
    data = build_schedules()
    write_schedule(data, SCHEDULE_PATH)
    print(f"{'seg':<7} {'audio':>8} {'beats':>6}  {'sync check':>10}")
    print("-" * 36)
    for seg in data["segments"]:
        print(f"{seg['id']:<7} {seg['audio_duration']:>7.2f}s "
              f"{len(seg['beats']):>6}  {'OK':>10}")
    total = data["total_audio"]
    print("-" * 36)
    print(f"{'TOTAL':<7} {total:>7.2f}s = {int(total // 60)}:{int(total % 60):02d}"
          f"   ({len(data['segments'])} segments)")
    print(f"wrote {SCHEDULE_PATH.relative_to(ROOT)}")


def cmd_render(args: argparse.Namespace) -> None:
    build_schedules()  # fail fast on a bad paragraph range
    ids = resolve(args.ids)
    todo = []
    for seg_id in ids:
        out = scene_video(seg_id)
        if out.exists() and not args.force:
            print(f"skip {seg_id} (already rendered: {out.relative_to(ROOT)})")
        else:
            todo.append(seg_id)
    if not todo:
        print("nothing to render")
        return
    if not MANIM.exists():
        sys.exit(f"manim not found at {MANIM} - create the venv first")
    for n, seg_id in enumerate(todo, 1):
        print(f"[{n}/{len(todo)}] rendering {seg_id} "
              f"({scene_name(seg_id)}) ...")
        run([MANIM, "render", *RENDER_FLAGS, SCENES, scene_name(seg_id)],
            cwd=ROOT)
        print(f"  -> {scene_video(seg_id).relative_to(ROOT)}")


def cmd_mux(args: argparse.Namespace) -> None:
    ids = resolve(args.ids)
    OUT.mkdir(parents=True, exist_ok=True)
    todo = []
    for seg_id in ids:
        out = muxed_video(seg_id)
        if out.exists() and not args.force:
            print(f"skip {seg_id} (already muxed: {out.name})")
        else:
            todo.append(seg_id)
    for seg_id in todo:
        video = scene_video(seg_id)
        if not video.exists():
            sys.exit(f"missing {video} - run `build.py render {seg_id}` first")
        audio = ROOT / SEGMENTS[seg_id]["audio"]
        out = muxed_video(seg_id)
        clips = [b for b in build_schedule(SEGMENTS[seg_id], ROOT)["beats"]
                 if b["type"] == "clip"]
        if clips:
            video = composite_clips(seg_id, video, clips)
        print(f"muxing {seg_id} <- {audio.name}")
        run([
            "ffmpeg", "-y", "-i", video, "-i", audio,
            "-map", "0:v:0", "-map", "1:a:0",
            "-c:v", "copy",
            "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
            "-movflags", "+faststart",
            "-shortest",  # the video carries a 0.6s fade tail past the audio
            out,
        ])
        print(f"  -> {out.relative_to(ROOT)}")


def fit_clip(src_len: float, beat_len: float) -> tuple[float, float]:
    """Speed factor and resulting length for a clip shown during a beat.

    The clip is re-timed toward the beat length within CLIP_SPEED_RANGE; the
    remainder is handled by trimming (too long) or holding the last frame
    (too short), so the narration is never cut and the footage never jumps.
    """
    lo, hi = T.CLIP_SPEED_RANGE
    speed = min(hi, max(lo, src_len / max(beat_len, 0.1)))
    return speed, src_len / speed


def composite_clips(seg_id: str, scene: Path, clips: list[dict]) -> Path:
    """Overlay recorded demo footage into the clip beats' frames."""
    x, y, w, h = T.CLIP_BOX_PX
    ow, oh = int(w * 1.25) // 2 * 2 + 2, int(h * 1.25) // 2 * 2 + 2   # even oversample for the push-in
    out = scene.with_name(f"{scene.stem}.clips.mp4")
    inputs, chains, last = ["-i", scene], [], "[0:v]"
    for k, b in enumerate(clips, 1):
        c = b["clip"]
        src = ROOT / c["src"]
        if not src.exists():
            sys.exit(f"{seg_id} beat {b['i']}: clip {src} not found")
        a, z = float(c.get("from", 0)), float(c["to"])
        lead = min(T.CLIP_LEAD, b["duration"] * 0.15)   # let the frame draw first
        start, dur = b["start"] + lead, b["duration"] - lead
        speed, length = fit_clip(z - a, dur)
        hold = max(0.0, dur - length)
        fade = min(T.CLIP_FADE, dur / 4)
        inputs += ["-ss", f"{a:.3f}", "-t", f"{z - a:.3f}", "-i", src]
        chains.append(
            f"[{k}:v]setpts=(PTS-STARTPTS)/{speed:.4f},fps=30,"
            f"scale={ow}:{oh}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={ow}:{oh}:(ow-iw)/2:(oh-ih)/2:color={T.BG},"
            f"tpad=stop_mode=clone:stop_duration={hold + 0.05:.3f},"
            f"trim=duration={dur:.3f},"
            # slow push-in over the whole beat: a held last frame still moves
            f"zoompan=z='1+{T.CLIP_PUSH_IN}*on/{max(1, round(dur * 30))}'"
            f":x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={w}x{h}:fps=30,"
            f"format=yuva420p,"
            f"fade=t=in:st=0:d={fade:.2f}:alpha=1,"
            f"fade=t=out:st={max(0, dur - fade):.3f}:d={fade:.2f}:alpha=1,"
            f"setpts=PTS+{start:.3f}/TB[c{k}];"
            f"{last}[c{k}]overlay={x}:{y}:eof_action=pass:"
            f"enable='between(t,{start:.3f},{start + dur:.3f})'[v{k}]")
        last = f"[v{k}]"
        print(f"  clip {b['clip']['src']} {a:.1f}-{z:.1f}s x{speed:.2f} "
              f"-> {start:.1f}s for {dur:.1f}s" + (f" (holds {hold:.1f}s)" if hold > 0.05 else ""))
    run(["ffmpeg", "-y", "-v", "error", *inputs, "-filter_complex", ";".join(chains),
         "-map", last, "-c:v", "libx264", "-preset", "slow", "-crf", "17",
         "-pix_fmt", "yuv420p", "-r", "30", out])
    return out


def cmd_concat(_: argparse.Namespace) -> None:
    missing = [i for i in ORDER if not muxed_video(i).exists()]
    if missing:
        sys.exit(f"missing chapters: {', '.join(missing)} - run `build.py mux`")
    OUT.mkdir(parents=True, exist_ok=True)
    list_path = OUT / "concat.txt"
    list_path.write_text(
        "\n".join(f"file '{muxed_video(i).name}'" for i in ORDER) + "\n",
        encoding="utf-8",
    )
    target = OUT / "full.mp4"
    print(f"concatenating {len(ORDER)} chapters ...")
    run([
        "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", list_path,
        "-c", "copy", target,
    ], cwd=OUT)
    print(f"  -> {target.relative_to(ROOT)}")


def cmd_all(args: argparse.Namespace) -> None:
    cmd_diagram(args)
    cmd_schedule(args)
    cmd_render(args)
    cmd_mux(args)
    cmd_concat(args)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command", required=True)

    for name, fn, extra in [
        ("diagram", cmd_diagram, "rebuild the DrawCMS build receipt"),
        ("schedule", cmd_schedule, "validate narration sync schedules"),
        ("render", cmd_render, "render scene videos with Manim"),
        ("mux", cmd_mux, "attach narration audio to each scene"),
        ("concat", cmd_concat, "join all chapters into one video"),
        ("all", cmd_all, "diagram + schedule + render + mux + concat"),
    ]:
        p = sub.add_parser(name, help=extra)
        if name in ("render", "mux", "all"):
            p.add_argument("ids", nargs="*",
                           help="segment ids (default: all in order)")
            p.add_argument("--force", action="store_true",
                           help="rebuild even if the output exists")
        p.set_defaults(func=fn)

    args = parser.parse_args()
    args.ids = getattr(args, "ids", [])
    args.force = getattr(args, "force", False)
    args.func(args)


if __name__ == "__main__":
    main()
