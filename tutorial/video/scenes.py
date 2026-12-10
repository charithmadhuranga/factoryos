"""One Manim scene class per narration segment.

Run from the project root:

    .venv/bin/manim render --fps 30 --resolution 1920,1080 video/scenes.py Ch01

or, preferably, through the orchestrator: ``python video/build.py render``.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from beats import SegmentScene  # noqa: E402


class Intro(SegmentScene):
    segment_id = "intro"


class Ch01(SegmentScene):
    segment_id = "ch1"


class Ch02(SegmentScene):
    segment_id = "ch2"


class Ch03(SegmentScene):
    segment_id = "ch3"


class Ch04(SegmentScene):
    segment_id = "ch4"


class Ch05(SegmentScene):
    segment_id = "ch5"


class Ch06(SegmentScene):
    segment_id = "ch6"


class Ch07(SegmentScene):
    segment_id = "ch7"


class Ch08(SegmentScene):
    segment_id = "ch8"


class Ch09(SegmentScene):
    segment_id = "ch9"


class Ch10(SegmentScene):
    segment_id = "ch10"


class Ch11(SegmentScene):
    segment_id = "ch11"


class Ch12(SegmentScene):
    segment_id = "ch12"


class End(SegmentScene):
    segment_id = "end"
