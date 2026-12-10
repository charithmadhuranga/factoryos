"""Manim scene framework for narration-synchronised tutorial videos.

A ``SegmentScene`` plays one narration segment (intro, ch1..chN, end). The
narration script is split into paragraphs and each beat in the content spec
claims a paragraph range, so the visual schedule is derived from the real
audio duration -- see ``timing.py`` for how the seconds are allocated.

Beat vocabulary (see ``segments.py`` for the content):

    title         chapter card
    statement     one large idea
    bullets       lines revealed one at a time, paced across the narration
    pipeline      boxes + arrows
    architecture  a DrawCMS diagram, highlighting a subset per beat
    stat          a big number with a caption
    quote         caveat / emphasis card
    grid          a matrix of cards
    code          monospace block
    clip          a recorded demo clip plays in a framed 16:9 window
                  (Manim draws the frame + label; build.py mux composites
                  the footage at the beat's scheduled time)
    outro         closing card

An architecture beat renders the diagram exactly as DrawCMS computed it:
node positions and elbow connector routes come from the build receipt
(``.drawcms/<name>.built.json``), so the DrawCMS spec remains the single
source of truth for topology and layout. Only the colours are re-skinned to
the theme.
"""

from __future__ import annotations

import json
import math
import sys
import textwrap
from pathlib import Path
from typing import Any

import numpy as np

# Allow plain ``import theme`` regardless of how the scene file was loaded.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import theme as T
from segments import SEGMENTS
from timing import build_schedule
import diagrams as D

from manim import (
    LEFT, RIGHT, UP, DOWN, ORIGIN, BOLD, AnimationGroup, Arrow, Create,
    DrawBorderThenFill, FadeIn, FadeOut, LaggedStart, Line, Rectangle,
    RoundedRectangle, Scene, Text, VGroup,
)

try:  # pragma: no cover - import path differs across manim versions
    from manim import ArrowTriangleFilledTip
except ImportError:  # pragma: no cover
    from manim.mobject.geometry.tips import ArrowTriangleFilledTip

ROOT = Path(__file__).resolve().parent.parent
# Name of the diagram an ``architecture`` beat uses when the beat does not
# name one. Empty = fall back to the first receipt in ``.drawcms/``.
DEFAULT_DIAGRAM = ""

# --- vertical bands of the 1920x1080 frame (Manim units: ~14.22 x 8) -------
HEADER_Y = 3.55
CONTENT_TOP = 2.85
CONTENT_BOTTOM = -3.15
HALF_W = 7.11

# --- clip window (pixels in the 1920x1080 frame); build.py mux composites
# the demo footage into exactly this box --------------------------------
D_TYPES = ("circuit", "chart", "flow")
CLIP_BOX_PX = T.CLIP_BOX_PX
_PX_PER_UNIT = 1920 / 14.2222

# --- region the DrawCMS diagram is fitted into ----------------------------
REGION_W = 13.4
REGION_H = 6.0
REGION_CY = -0.15


# --------------------------------------------------------------------------
# small helpers
# --------------------------------------------------------------------------
def _wrap(text: str, chars: int, *, break_words: bool = True) -> str:
    """Greedy word wrap; ``Text`` does not wrap on its own."""
    if not text:
        return ""
    return "\n".join(textwrap.wrap(text, width=chars,
                                   break_long_words=break_words))


def _char_width(size: int, *, bold: bool = False, mono: bool = False) -> float:
    """Conservative average glyph advance in Manim units (DejaVu, 1080p).

    Calibrated from ``Text(...).width`` probes (1em = size * 0.01283 units),
    then padded: sentence-case and capitalised strings run wider than the
    lowercase probe, so these values err on the side of wrapping early.
    """
    if mono:
        return 0.0077 * size
    return (0.0085 if bold else 0.0074) * size


def _width_of(s: str, size: int, bold: bool, mono: bool) -> float:
    return Text(s, font=T.FONT_MONO if mono else T.FONT, font_size=size,
                weight=BOLD if bold else "NORMAL", disable_ligatures=True).width


def _measured_wrap(s: str, size: int, *, bold: bool, mono: bool, max_width: float,
                   break_words: bool) -> str:
    """Greedy wrap on real rendered widths (any font), never at hyphens, and
    without a lone last word when the line above can spare one."""
    if _width_of(s, size, bold, mono) <= max_width:
        return s
    words, lines, cur = s.split(), [], []
    for w in words:
        if cur and _width_of(" ".join(cur + [w]), size, bold, mono) > max_width:
            lines.append(cur)
            cur = [w]
        else:
            cur.append(w)
    if cur:
        lines.append(cur)
    if (len(lines) > 1 and len(lines[-1]) == 1 and len(lines[-2]) > 2
            and _width_of(" ".join(lines[-2][-1:] + lines[-1]), size, bold, mono) <= max_width):
        lines[-1].insert(0, lines[-2].pop())
    out = [" ".join(l) for l in lines]
    if break_words:   # a single token wider than the line: hard-wrap it
        fixed = []
        for l in out:
            if _width_of(l, size, bold, mono) > max_width * 1.02 and " " not in l:
                per = max(4, int(len(l) * max_width / _width_of(l, size, bold, mono)))
                fixed += [l[i:i + per] for i in range(0, len(l), per)]
            else:
                fixed.append(l)
        out = fixed
    return "\n".join(out)


def _text(s: str, size: int = 32, color: str = T.TEXT, *,
          bold: bool = False, mono: bool = False,
          align: str = "center", max_width: float = 12.8,
          break_words: bool = True) -> Text:
    """Build a ``Text``; wraps long strings to ``max_width`` units.

    Manim left-aligns the lines of a multi-line ``Text``. For centered
    beats (the default) each wrapped line is re-centered on x=0 so big
    topics read as a centered block instead of a ragged one.
    ``break_words=False`` keeps over-long tokens intact (the caller is
    expected to scale the result down instead).
    """
    if s and "\n" not in s:
        s = _measured_wrap(s, size, bold=bold, mono=mono, max_width=max_width,
                           break_words=break_words)
    kwargs: dict[str, Any] = {}
    if bold:
        kwargs["weight"] = BOLD
    t = Text(
        s,
        font=T.FONT_MONO if mono else T.FONT,
        font_size=size,
        color=color,
        line_spacing=1.15,
        disable_ligatures=True,
        **kwargs,
    )
    if align == "center" and "\n" in s:
        _center_lines(t, s.count("\n") + 1)
    return t


def _center_lines(t: Text, n_lines: int) -> None:
    """Center each line of a multi-line ``Text`` on x=0.

    Glyphs are split into lines at the ``(n_lines - 1)`` largest y-gaps:
    ascender/descender spread within one line is far smaller than the
    baseline-to-baseline distance, so the biggest gaps are the line
    breaks. Each line's glyphs are then shifted together by the negative
    of that line's horizontal midpoint.
    """
    glyphs = list(t.submobjects)
    if n_lines < 2 or not glyphs:
        return
    glyphs.sort(key=lambda g: -g.get_center()[1])
    ys = [g.get_center()[1] for g in glyphs]
    gaps = sorted(
        ((ys[i] - ys[i + 1], i) for i in range(len(ys) - 1)),
        reverse=True,
    )
    splits = sorted(i for _, i in gaps[: n_lines - 1])
    lines, start = [], 0
    for cut in splits:
        lines.append(glyphs[start:cut + 1])
        start = cut + 1
    lines.append(glyphs[start:])
    for line in lines:
        if not line:
            continue
        left = min(g.get_left()[0] for g in line)
        right = max(g.get_right()[0] for g in line)
        dx = -(left + right) / 2
        if abs(dx) > 1e-6:
            for g in line:
                g.shift(dx * RIGHT)


def _card(width: float, height: float, fill: str = T.CARD,
          stroke: str = T.BORDER, radius: float = 0.14,
          stroke_width: float = 1.5) -> RoundedRectangle:
    return RoundedRectangle(
        corner_radius=radius, width=width, height=height,
        fill_color=fill, fill_opacity=1.0,
        stroke_color=stroke, stroke_width=stroke_width,
    )


def _heading(text: str) -> Text:
    return _text(text.upper(), 28, T.ACCENT, bold=True)


# --------------------------------------------------------------------------
# the scene
# --------------------------------------------------------------------------
class SegmentScene(Scene):
    """Plays one narration segment."""

    segment_id: str = ""

    # -- lifecycle --------------------------------------------------------
    def construct(self) -> None:
        seg = SEGMENTS[self.segment_id]
        self.camera.background_color = T.BG
        self._schedule = build_schedule(seg, ROOT)
        self._total = self._schedule["audio_duration"]
        self._arch_cache: dict[str, VGroup] = {}   # built diagrams by name
        self._arch_maps: dict[str, tuple[dict, dict, dict]] = {}
        self._arch_nodes: dict[str, VGroup] = {}
        self._arch_edges: dict[str, VGroup] = {}
        self._arch_labels: dict[str, VGroup | None] = {}
        self._arch_wrap: VGroup | None = None      # on-screen heading wrapper
        self._arch_wrap_key: tuple | None = None
        self._pending_reveal: list = []
        self._diag: dict = {}          # key -> Diagram (circuit/chart/flow)
        self._diag_of: dict = {}       # id(mob) -> Diagram

        self._draw_header(seg)

        prev = None
        for beat in self._schedule["beats"]:
            mob = self._build_beat(beat, seg)
            prev = self._play_beat(beat, mob, prev)

        top = self._top_mobjects()
        if top:
            for m in top:
                m.suspend_updating(recursive=True)
            self.play(*[FadeOut(m) for m in top], run_time=0.6)

    # -- persistent chrome ------------------------------------------------
    def _draw_header(self, seg: dict[str, Any]) -> None:
        num = seg.get("number")
        badge_text = f"CH {num:02d}" if num is not None else seg["id"].upper()
        badge = _text(badge_text, 24, T.BG, bold=True)
        badge_box = _card(badge.width + 0.44, 0.54, fill=T.ACCENT,
                          stroke=T.ACCENT, radius=0.12)
        badge_box.move_to([-(HALF_W - 0.6 - badge_box.width / 2), HEADER_Y, 0])
        badge.move_to(badge_box.get_center())

        title = _text(seg["title"], 26, T.TEXT_DIM)
        title.move_to([badge_box.get_right()[0] + 0.34 + title.width / 2,
                       HEADER_Y, 0])

        brand = _text(getattr(T, "BRAND", ""), 20, T.TEXT_MUTED, bold=True)
        brand.move_to([HALF_W - 0.6 - brand.width / 2, HEADER_Y, 0])

        rule = Line(
            [-(HALF_W - 0.6), HEADER_Y - 0.44, 0],
            [HALF_W - 0.6, HEADER_Y - 0.44, 0],
            stroke_color=T.BORDER, stroke_width=1.5,
        )
        self.add(VGroup(badge_box, badge, title, brand, rule))

    def _top_mobjects(self) -> list:
        """Scene entries, parents before children, non-overlapping.

        Animating a submobject can leave both a group and its child in the
        scene list; fading both would animate the same pixels twice.
        """
        entries = sorted(self.mobjects, key=lambda m: -len(m.get_family()))
        out, covered = [], set()
        for m in entries:
            fam = {id(x) for x in m.get_family()}
            if fam & covered:
                continue
            covered |= fam
            out.append(m)
        return out

    # -- beat dispatch ----------------------------------------------------
    def _build_beat(self, beat: dict[str, Any], seg: dict[str, Any]):
        self._pending_reveal = []
        if not hasattr(self, "_diag"):        # probes may skip construct()
            self._diag, self._diag_of = {}, {}
        if beat["type"] not in D_TYPES:
            self._diag.pop("_last", None)
        renderer = getattr(self, f"_r_{beat['type']}", None)
        if renderer is None:
            raise ValueError(f"unknown beat type {beat['type']!r}")
        return renderer(beat, seg)

    # -- playback ---------------------------------------------------------
    def _play_beat(self, beat, mob, prev):
        dur = beat["duration"]
        same = mob is prev
        btype = beat["type"]

        fade_t = 0.0 if prev is None or same else min(0.30, dur * 0.25)
        in_t = 0.0 if same else min(0.95, max(0.34, dur * 0.34))
        if btype in D_TYPES and not same:
            # technical diagrams draw themselves: give them time
            in_t = min(3.0, max(1.2, dur * 0.3))

        if btype == "bullets":
            # The reveal itself fills the beat: fade-out plus staggered reveal
            # consume exactly the narration time.
            budget = max(0.4, dur - fade_t)
            elapsed = 0.0
            if fade_t > 0:
                prev.suspend_updating(recursive=True)
                self.play(FadeOut(prev), run_time=fade_t)
                elapsed += fade_t
            elapsed += self._play_bullets(mob, budget)
        else:
            spent = fade_t + in_t
            if spent > dur * 0.8:
                scale = (dur * 0.8) / max(spent, 1e-6)
                fade_t, in_t = fade_t * scale, in_t * scale

            elapsed = 0.0
            if fade_t > 0:
                # live diagrams stop moving while they fade (an updater that
                # rebuilds text mid-FadeOut breaks Manim's interpolation)
                prev.suspend_updating(recursive=True)
                self.play(FadeOut(prev), run_time=fade_t)
                elapsed += fade_t

            if btype == "architecture":
                if same:
                    rt = min(0.8, max(0.35, dur * 0.2))
                    self.play(*self._arch_anim(beat), run_time=rt)
                    elapsed += rt
                else:
                    self._arch_apply(beat)
                    self.play(self._enter_anim(beat, mob), run_time=in_t)
                    self.add(mob)
                    elapsed += in_t
            elif same and btype in D_TYPES:
                d = self._diag_of[id(mob)]
                anims = d.restyle(beat)
                if anims:
                    rt = min(0.8, max(0.35, dur * 0.2))
                    self.play(*anims, run_time=rt)
                    elapsed += rt
            elif not same:
                self.play(self._enter_anim(beat, mob), run_time=in_t)
                self.add(mob)  # regroup parts so FadeOut(prev) covers all
                elapsed += in_t

        remaining = dur - elapsed
        if remaining > 0.02:
            self.wait(remaining)
        return mob

    def _enter_anim(self, beat, mob):
        """Entrance animation for a beat, chosen for its type.

        Each beat type gets motion that matches its structure -- cards pop,
        arrows draw themselves, lines sweep in -- instead of one blanket
        FadeIn for everything.
        """
        btype = beat["type"]

        if btype in D_TYPES:
            return self._diag_of[id(mob)].enter()

        if btype == "title":
            # eyebrow, headline, rule and sub arrive in sequence; the rule
            # draws itself left to right.
            parts = list(mob.submobjects)
            anims = []
            for i, p in enumerate(parts):
                if isinstance(p, Line):
                    anims.append(Create(p))
                else:
                    anims.append(FadeIn(p, shift=UP * 0.3))
            return LaggedStart(*anims, lag_ratio=0.22)

        if btype == "statement":
            parts = list(mob.submobjects)
            return LaggedStart(
                *[FadeIn(p, shift=UP * 0.35) for p in parts],
                lag_ratio=0.3,
            )

        if btype == "stat":
            # big number pops into place, caption drifts up behind it
            value, label = mob[0], mob[1]
            return LaggedStart(
                FadeIn(value, scale=0.72),
                FadeIn(label, shift=UP * 0.25),
                lag_ratio=0.25,
            )

        if btype == "pipeline":
            # heading first, then each box pops with its label while the
            # arrows connecting them draw in one by one.
            inner = mob.submobjects[-1]
            boxes, arrows, labels = inner[0], inner[1], inner[2]
            anims = []
            if len(mob.submobjects) > 1:
                anims.append(FadeIn(mob.submobjects[0], shift=UP * 0.3))
            for i in range(len(boxes)):
                anims.append(FadeIn(boxes[i], scale=0.7))
                anims.append(FadeIn(labels[i], shift=UP * 0.12))
                if i < len(arrows):
                    anims.append(Create(arrows[i]))
            return LaggedStart(*anims, lag_ratio=0.16)

        if btype == "grid":
            grid = mob.submobjects[-1]
            cards = list(grid.submobjects)
            anims = []
            if len(mob.submobjects) > 1:
                anims.append(FadeIn(mob.submobjects[0], shift=UP * 0.3))
            for c in cards:
                anims.append(FadeIn(c, scale=0.75, shift=UP * 0.18))
            return LaggedStart(*anims, lag_ratio=0.12)

        if btype == "quote":
            # card outline draws, then the bar and text fill in.
            # With a source the card is wrapped: VGroup(VGroup(card, inner), src)
            if beat.get("source"):
                wrap, src = mob[0], mob[1]
                card, inner = wrap[0], wrap[1]
            else:
                card, inner = mob[0], mob[1]
                src = None
            bar, body = inner[0], inner[1]
            anims = [Create(card), FadeIn(bar, shift=UP * 0.2),
                     FadeIn(body, shift=UP * 0.2)]
            if src is not None:
                anims.append(FadeIn(src, shift=UP * 0.15))
            return LaggedStart(*anims, lag_ratio=0.28)

        if btype == "code":
            # card fills in, then the lines reveal top to bottom
            inner = mob.submobjects[-1]
            card, code = inner[0], inner[1]
            anims = [DrawBorderThenFill(card), FadeIn(code, shift=UP * 0.2)]
            if len(mob.submobjects) > 1:
                anims.insert(0, FadeIn(mob.submobjects[0], shift=UP * 0.3))
            return AnimationGroup(*anims, lag_ratio=0.3)

        if btype == "architecture":
            diagram = mob.submobjects[-1] if beat.get("heading") else mob
            edge_mobs, node_mobs, label_mobs = diagram[0], diagram[1], diagram[2]
            anims = []
            if beat.get("heading"):
                anims.append(FadeIn(mob.submobjects[0], shift=UP * 0.3))
            # nodes pop in first, then the connectors draw themselves;
            # edge labels fade to whatever opacity the highlight set.
            for n in node_mobs:
                anims.append(FadeIn(n, scale=0.72))
            for e in edge_mobs:
                anims.append(Create(e))
            for lab in label_mobs:
                anims.append(FadeIn(lab))
            return LaggedStart(*anims, lag_ratio=0.1)

        if btype == "clip":
            frame, label = mob.submobjects
            return LaggedStart(Create(frame), FadeIn(label, shift=RIGHT * 0.2),
                               lag_ratio=0.3)

        if btype == "outro":
            anims = []
            for p in mob.submobjects:
                if isinstance(p, Line):
                    anims.append(Create(p))
                else:
                    anims.append(FadeIn(p, shift=UP * 0.3))
            return LaggedStart(*anims, lag_ratio=0.24)

        return FadeIn(mob, shift=UP * 0.25)

    def _play_bullets(self, mob, budget: float) -> float:
        """Reveal list items one at a time, spread across the narration.

        Rows are introduced individually (``FadeIn`` adds them to the scene),
        then the whole beat group is re-added so the next beat can fade it out
        as one unit.
        """
        items = self._pending_reveal or list(mob.submobjects)
        n = len(items)
        if n == 0:
            return 0.0
        per = budget / n

        if per < 0.25:  # too many items for the time: reveal as one block
            self.play(FadeIn(mob, shift=UP * 0.15), run_time=min(budget, 0.8))
            return min(budget, 0.8)

        used = 0.0
        for item in items:
            t = min(0.40, max(0.14, per * 0.45))
            self.play(FadeIn(item, shift=UP * 0.18), run_time=t)
            used += t
            gap = per - t
            if gap > 0.03:
                self.wait(gap)
                used += gap
        self.add(mob)  # regroup rows so FadeOut(prev) covers the whole beat
        return used

    # ======================================================================
    # beat renderers
    # ======================================================================
    def _r_title(self, beat, seg):
        parts = []
        if beat.get("eyebrow"):
            parts.append(_text(beat["eyebrow"].upper(), 24, T.ACCENT, bold=True))
        parts.append(_text(beat["text"], 76, T.TEXT, bold=True, max_width=12.4))
        parts.append(Line(LEFT * 1.6, RIGHT * 1.6,
                          stroke_color=T.ACCENT, stroke_width=5))
        if beat.get("sub"):
            parts.append(_text(beat["sub"], 30, T.TEXT_DIM))
        group = VGroup(*parts).arrange(DOWN, buff=0.36)
        group.move_to([0, 0.3, 0])
        return group

    def _diagram(self, beat, key, builder):
        """Build (or reuse, for consecutive beats on the same diagram)."""
        prev = self._diag.get("_last")
        if key is not None and prev is not None and prev[0] == key:
            return prev[1].mob
        d = builder(beat, ROOT)
        self._diag_of[id(d.mob)] = d
        self._diag["_last"] = (key, d)
        return d.mob

    def _r_circuit(self, beat, seg):
        key = ("circuit", beat["circuit"], beat.get("heading"), beat.get("caption"))
        return self._diagram(beat, key, D.build_circuit)

    def _r_flow(self, beat, seg):
        key = ("flow", beat.get("flow") or id(beat), beat.get("heading"))
        return self._diagram(beat, key if beat.get("flow") else None, D.build_flow)

    def _r_chart(self, beat, seg):
        return self._diagram(beat, None, D.build_chart)

    def _r_clip(self, beat, seg):
        """Frame + label for a demo clip; the footage itself is composited
        into CLIP_BOX_PX at mux time (Manim cannot play video)."""
        x, y, w, h = CLIP_BOX_PX
        cx = (x + w / 2 - 960) / _PX_PER_UNIT
        cy = (540 - (y + h / 2)) / _PX_PER_UNIT
        frame = RoundedRectangle(width=w / _PX_PER_UNIT + 0.08,
                                 height=h / _PX_PER_UNIT + 0.08, corner_radius=0.08,
                                 stroke_color=T.ACCENT, stroke_width=2.5)
        frame.set_fill(T.CARD, 1).move_to([cx, cy, 0])
        chip_t = _text(beat.get("eyebrow", "LIVE DEMO"), 20, T.BG, bold=True)
        chip = _card(chip_t.width + 0.36, 0.42, fill=T.ACCENT, stroke=T.ACCENT,
                     radius=0.1)
        chip_t.move_to(chip.get_center())
        parts = [VGroup(chip, chip_t)]
        if beat.get("label"):
            parts.append(_text(beat["label"], 24, T.TEXT_DIM))
        label = VGroup(*parts).arrange(RIGHT, buff=0.28)
        label.move_to([frame.get_left()[0] + label.width / 2,
                       frame.get_top()[1] + 0.34, 0])
        return VGroup(frame, label)

    def _r_statement(self, beat, seg):
        parts = [_text(beat["text"], 56, T.TEXT, bold=True)]
        if beat.get("sub"):
            parts.append(_text(beat["sub"], 32, T.TEXT_DIM))
        group = VGroup(*parts).arrange(DOWN, buff=0.42)
        group.move_to([0, 0.2, 0])
        return group

    def _r_bullets(self, beat, seg):
        heading = _heading(beat["heading"]) if beat.get("heading") else None
        lines = VGroup()
        for item in beat["items"]:
            dot = RoundedRectangle(
                corner_radius=0.04, width=0.16, height=0.16,
                fill_color=T.ACCENT, fill_opacity=1, stroke_width=0,
            )
            txt = _text(item, 32, T.TEXT_DIM, align="left", max_width=11.6)
            row = VGroup(dot, txt).arrange(RIGHT, buff=0.3)
            dot.set(width=0.16, height=0.16)
            lines.add(row)
        lines.arrange(DOWN, buff=0.34, aligned_edge=LEFT)

        parts = [p for p in (heading, lines) if p is not None]
        group = VGroup(*parts).arrange(DOWN, buff=0.5, aligned_edge=LEFT)
        group.move_to([0, 0.1, 0])

        reveal = ([heading] if heading is not None else []) + list(lines)
        self._pending_reveal = reveal
        return group

    def _r_pipeline(self, beat, seg):
        steps = beat["steps"]
        n = len(steps)
        gap = 0.9
        box_w = min(3.4, (13.0 - gap * (n - 1)) / n)
        box_h = 1.5
        total_w = n * box_w + (n - 1) * gap
        x0 = -total_w / 2 + box_w / 2

        boxes, labels = VGroup(), VGroup()
        for i, s in enumerate(steps):
            b = _card(box_w, box_h, fill=T.CARD, stroke=T.ACCENT_DIM)
            b.move_to([x0 + i * (box_w + gap), 0, 0])
            t = _text(s, 28, T.TEXT_DIM, max_width=box_w - 0.3)
            if t.width > box_w - 0.3:
                t.scale((box_w - 0.3) / t.width)
            t.move_to(b.get_center())
            boxes.add(b)
            labels.add(t)

        arrows = VGroup()
        for i in range(n - 1):
            arrows.add(Arrow(
                boxes[i].get_right(), boxes[i + 1].get_left(), buff=0.1,
                stroke_width=3, color=T.ACCENT,
                max_tip_length_to_length_ratio=0.25,
            ))

        parts: list = []
        if beat.get("heading"):
            parts.append(_heading(beat["heading"]))
        parts.append(VGroup(boxes, arrows, labels))
        group = VGroup(*parts)
        if len(parts) > 1:
            group = group.arrange(DOWN, buff=0.6)
        group.move_to([0, 0.1, 0])
        return group

    # -- DrawCMS-sourced architecture ------------------------------------
    def _arch_diagram(self, name: str | None = None) -> VGroup:
        """Build (once) and activate the named DrawCMS diagram.

        Every diagram is built from its ``.drawcms/<name>.built.json``
        receipt and cached; activating it swaps the node/edge/label maps
        the highlight logic works against, so a scene can switch between
        diagrams safely. With no name, the default diagram (or the first
        receipt on disk) is used.
        """
        if not name:
            name = DEFAULT_DIAGRAM
        if not name:
            receipts = sorted((ROOT / ".drawcms").glob("*.built.json"))
            if not receipts:
                raise RuntimeError(
                    "no DrawCMS receipts in .drawcms/ - author a spec and "
                    "run `python video/build.py diagram`"
                )
            name = receipts[0].stem
        path = ROOT / ".drawcms" / f"{name}.built.json"
        if name not in self._arch_cache:
            if not path.exists():
                raise RuntimeError(
                    f"{path} not found - run `python video/build.py "
                    "diagram` to regenerate it from the DrawCMS spec."
                )
            doc = json.loads(path.read_text(encoding="utf-8"))["document"]
            diagram, maps = self._arch_build(doc)
            self._arch_cache[name] = diagram
            self._arch_maps[name] = maps
        nodes_m, edges_m, labels_m = self._arch_maps[name]
        self._arch_nodes, self._arch_edges, self._arch_labels = (
            nodes_m, edges_m, labels_m
        )
        return self._arch_cache[name]

    def _arch_build(self, doc: dict) -> tuple[VGroup, tuple]:
        """Lay out one DrawCMS document into a diagram VGroup + id maps."""
        nodes, edges = doc["nodes"], doc["edges"]
        nodes_m: dict[str, VGroup] = {}
        edges_m: dict[str, VGroup] = {}
        labels_m: dict[str, VGroup | None] = {}

        # bounding box of the auto layout, in canvas coordinates
        minx = miny = float("inf")
        maxx = maxy = float("-inf")
        for n in nodes:
            p, st = n["position"], n.get("style", {})
            w, h = st.get("width", 256), st.get("height", 112)
            minx, miny = min(minx, p["x"]), min(miny, p["y"])
            maxx, maxy = max(maxx, p["x"] + w), max(maxy, p["y"] + h)
        s = min(REGION_W / (maxx - minx), REGION_H / (maxy - miny))
        cx, cy = (minx + maxx) / 2, (miny + maxy) / 2

        def tp(x: float, y: float) -> np.ndarray:
            """Canvas point -> Manim point (canvas y grows downward)."""
            return np.array([(x - cx) * s, -(y - cy) * s + REGION_CY, 0])

        edge_mobs, label_mobs = VGroup(), VGroup()
        for e in edges:
            route = (e.get("data") or {}).get("diagramRoute") or {}
            pts = [tp(pt["x"], pt["y"]) for pt in route.get("points", [])]
            if len(pts) < 2:
                a, b = e.get("source"), e.get("target")
                continue
            grp = self._edge_group(pts)
            key = f"{e['source']}>{e['target']}"
            edges_m[key] = grp
            edge_mobs.add(grp)

            lab_txt = route.get("labelText") or e.get("label")
            lab_pos = route.get("label")
            if lab_txt and lab_pos:
                labels_m[key] = self._edge_label(
                    lab_txt, tp(lab_pos["x"], lab_pos["y"])
                )
                label_mobs.add(labels_m[key])
            else:
                labels_m[key] = None

        node_mobs = VGroup()
        for n in nodes:
            p, st = n["position"], n.get("style", {})
            w, h = st.get("width", 256), st.get("height", 112)
            bw_u, bh_u = w * s, h * s
            box = RoundedRectangle(
                corner_radius=min(0.08, bh_u * 0.18),
                width=bw_u, height=bh_u,
                fill_color=T.PANEL, fill_opacity=1.0,
                stroke_color=T.BORDER, stroke_width=1.5,
            )
            box.move_to(tp(p["x"] + w / 2, p["y"] + h / 2))
            txt = self._node_label(n["data"]["label"], bh_u, bw_u)
            txt.move_to(box.get_center())
            grp = VGroup(box, txt)
            nodes_m[n["id"]] = grp
            node_mobs.add(grp)

        diagram = VGroup(edge_mobs, node_mobs, label_mobs)
        # Labels may spill past their boxes; shrink the whole block to fit
        # the frame rather than clip it at the margins.
        if diagram.width > 13.9 or diagram.height > 6.2:
            diagram.scale(min(13.9 / diagram.width, 6.2 / diagram.height))

        return diagram, (nodes_m, edges_m, labels_m)
    @staticmethod
    def _edge_group(pts: list[np.ndarray]) -> VGroup:
        """Elbow polyline as line segments plus a filled arrow head."""
        # DrawCMS routes end with a short stub; pull the last corner back so
        # the arrow head has room without changing the elbow's shape much.
        MIN_SEG = 0.34
        d = pts[-1] - pts[-2]
        length = float(np.linalg.norm(d))
        if length > 1e-9 and length < MIN_SEG and len(pts) > 2:
            pts = list(pts)
            pts[-2] = pts[-1] - (d / length) * MIN_SEG

        segs = VGroup()
        for i in range(len(pts) - 1):
            a, b = pts[i], pts[i + 1]
            d = b - a
            length = float(np.linalg.norm(d))
            if i < len(pts) - 2:
                if length > 1e-6:
                    segs.add(Line(a, b, stroke_width=2, color=T.BORDER))
                continue
            # final segment: body + arrow head at b
            tip_len = min(0.17, length * 0.45)
            body_end = b - (d / length) * tip_len if length > 1e-6 else a
            if float(np.linalg.norm(body_end - a)) > 0.02:
                segs.add(Line(a, body_end, stroke_width=2, color=T.BORDER))
            tip = ArrowTriangleFilledTip(length=max(tip_len, 0.08),
                                         width=max(tip_len, 0.08) * 0.85)
            tip.set_fill(color=T.BORDER, opacity=1)
            tip.set_stroke(color=T.BORDER, width=0)
            angle = math.atan2(d[1], d[0]) - math.atan2(
                float(tip.vector[1]), float(tip.vector[0])
            )
            tip.rotate(angle)
            tip.shift(b - tip.tip_point)
            segs.add(tip)
        return segs

    @staticmethod
    def _node_label(raw: str, bh_u: float, bw_u: float) -> VGroup:
        """Primary name + optional detail line, fitted to the actual box.

        DrawCMS labels read ``Name - detail`` ("VideoStream - reader
        thread"). The name starts at 16pt and shrinks toward 11pt to fit
        one line inside ``bw_u`` before it is allowed to wrap; the block
        then scales down only as needed to stay inside the box, so text
        never spills over neighbouring nodes.
        """
        primary, secondary = raw, ""
        for sep in (" — ", " - ", ": ", " · "):
            if sep in raw:
                primary, secondary = raw.split(sep, 1)
                break

        avail_w = max(0.9, bw_u - 0.14)
        p_size = 16
        if primary and len(primary) * 0.0085 * p_size > avail_w:
            fit = avail_w / (len(primary) * 0.0085)
            p_size = max(11, min(16, int(fit)))
        parts = [_text(primary, p_size, T.TEXT, bold=True, max_width=avail_w,
                       break_words=False)]
        if secondary:
            parts.append(_text(secondary, 11, T.TEXT_MUTED, max_width=avail_w,
                               break_words=False))
        grp = VGroup(*parts).arrange(DOWN, buff=0.05)
        if grp.width > avail_w:
            grp.scale(avail_w / grp.width)
        if grp.height > bh_u - 0.05:
            grp.scale((bh_u - 0.05) / grp.height)
        return grp

    @staticmethod
    def _edge_label(text: str, pos: np.ndarray) -> VGroup:
        txt = _text(text, 13, T.FOCUS, max_width=2.4)
        back = RoundedRectangle(
            corner_radius=0.06, width=txt.width + 0.26,
            height=txt.height + 0.14,
            fill_color=T.PANEL, fill_opacity=0.95, stroke_width=0,
        )
        grp = VGroup(back, txt)
        x = float(np.clip(pos[0], -(HALF_W - 0.6 - grp.width / 2),
                          HALF_W - 0.6 - grp.width / 2))
        y = float(np.clip(pos[1], CONTENT_BOTTOM + 0.25,
                          CONTENT_TOP - 0.25))
        grp.move_to([x, y, 0])
        grp.set_opacity(0)
        return grp

    def _arch_targets(self, beat) -> tuple[set[str], set[str]]:
        node_ids = set(beat.get("nodes") or self._arch_nodes.keys())
        edge_ids = set(beat.get("edges") or self._arch_edges.keys())
        missing = (node_ids - self._arch_nodes.keys()) | \
                  (edge_ids - self._arch_edges.keys())
        if missing:
            raise KeyError(
                f"architecture beat references unknown ids: {sorted(missing)}"
            )
        return node_ids, edge_ids

    def _arch_style(self, node_ids, edge_ids, animate: bool) -> list:
        anims = []
        for nid, grp in self._arch_nodes.items():
            on = nid in node_ids
            box, txt = grp[0], grp[1]
            if animate:
                anims.append(
                    box.animate.set_stroke(
                        color=T.ACCENT if on else T.BORDER, width=3 if on else 1.5
                    ).set_fill(
                        color=T.CARD if on else T.PANEL, opacity=1.0
                    )
                )
                anims.append(txt.animate.set_color(T.TEXT if on else T.TEXT_DIM))
            else:
                box.set_stroke(color=T.ACCENT if on else T.BORDER,
                               width=3 if on else 1.5)
                box.set_fill(color=T.CARD if on else T.PANEL, opacity=1.0)
                txt.set_color(T.TEXT if on else T.TEXT_DIM)
        for eid, grp in self._arch_edges.items():
            on = eid in edge_ids
            if animate:
                anims.append(
                    grp.animate.set_stroke(
                        color=T.ACCENT if on else T.BORDER, width=4 if on else 2
                    ).set_fill(
                        color=T.ACCENT if on else T.BORDER, opacity=1.0
                    )
                )
            else:
                grp.set_stroke(color=T.ACCENT if on else T.BORDER,
                               width=4 if on else 2)
                grp.set_fill(color=T.ACCENT if on else T.BORDER, opacity=1.0)
        # Edge labels are a focus detail: on a full-diagram beat all 14
        # backdrops would blanket the node labels, so they only appear when
        # a small subset of connectors is highlighted.
        labels_on = len(edge_ids) <= 4
        for eid, lab in self._arch_labels.items():
            if lab is None:
                continue
            on = labels_on and eid in edge_ids
            if animate:
                anims.append(lab.animate.set_opacity(1 if on else 0))
            else:
                lab.set_opacity(1 if on else 0)
        return anims

    def _arch_apply(self, beat) -> None:
        node_ids, edge_ids = self._arch_targets(beat)
        self._arch_style(node_ids, edge_ids, animate=False)

    def _arch_anim(self, beat) -> list:
        node_ids, edge_ids = self._arch_targets(beat)
        return self._arch_style(node_ids, edge_ids, animate=True)

    def _r_architecture(self, beat, seg):
        diagram = self._arch_diagram(beat.get("diagram"))
        heading = beat.get("heading")
        if not heading:
            group = diagram
        else:
            key = (id(diagram), heading)
            # A follow-up beat on the same on-screen diagram reuses the
            # wrapper, so ``_play_beat`` sees ``mob is prev`` and animates
            # the highlight instead of re-entering the whole diagram.
            on_screen = self._arch_wrap is not None and any(
                self._arch_wrap is m for m in self.mobjects
            )
            if not (on_screen and self._arch_wrap_key == key):
                self._arch_wrap = VGroup(_heading(heading), diagram)
                self._arch_wrap.arrange(DOWN, buff=0.42)
                self._arch_wrap_key = key
            group = self._arch_wrap
        # Keep heading + diagram inside the content band (below the header
        # rule, above the bottom margin), scaling down uniformly only when
        # the block would not fit.
        band_h = 2.8 - CONTENT_BOTTOM
        fit = min(1.0, band_h / group.height, 13.9 / group.width)
        if fit < 1.0:
            group.scale(fit)
        group.move_to([0, (2.8 + CONTENT_BOTTOM) / 2, 0])
        # Highlight is applied at play time (see _play_beat), never here, so
        # the change animates instead of popping.
        return group

    # -- misc -------------------------------------------------------------
    def _r_stat(self, beat, seg):
        value = _text(str(beat["value"]), 96, T.ACCENT, bold=True)
        label = _text(beat["label"], 32, T.TEXT_DIM)
        group = VGroup(value, label).arrange(DOWN, buff=0.3)
        group.move_to([0, 0.2, 0])
        return group

    def _r_quote(self, beat, seg):
        body = _text(beat["text"], 36, T.TEXT, max_width=11.3)
        bar = Rectangle(width=0.09, height=body.height + 0.5,
                        fill_color=T.ACCENT, fill_opacity=1, stroke_width=0)
        inner = VGroup(bar, body).arrange(RIGHT, buff=0.44)
        card = _card(inner.width + 1.0, inner.height + 0.85,
                     fill=T.PANEL, stroke=T.BORDER)
        inner.move_to(card.get_center())
        group = VGroup(card, inner)
        if beat.get("source"):
            src = _text(beat["source"], 22, T.TEXT_MUTED)
            group = VGroup(group, src).arrange(DOWN, buff=0.4)
        group.move_to([0, 0.1, 0])
        return group

    def _r_grid(self, beat, seg):
        cols = beat.get("cols", 3)
        items = beat["items"]
        rows = -(-len(items) // cols)
        rich = any(isinstance(i, dict) for i in items)
        cw = beat.get("card_w", 12.6 / cols - 0.4)
        ch = beat.get("card_h", 1.9 if rich else 1.35)
        gx, gy = 0.4, 0.4
        grid = VGroup()
        for i, item in enumerate(items):
            r, c = divmod(i, cols)
            if isinstance(item, dict):
                col = D.SIG.get(item.get("color", ""), T.ACCENT)
                b = _card(cw, ch, fill=T.CARD, stroke=col)
                bar = Rectangle(width=0.09, height=ch - 0.3, stroke_width=0).set_fill(col, 1)
                bar.move_to(b.get_left() + RIGHT * 0.22)
                ttl = _text(item["title"], 28, col, bold=True, max_width=cw - 0.7,
                            break_words=False)
                txt = _text(item.get("text", ""), 21, T.TEXT_DIM, max_width=cw - 0.7,
                            break_words=False)
                t = VGroup(ttl, txt).arrange(DOWN, buff=0.14)
                if t.width > cw - 0.7:
                    t.scale((cw - 0.7) / t.width)
                if t.height > ch - 0.3:
                    t.scale((ch - 0.3) / t.height)
                b = VGroup(b, bar)
            else:
                b = _card(cw, ch, fill=T.CARD, stroke=T.BORDER)
                t = _text(item, 26, T.TEXT_DIM, max_width=cw - 0.4)
                if t.width > cw - 0.4:
                    t.scale((cw - 0.4) / t.width)
            b.shift(RIGHT * ((c - (cols - 1) / 2) * (cw + gx))
                    + DOWN * ((r - (rows - 1) / 2) * (ch + gy)))
            t.move_to(b.get_center())
            grid.add(VGroup(b, t))
        parts: list = []
        if beat.get("heading"):
            parts.append(_heading(beat["heading"]))
        parts.append(grid)
        group = VGroup(*parts)
        if len(parts) > 1:
            group = group.arrange(DOWN, buff=0.55)
        group.move_to([0, 0.05, 0])
        return group

    def _r_code(self, beat, seg):
        src = "\n".join(beat["lines"])
        t = Text(src, font=T.FONT_MONO, font_size=beat.get("size", 26), color=T.TEXT_DIM,
                 line_spacing=1.3, disable_ligatures=True)
        if t.width > 12.0:
            t.scale_to_fit_width(12.0)
        pad = 0.45
        card = _card(t.width + pad * 2, t.height + pad * 1.4,
                     fill="#0a1119", stroke=T.BORDER)
        t.move_to(card.get_center())
        inner = VGroup(card, t)
        parts: list = []
        if beat.get("heading"):
            parts.append(_heading(beat["heading"]))
        parts.append(inner)
        group = VGroup(*parts)
        if len(parts) > 1:
            group = group.arrange(DOWN, buff=0.5)
        group.move_to([0, 0.05, 0])
        return group

    def _r_outro(self, beat, seg):
        parts = [_text(beat["text"], 58, T.TEXT, bold=True),
                 Line(LEFT * 1.3, RIGHT * 1.3,
                      stroke_color=T.ACCENT, stroke_width=4)]
        if beat.get("sub"):
            parts.append(_text(beat["sub"], 30, T.TEXT_MUTED))
        group = VGroup(*parts).arrange(DOWN, buff=0.36)
        group.move_to([0, 0.3, 0])
        return group
