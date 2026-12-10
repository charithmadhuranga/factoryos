"""Preview harness: render a list of beats with fixed durations (no audio).

    PREVIEW=/path/beats.json .venv/bin/manim render -ql video/preview.py Preview

beats.json: {"title": "...", "number": 1, "beats": [{...beat..., "duration": 6}, ...]}
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import beats as B  # noqa: E402
import theme as T  # noqa: E402
from manim import FadeOut  # noqa: E402


class Preview(B.SegmentScene):
    def construct(self):
        spec = json.loads(Path(os.environ["PREVIEW"]).read_text())
        seg = {"id": "preview", "title": spec.get("title", "Preview"), "number": spec.get("number", 0)}
        self.camera.background_color = T.BG
        t, beats = 0.0, []
        for i, b in enumerate(spec["beats"]):
            b = dict(b, start=t, i=i, narration="")
            beats.append(b)
            t += b["duration"]
        self._schedule = {"beats": beats, "audio_duration": t}
        self._total = t
        self._arch_cache, self._arch_maps = {}, {}
        self._arch_nodes, self._arch_edges, self._arch_labels = {}, {}, {}
        self._arch_wrap, self._arch_wrap_key, self._pending_reveal = None, None, []
        self._diag, self._diag_of = {}, {}
        self._draw_header(seg)
        prev = None
        for beat in beats:
            mob = self._build_beat(beat, seg)
            prev = self._play_beat(beat, mob, prev)
        top = self._top_mobjects()
        if top:
            for m in top:
                m.suspend_updating(recursive=True)
            self.play(*[FadeOut(m) for m in top], run_time=0.6)
