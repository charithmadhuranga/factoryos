"""Animated technical diagrams for tutorial beats: circuits, charts, flows.

Three beat types, all data-driven and rendered in the theme:

circuit   schematic built from a JSON spec (``circuits/<name>.json``):
          chips with labelled pins, MOSFETs, relays, LED strips, supplies,
          buttons, terminals, and nets routed between pins. Nets are coloured
          by signal class (i2c, pwm, power, gnd, gpio, data). Entrance: parts
          scale in, then traces draw themselves. During the hold, ``pulse``
          nets carry travelling signal dots and ``on`` loads glow. Consecutive
          beats on the same circuit restyle in place (focus, nets, pulses).

chart     ``kind``: curve | pwm | bars | timeline | fields | queue | steps.
          Axes and data draw progressively; pwm/queue keep moving during the
          hold (live duty sweep, items flowing through a bounded queue).

flow      workflow on a grid (``col``/``row``), boxes / decisions / pills,
          arrows drawn in order, and a token that travels the path during
          the hold. Consecutive beats on the same flow restyle in place.

Each builder returns ``Diagram(mob, enter, restyle, live)``:
  mob      the VGroup placed on screen
  enter    callable() -> Animation for the first appearance
  restyle  callable(beat) -> list[Animation] when the next beat reuses it
  live     callable(beat) -> None: (re)configures what moves during holds
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import numpy as np
from manim import (DOWN, LEFT, RIGHT, UP, Arrow, Circle, Create, DashedLine, Dot,
                   FadeIn, LaggedStart, Line, Polygon, Rectangle, RoundedRectangle,
                   Text, VGroup, VMobject, AnimationGroup, GrowFromEdge,
                   rate_functions)

import theme as T

# content band below the header rule (Manim units)
BAND_TOP, BAND_BOTTOM, HALF_W = 2.45, -3.2, 7.11
SIG = {"i2c": T.SIG_I2C, "pwm": T.SIG_PWM, "power": T.SIG_POWER, "gnd": T.SIG_GND,
       "gpio": T.SIG_GPIO, "data": T.SIG_DATA, "accent": T.ACCENT}
DIM = 0.28


@dataclass
class Diagram:
    mob: VGroup
    enter: Callable[[], Any]
    restyle: Callable[[dict], list]
    live: Callable[[dict], None]


def txt(s: str, size: float = 22, color: str = T.TEXT, bold: bool = False,
        mono: bool = False) -> Text:
    return Text(str(s), font=T.FONT_MONO if mono else T.FONT, font_size=size, color=color,
                weight="BOLD" if bold else "NORMAL")


def fit_text(s: str, max_w: float, size: float, **kw) -> Text:
    t = txt(s, size, **kw)
    if t.width > max_w:
        t.scale_to_fit_width(max_w)
    return t


def fit_band(group: VGroup, heading: VGroup | None, max_w: float = 13.4) -> None:
    """Scale/position a diagram (and its heading) inside the content band."""
    top = BAND_TOP
    if heading is not None:
        heading.move_to([0, BAND_TOP - heading.height / 2, 0])
        top = heading.get_bottom()[1] - 0.3
    max_h = top - BAND_BOTTOM
    s = min(1.0, max_w / max(group.width, 1e-6), max_h / max(group.height, 1e-6))
    group.scale(s)
    group.move_to([0, (top + BAND_BOTTOM) / 2, 0])


def _heading(text: str | None) -> VGroup | None:
    if not text:
        return None
    return VGroup(txt(text.upper(), 26, T.ACCENT, bold=True))


def _remember(mob):
    for m in mob.family_members_with_points():
        if not hasattr(m, "_op0"):
            m._op0 = (m.get_stroke_opacity(), m.get_fill_opacity())


def set_level(mob, k: float) -> None:
    """Scale every part's own stroke/fill opacity by k (never adds fill)."""
    _remember(mob)
    for m in mob.family_members_with_points():
        so, fo = m._op0
        m.set_stroke(opacity=so * k)
        m.set_fill(opacity=fo * k)


def level_anim(mob, k: float):
    from manim import UpdateFromAlphaFunc
    _remember(mob)
    start = {"k": None}

    def f(m, a):
        if start["k"] is None:
            fam = m.family_members_with_points()
            cur = [x.get_stroke_opacity() / x._op0[0] for x in fam if x._op0[0] > 0]
            start["k"] = cur[0] if cur else 1.0
        set_level(m, start["k"] + (k - start["k"]) * a)
    return UpdateFromAlphaFunc(mob, f)


def polyline_point(pts: np.ndarray, u: float) -> np.ndarray:
    """Point at fraction u (0..1) of a polyline's length."""
    seg = np.linalg.norm(np.diff(pts, axis=0), axis=1)
    total = seg.sum()
    if total <= 1e-9:
        return pts[0]
    d = (u % 1.0) * total
    for i, L in enumerate(seg):
        if d <= L or i == len(seg) - 1:
            k = 0 if L <= 1e-9 else d / L
            return pts[i] + (pts[i + 1] - pts[i]) * min(1.0, k)
        d -= L
    return pts[-1]


# =========================================================================
# circuit
# =========================================================================
class _Comp:
    """A schematic component with named ports (anchor points + exit dirs)."""

    def __init__(self, c: dict):
        self.c = c
        self.id = c["id"]
        self.kind = c.get("kind", "chip")
        self.ports: dict[str, tuple[np.ndarray, np.ndarray]] = {}
        self.glow = VGroup()
        self.body = VGroup()
        getattr(self, f"_k_{self.kind}")(c)
        if c.get("badge"):
            bt = txt(c["badge"].upper(), 13, T.BG, bold=True)
            pill = RoundedRectangle(width=bt.width + 0.24, height=bt.height + 0.14,
                                    corner_radius=0.08, stroke_width=0).set_fill(T.WARNING, 1)
            badge = VGroup(pill, bt.move_to(pill))
            badge.move_to(self.body.get_corner(UP + RIGHT) + np.array([-badge.width / 2, 0.02, 0]))
            self.body.add(badge)
        self.mob = VGroup(self.glow, self.body)
        # place the part's *own origin* (where its ports were defined) at x, y
        shift = np.array([c.get("x", 0), c.get("y", 0), 0.0])
        self.mob.shift(shift)
        # ports were built around the origin; move them with the mob
        self.ports = {k: (p + shift, d) for k, (p, d) in self.ports.items()}

    # -- helpers -----------------------------------------------------------
    def _port(self, name, p, d):
        self.ports[name] = (np.array([p[0], p[1], 0.0]), np.array([d[0], d[1], 0.0]))

    def _box(self, w, h, title, sub="", fill=T.INPUT, stroke=T.BORDER, accent=None):
        box = RoundedRectangle(width=w, height=h, corner_radius=0.12,
                               stroke_color=accent or stroke, stroke_width=2.2)
        box.set_fill(fill, 1)
        parts = [fit_text(title, w - 0.5, 24, bold=True)]
        if sub:
            parts.append(fit_text(sub, w - 0.5, 16, color=T.TEXT_MUTED))
        lab = VGroup(*parts).arrange(DOWN, buff=0.08).move_to(box)
        return box, lab

    def _pins(self, w, h, pins: dict, y_top=None, y_bot=None):
        """Pin stubs + labels on each side; ports named <side>.<i>.

        Left/right pins are spread between y_top and y_bot (defaults: the
        whole side) so a title band can stay clear of pin labels."""
        g = VGroup()
        y_top = h / 2 if y_top is None else y_top
        y_bot = -h / 2 if y_bot is None else y_bot
        for side, labels in (pins or {}).items():
            n = len(labels)
            for i, lab in enumerate(labels):
                if side in ("left", "right"):
                    y = y_top - (i + 1) * (y_top - y_bot) / (n + 1)
                    x = -w / 2 if side == "left" else w / 2
                    d = (-1, 0) if side == "left" else (1, 0)
                    stub = Line([x, y, 0], [x + d[0] * 0.22, y, 0], stroke_color=T.TEXT_MUTED,
                                stroke_width=2.5)
                    t = fit_text(lab, w * 0.46, 15, color=T.TEXT_DIM, mono=True)
                    t.move_to([x - d[0] * (0.12 + t.width / 2), y, 0])
                    self._port(f"{side}.{i}", (x + d[0] * 0.22, y), d)
                else:
                    x = -w / 2 + (i + 1) * w / (n + 1)
                    y = h / 2 if side == "top" else -h / 2
                    d = (0, 1) if side == "top" else (0, -1)
                    stub = Line([x, y, 0], [x, y + d[1] * 0.22, 0], stroke_color=T.TEXT_MUTED,
                                stroke_width=2.5)
                    t = fit_text(lab, w / (n + 0.6), 14, color=T.TEXT_DIM, mono=True)
                    t.move_to([x, y - d[1] * (0.14 + t.height / 2), 0])
                    self._port(f"{side}.{i}", (x, y + d[1] * 0.22), d)
                g.add(stub, t)
        return g

    # -- kinds -------------------------------------------------------------
    def _k_chip(self, c):
        w, h = c.get("w", 2.6), c.get("h", 2.0)
        box, lab = self._box(w, h, c.get("label", ""), c.get("sub", ""),
                             accent=SIG.get(c.get("accent", ""), None))
        pins_spec = c.get("pins", {})
        sides = set(pins_spec)
        if sides & {"left", "right"}:
            # title band at the top, pins below it
            lab.move_to([0, h / 2 - 0.18 - lab.height / 2, 0])
            y_top = lab.get_bottom()[1] - 0.05
        else:
            lab.move_to([0, 0, 0])
            y_top = None
        if "top" in sides and not sides & {"left", "right"}:
            lab.move_to([0, -0.12, 0])
        notch = Circle(radius=0.07, stroke_width=0).set_fill(T.TEXT_MUTED, 0.8)
        notch.move_to([-w / 2 + 0.22, h / 2 - 0.22, 0])
        pins = self._pins(w, h, pins_spec, y_top=y_top, y_bot=-h / 2 + 0.1)
        if c.get("addr"):
            a = txt(c["addr"], 16, SIG["i2c"], mono=True)
            a.next_to(box, UP if not c.get("pins", {}).get("top") else DOWN, buff=0.12)
            self.body.add(a)
        self.body.add(box, notch, lab, pins)

    def _k_block(self, c):
        w, h = c.get("w", 2.4), c.get("h", 1.1)
        box, lab = self._box(w, h, c.get("label", ""), c.get("sub", ""), fill=T.CARD,
                             accent=SIG.get(c.get("accent", ""), None))
        ps = c.get("pins", {})
        if set(ps) & {"left", "right"}:
            lab.move_to([0.22 if "left" in ps else -0.22, 0, 0])
            lab.scale_to_fit_width(min(lab.width, w - 1.3))
        if "top" in ps:
            lab.move_to([0, -0.14, 0])
        pins = self._pins(w, h, ps)
        for side, d in (("left", (-1, 0)), ("right", (1, 0)), ("top", (0, 1)), ("bottom", (0, -1))):
            self._port(side, (d[0] * w / 2, d[1] * h / 2), d)
        self.body.add(box, lab, pins)

    def _k_terminal(self, c):
        labels = c.get("pins", [])
        n, pitch = len(labels), c.get("pitch", 0.42)
        w = n * pitch + 0.2
        horiz = c.get("orient", "h") == "h"
        frame = RoundedRectangle(width=w if horiz else 0.62, height=0.62 if horiz else w,
                                 corner_radius=0.06, stroke_color="#2f6f4f", stroke_width=2)
        frame.set_fill("#16382a", 1)
        self.body.add(frame)
        side = c.get("side", "top")
        for i, lab in enumerate(labels):
            off = -w / 2 + 0.1 + pitch * (i + 0.5)
            p = np.array([off, 0, 0]) if horiz else np.array([0, -off, 0])
            screw = Circle(radius=0.13, stroke_color="#9fb7a8", stroke_width=1.6)
            screw.set_fill("#0f2a1e", 1).move_to(p)
            slot = Line(p + LEFT * 0.08 + UP * 0.08, p + RIGHT * 0.08 + DOWN * 0.08,
                        stroke_color="#9fb7a8", stroke_width=1.6)
            t = fit_text(lab, pitch * 1.15, 13, color=T.TEXT_DIM, mono=True)
            if horiz:
                d = (0, 1) if side == "top" else (0, -1)
                t.next_to(frame, UP if side == "top" else DOWN, buff=0.08)
                t.set_x(p[0])
                self._port(str(i), (p[0], d[1] * 0.31), d)
            else:
                d = (-1, 0) if side == "left" else (1, 0)
                t.next_to(frame, LEFT if side == "left" else RIGHT, buff=0.08)
                t.set_y(p[1])
                self._port(str(i), (d[0] * 0.31, p[1]), d)
            self.body.add(screw, slot, t)
        if c.get("label"):
            cap = txt(c["label"], 16, T.TEXT_MUTED)
            cap.next_to(frame, DOWN if side == "top" else UP, buff=0.1)
            self.body.add(cap)

    def _k_mosfet(self, c):
        s = c.get("size", 0.9)
        col = T.TEXT_DIM
        gate = Line([-0.45 * s, -0.25 * s, 0], [-0.45 * s, 0.25 * s, 0], stroke_color=col,
                    stroke_width=3)
        glead = Line([-0.75 * s, 0, 0], [-0.45 * s, 0, 0], stroke_color=col, stroke_width=3)
        chan = VGroup(*[Line([-0.3 * s, y * s, 0], [-0.3 * s, (y + 0.12) * s, 0],
                             stroke_color=col, stroke_width=3) for y in (-0.3, -0.06, 0.18)])
        d_ = Line([-0.3 * s, 0.24 * s, 0], [0.15 * s, 0.24 * s, 0], stroke_color=col,
                  stroke_width=3)
        s_ = Line([-0.3 * s, -0.24 * s, 0], [0.15 * s, -0.24 * s, 0], stroke_color=col,
                  stroke_width=3)
        dl = Line([0.15 * s, 0.24 * s, 0], [0.15 * s, 0.6 * s, 0], stroke_color=col,
                  stroke_width=3)
        sl = Line([0.15 * s, -0.24 * s, 0], [0.15 * s, -0.6 * s, 0], stroke_color=col,
                  stroke_width=3)
        arrow = Polygon([-0.3 * s, 0, 0], [-0.1 * s, 0.07 * s, 0], [-0.1 * s, -0.07 * s, 0],
                        stroke_width=0).set_fill(col, 1)
        mid = Line([-0.1 * s, 0, 0], [0.15 * s, 0, 0], stroke_color=col, stroke_width=3)
        ring = Circle(radius=0.62 * s, stroke_color=T.BORDER, stroke_width=2).set_fill(T.BG, 0)
        self.body.add(ring, gate, glead, chan, d_, s_, dl, sl, arrow, mid)
        if c.get("label"):
            t = txt(c["label"], 15, T.TEXT_MUTED)
            t.next_to(ring, RIGHT, buff=0.1)
            self.body.add(t)
        self._port("g", (-0.75 * s, 0), (-1, 0))
        self._port("d", (0.15 * s, 0.6 * s), (0, 1))
        self._port("s", (0.15 * s, -0.6 * s), (0, -1))

    def _k_led_strip(self, c):
        n, w = c.get("leds", 6), c.get("w", 3.0)
        body = RoundedRectangle(width=w, height=0.42, corner_radius=0.08,
                                stroke_color=T.BORDER, stroke_width=1.8).set_fill("#1a1d23", 1)
        self.body.add(body)
        self.leds = VGroup()
        for i in range(n):
            x = -w / 2 + (i + 0.5) * w / n
            led = RoundedRectangle(width=0.22, height=0.18, corner_radius=0.03,
                                   stroke_width=0).set_fill("#3a3f47", 1).move_to([x, 0, 0])
            halo = Circle(radius=0.36, stroke_width=0).set_fill(c.get("color", T.ACCENT), 0)
            halo.move_to([x, 0, 0])
            self.glow.add(halo)
            self.leds.add(led)
        self.body.add(self.leds)
        if c.get("label"):
            t = txt(c["label"], 16, T.TEXT_MUTED)
            t.next_to(body, DOWN, buff=0.12)
            self.body.add(t)
        pm = txt("+", 18, SIG["power"], bold=True).move_to([w / 2 - 0.12, 0.36, 0])
        mm = txt("−", 18, T.TEXT_MUTED, bold=True).move_to([-w / 2 + 0.12, 0.36, 0])
        self.body.add(pm, mm)
        self._port("plus", (w / 2, 0), (1, 0))
        self._port("minus", (-w / 2, 0), (-1, 0))
        self._port("left", (-w / 2, 0), (-1, 0))
        self._port("right", (w / 2, 0), (1, 0))
        self.light_color = c.get("color", T.ACCENT)

    def _k_relay(self, c):
        coil = Rectangle(width=0.7, height=0.9, stroke_color=T.TEXT_DIM, stroke_width=2.5)
        coil.set_fill(T.INPUT, 1).move_to([-0.6, 0, 0])
        zz = VMobject(stroke_color=T.TEXT_DIM, stroke_width=2.5)
        zz.set_points_as_corners([[-0.6, 0.3, 0], [-0.75, 0.15, 0], [-0.45, 0, 0],
                                  [-0.75, -0.15, 0], [-0.6, -0.3, 0]])
        com = Dot([0.25, -0.35, 0], radius=0.06, color=T.TEXT_DIM)
        no = Dot([0.75, 0.35, 0], radius=0.06, color=T.TEXT_DIM)
        self.blade = Line([0.25, -0.35, 0], [0.82, 0.05, 0], stroke_color=T.TEXT, stroke_width=3)
        link = DashedLine([-0.25, 0, 0], [0.45, -0.15, 0], stroke_color=T.TEXT_MUTED,
                          stroke_width=1.5, dash_length=0.06)
        self.body.add(coil, zz, com, no, self.blade, link)
        if c.get("label"):
            t = txt(c["label"], 16, T.TEXT_MUTED)
            t.next_to(VGroup(coil, no), DOWN, buff=0.2)
            self.body.add(t)
        self._port("coil", (-0.95, 0), (-1, 0))
        self._port("com", (0.25, -0.35), (0, -1))
        self._port("no", (0.75, 0.35), (1, 0))

    def _k_psu(self, c):
        box, lab = self._box(c.get("w", 1.8), c.get("h", 1.2), c.get("label", "24 V DC"),
                             c.get("sub", "power supply"), fill=T.CARD, accent=SIG["power"])
        w, h = c.get("w", 1.8), c.get("h", 1.2)
        plus = txt("+", 22, SIG["power"], bold=True).move_to([-w / 2 + 0.2, h / 4, 0])
        minus = txt("−", 22, T.TEXT_MUTED, bold=True).move_to([-w / 2 + 0.2, -h / 4, 0])
        lab.shift(RIGHT * 0.15)
        self.body.add(box, lab, plus, minus)
        self._port("plus", (-w / 2, h / 4), (-1, 0))
        self._port("minus", (-w / 2, -h / 4), (-1, 0))

    def _k_button(self, c):
        base = Line([-0.4, 0, 0], [0.4, 0, 0], stroke_color=T.TEXT_DIM, stroke_width=3)
        a = Dot([-0.4, 0, 0], radius=0.06, color=T.TEXT_DIM)
        b = Dot([0.4, 0, 0], radius=0.06, color=T.TEXT_DIM)
        cap = Line([-0.3, 0.25, 0], [0.3, 0.25, 0], stroke_color=T.TEXT_DIM, stroke_width=3)
        stem = Line([0, 0.25, 0], [0, 0.5, 0], stroke_color=T.TEXT_DIM, stroke_width=3)
        gap = Line([-0.32, 0, 0], [0.32, 0, 0], stroke_color=T.BG, stroke_width=5)
        self.body.add(base, gap, a, b, cap, stem)
        if c.get("label"):
            t = txt(c["label"], 15, T.TEXT_MUTED)
            t.next_to(VGroup(base, stem), DOWN, buff=0.15)
            self.body.add(t)
        self._port("a", (-0.4, 0), (-1, 0))
        self._port("b", (0.4, 0), (1, 0))

    def _k_label(self, c):
        t = txt(c.get("label", ""), c.get("size", 18), SIG.get(c.get("color", ""), T.TEXT_MUTED),
                bold=c.get("bold", False), mono=c.get("mono", False))
        self.body.add(t)

    def _k_ground(self, c):
        for i, w in enumerate((0.5, 0.32, 0.14)):
            self.body.add(Line([-w / 2, -i * 0.1, 0], [w / 2, -i * 0.1, 0],
                               stroke_color=SIG["gnd"], stroke_width=3))
        self._port("top", (0, 0), (0, 1))


def _route(p0, d0, p1, d1, via=None, trunk_x=None, trunk_y=None) -> np.ndarray:
    if trunk_x is not None:   # bus: out to a shared vertical trunk, along it, into the pin
        return np.array([p0, [trunk_x, p0[1], 0], [trunk_x, p1[1], 0], p1], dtype=float)
    if trunk_y is not None:
        return np.array([p0, [p0[0], trunk_y, 0], [p1[0], trunk_y, 0], p1], dtype=float)
    pts = [p0]
    if via:
        pts += [np.array([v[0], v[1], 0.0]) for v in via]
        pts.append(p1)
        return np.array(pts)
    a = p0 + d0 * 0.25
    b = p1 + d1 * 0.25
    pts.append(a)
    if abs(d0[0]) > 0:   # leaves horizontally: go to mid x, then vertical
        mx = (a[0] + b[0]) / 2 if abs(d1[0]) > 0 else b[0]
        pts += [np.array([mx, a[1], 0]), np.array([mx, b[1], 0])]
    else:
        my = (a[1] + b[1]) / 2 if abs(d1[1]) > 0 else b[1]
        pts += [np.array([a[0], my, 0]), np.array([b[0], my, 0])]
    pts += [b, p1]
    clean = [pts[0]]
    for q in pts[1:]:
        if np.linalg.norm(q - clean[-1]) > 1e-6:
            clean.append(q)
    return np.array(clean)


def build_circuit(beat: dict, root: Path) -> Diagram:
    spec = json.loads((root / "circuits" / f"{beat['circuit']}.json").read_text())
    comps = {c["id"]: _Comp(c) for c in spec["components"]}
    # "align_y": "<comp>.<port>" + "align_port": snap a part vertically so its
    # port sits level with another part's pin (straight wires, no jogs)
    for c in spec["components"]:
        if c.get("align_y"):
            tc, tp = c["align_y"].split(".", 1)
            ty = comps[tc].ports[tp][0][1]
            me = comps[c["id"]]
            dy = ty - me.ports[c.get("align_port", "b")][0][1]
            me.mob.shift([0, dy, 0])
            me.ports = {k: (pp + np.array([0, dy, 0]), d) for k, (pp, d) in me.ports.items()}
    nets, net_pts = {}, {}
    for n in spec.get("nets", []):
        (ca, pa), (cb, pb) = n["from"].split(".", 1), n["to"].split(".", 1)
        p0, d0 = comps[ca].ports[pa]
        p1, d1 = comps[cb].ports[pb]
        pts = _route(p0, d0, p1, d1, n.get("via"), n.get("trunk_x"), n.get("trunk_y"))
        line = VMobject(stroke_color=SIG.get(n.get("sig", ""), T.TEXT_DIM), stroke_width=3)
        line.set_points_as_corners(pts)
        g = VGroup(line)
        if n.get("label"):
            t = txt(n["label"], 14, SIG.get(n.get("sig", ""), T.TEXT_DIM), mono=True)
            at = polyline_point(pts, n.get("label_at", 0.5))
            bg = RoundedRectangle(width=t.width + 0.14, height=t.height + 0.1, corner_radius=0.05,
                                  stroke_width=0).set_fill(T.BG, 0.9)
            g.add(VGroup(bg, t).move_to(at + np.array(n.get("label_off", [0, 0.18]) + [0])))
        nets[n["id"]] = g
        net_pts[n["id"]] = pts
    parts = VGroup(*[c.mob for c in comps.values()])
    traces = VGroup(*nets.values())
    dots = VGroup()
    pulse_dots: dict[str, list[Dot]] = {}
    for nid, n in zip(nets, spec.get("nets", [])):
        col = SIG.get(n.get("sig", ""), T.TEXT)
        ds = [Dot(radius=0.065, color=col).set_opacity(0) for _ in range(3)]
        for d in ds:
            d.set_stroke(col, width=6, opacity=0)
        pulse_dots[nid] = ds
        dots.add(*ds)
    body = VGroup(traces, parts, dots)
    heading = _heading(beat.get("heading"))
    if beat.get("caption"):
        cap = txt(beat["caption"], 20, T.TEXT_MUTED)
        body_and_cap = VGroup(body, cap)
        cap.next_to(body, DOWN, buff=0.35)
        fit_band(body_and_cap, heading)
        diagram = VGroup(*( [heading] if heading else []), body_and_cap)
    else:
        fit_band(body, heading)
        diagram = VGroup(*([heading] if heading else []), body)
    # positions changed by fit_band: recompute the pulse paths from the traces
    for nid, g in nets.items():
        net_pts[nid] = np.array(g[0].get_anchors())[::1]
    state = {"pulse": set(), "rev": set(), "on": {}, "clock": 0.0}

    def style(b, animate):
        focus = set(b.get("focus") or comps.keys())
        hi = set(b.get("nets") or nets.keys())
        anims = []
        for cid, c in comps.items():
            op = 1.0 if cid in focus else DIM
            if animate:
                anims.append(level_anim(c.body, op))
            else:
                set_level(c.body, op)
        for nid, g in nets.items():
            on = nid in hi
            w = 4.2 if on else 2.4
            op = 1.0 if on else 0.22
            if animate:
                anims.append(g[0].animate.set_stroke(width=w, opacity=op))
                if len(g) > 1:
                    anims.append(level_anim(g[1], op))
            else:
                g[0].set_stroke(width=w, opacity=op)
                if len(g) > 1:
                    set_level(g[1], op)
        return [a for a in anims if a is not None]

    def live(b):
        state["pulse"] = set(b.get("pulse", []))
        state["rev"] = set(b.get("reverse", []))
        state["on"] = dict(b.get("on", {}))

    def tick(_m, dt):
        state["clock"] += dt
        t = state["clock"]
        for nid, ds in pulse_dots.items():
            active = nid in state["pulse"]
            pts = net_pts[nid]
            L = float(np.linalg.norm(np.diff(pts, axis=0), axis=1).sum()) or 1.0
            speed = 1.6 / L          # ~1.6 units per second whatever the length
            for k, d in enumerate(ds):
                if not active:
                    d.set_opacity(0).set_stroke(opacity=0)
                    continue
                u = (t * speed + k / len(ds)) % 1.0
                if nid in state["rev"]:
                    u = 1 - u
                d.move_to(polyline_point(pts, u))
                fade = min(1.0, u * 8, (1 - u) * 8)
                d.set_opacity(fade).set_stroke(opacity=0.35 * fade)
        for cid, c in comps.items():
            if c.kind != "led_strip":
                continue
            level = state["on"].get(cid, 0.0)
            if isinstance(level, str):   # "breathe": slow pulse 0.2..1
                level = 0.6 + 0.4 * math.sin(t * 2.2)
            for halo in c.glow:
                halo.set_fill(c.light_color, 0.32 * level)
            for led in c.leds:
                led.set_fill(c.light_color if level > 0.02 else "#3a3f47",
                             0.35 + 0.65 * level if level > 0.02 else 1)

    def enter():
        style(beat, False)
        live(beat)
        anims = []
        if heading is not None:
            anims.append(FadeIn(heading, shift=UP * 0.2))
        anims.append(LaggedStart(*[FadeIn(c.mob, scale=0.8) for c in comps.values()],
                                 lag_ratio=0.08))
        anims.append(LaggedStart(*[Create(g[0]) for g in nets.values()], lag_ratio=0.05))
        labels = [g[1] for g in nets.values() if len(g) > 1]
        if labels:
            anims.append(LaggedStart(*[FadeIn(l) for l in labels], lag_ratio=0.05))
        if beat.get("caption"):
            anims.append(FadeIn(diagram[-1][-1]))
        return LaggedStart(*anims, lag_ratio=0.45)

    def restyle(b):
        live(b)
        return style(b, True)

    for g in nets.values():   # traces start hidden until Create draws them
        pass
    dots.add_updater(tick)
    return Diagram(diagram, enter, restyle, live)


# =========================================================================
# charts
# =========================================================================
def _axes(w, h, xr, yr, xl, yl, xfmt="{:g}", yfmt="{:g}"):
    g = VGroup()
    ox, oy = -w / 2, -h / 2
    g.add(Line([ox, oy, 0], [ox + w, oy, 0], stroke_color=T.TEXT_MUTED, stroke_width=2))
    g.add(Line([ox, oy, 0], [ox, oy + h, 0], stroke_color=T.TEXT_MUTED, stroke_width=2))
    for v in np.arange(xr[0], xr[1] + 1e-9, xr[2]):
        x = ox + (v - xr[0]) / (xr[1] - xr[0]) * w
        g.add(Line([x, oy, 0], [x, oy - 0.08, 0], stroke_color=T.TEXT_MUTED, stroke_width=2))
        g.add(txt(xfmt.format(v), 16, T.TEXT_MUTED).move_to([x, oy - 0.3, 0]))
        g.add(Line([x, oy, 0], [x, oy + h, 0], stroke_color=T.BORDER, stroke_width=1))
    for v in np.arange(yr[0], yr[1] + 1e-9, yr[2]):
        y = oy + (v - yr[0]) / (yr[1] - yr[0]) * h
        lab = txt(yfmt.format(v), 16, T.TEXT_MUTED)
        g.add(lab.move_to([ox - 0.2 - lab.width / 2, y, 0]))
        g.add(Line([ox, y, 0], [ox + w, y, 0], stroke_color=T.BORDER, stroke_width=1))
    xt = txt(xl, 18, T.TEXT_DIM).move_to([0, oy - 0.72, 0])
    yt = txt(yl, 18, T.TEXT_DIM).rotate(math.pi / 2).move_to([ox - 0.95, 0, 0])
    g.add(xt, yt)

    def to(x, y):
        return np.array([ox + (x - xr[0]) / (xr[1] - xr[0]) * w,
                         oy + (y - yr[0]) / (yr[1] - yr[0]) * h, 0])
    return g, to


def cie_y(l):
    """CIE L* (0..100) → relative luminance Y (0..100), as in color_engine.h."""
    if l <= 8:
        return l / 903.3 * 100
    f = (l + 16) / 116
    return f ** 3 * 100


FUNCS = {"cie": cie_y, "linear": lambda x: x}


def build_chart(beat: dict, root: Path) -> Diagram:
    kind = beat["kind"]
    heading = _heading(beat.get("heading"))
    state = {"clock": 0.0}
    body = VGroup()
    draws: list = []
    ticker = None

    if kind in ("curve", "steps"):
        w, h = beat.get("w", 8.0), beat.get("h", 4.2)
        xr, yr = beat.get("x_range", [0, 100, 20]), beat.get("y_range", [0, 100, 20])
        axes, to = _axes(w, h, xr, yr, beat.get("x_label", ""), beat.get("y_label", ""))
        body.add(axes)
        draws.append(FadeIn(axes))
        series = beat.get("series", [])
        for s in series:
            if "fn" in s:
                xs = np.linspace(xr[0], xr[1], 120)
                pts = [to(x, FUNCS[s["fn"]](x)) for x in xs]
            else:
                pts = [to(x, y) for x, y in s["points"]]
            col = SIG.get(s.get("color", ""), T.ACCENT)
            if s.get("dashed"):
                curve = DashedLine(pts[0], pts[-1], stroke_color=col, stroke_width=2.5,
                                   dash_length=0.12)
            else:
                curve = VMobject(stroke_color=col, stroke_width=4.5)
                if kind == "steps" or s.get("stairs"):
                    stair = []
                    for a, b in zip(pts, pts[1:]):
                        stair += [a, np.array([b[0], a[1], 0])]
                    stair.append(pts[-1])
                    curve.set_points_as_corners(stair)
                else:
                    curve.set_points_smoothly(pts) if len(pts) > 3 else curve.set_points_as_corners(pts)
            lab = txt(s.get("label", ""), 18, col)
            lab.move_to(pts[-1] + np.array(s.get("label_off", [0.2, 0.25, 0])))
            body.add(curve, lab)
            draws.append(AnimationGroup(Create(curve, run_time=1.4), FadeIn(lab)))
            if s.get("ticks"):
                ticks = VGroup(*[Dot(p, radius=0.045, color=col) for p in pts])
                body.add(ticks)
                draws.append(LaggedStart(*[FadeIn(d, scale=0.5) for d in ticks], lag_ratio=0.03))
        for m in beat.get("markers", []):
            p = to(m["x"], m["y"])
            guide = VGroup(DashedLine(to(m["x"], yr[0]), p, stroke_color=T.TEXT_MUTED,
                                      stroke_width=2, dash_length=0.08),
                           DashedLine(to(xr[0], m["y"]), p, stroke_color=T.TEXT_MUTED,
                                      stroke_width=2, dash_length=0.08))
            dot = Dot(p, radius=0.1, color=T.ACCENT_HOVER)
            ring = Circle(radius=0.2, stroke_color=T.ACCENT_HOVER, stroke_width=2).move_to(p)
            t = txt(m["label"], 20, T.TEXT, bold=True)
            bg = RoundedRectangle(width=t.width + 0.3, height=t.height + 0.2, corner_radius=0.08,
                                  stroke_color=T.ACCENT, stroke_width=1.5).set_fill(T.CARD, 0.95)
            call = VGroup(bg, t.move_to(bg)).next_to(dot, UP, buff=0.25)
            call.shift(np.array(m.get("off", [0.8, 0, 0])))
            body.add(guide, ring, dot, call)
            draws.append(AnimationGroup(Create(guide), FadeIn(dot, scale=0.4), Create(ring),
                                        FadeIn(call, shift=UP * 0.15)))
            ring.add_updater(lambda r, dt, p=p: r.set_stroke(
                opacity=0.4 + 0.4 * math.sin(state["clock"] * 3)))
        for v in beat.get("vlines", []):
            a, b = to(v["x"], yr[0]), to(v["x"], yr[1])
            vl = DashedLine(a, b, stroke_color=SIG.get(v.get("color", ""), T.DANGER),
                            stroke_width=2.5, dash_length=0.1)
            vt = txt(v["label"], 16, SIG.get(v.get("color", ""), T.DANGER)).next_to(b, UP, buff=0.08)
            body.add(vl, vt)
            draws.append(AnimationGroup(Create(vl), FadeIn(vt)))

    elif kind == "pwm":
        w, h = beat.get("w", 9.0), 1.6
        periods = beat.get("periods", 5)
        duties = beat.get("duties", [0.25, 0.5, 0.85])
        frame = VGroup(Line([-w / 2, -h / 2, 0], [w / 2, -h / 2, 0], stroke_color=T.BORDER,
                            stroke_width=2),
                       Line([-w / 2, h / 2, 0], [w / 2, h / 2, 0], stroke_color=T.BORDER,
                            stroke_width=1, stroke_opacity=0.5))
        wave = VMobject(stroke_color=SIG["pwm"], stroke_width=4.5)
        hi_t = txt("ON", 15, T.TEXT_MUTED).move_to([-w / 2 - 0.4, h / 2, 0])
        lo_t = txt("OFF", 15, T.TEXT_MUTED).move_to([-w / 2 - 0.45, -h / 2, 0])
        readout = txt("duty 50%", 30, T.ACCENT, bold=True)
        readout.move_to([0, h / 2 + 0.75, 0])
        lamp = Circle(radius=0.55, stroke_color=T.BORDER, stroke_width=2).set_fill(T.ACCENT, 0.5)
        halo = Circle(radius=1.1, stroke_width=0).set_fill(T.ACCENT, 0.2)
        lamp_g = VGroup(halo, lamp).move_to([0, -h / 2 - 1.35, 0])
        lamp_t = txt(beat.get("lamp_label", "perceived brightness"), 16, T.TEXT_MUTED)
        lamp_t.next_to(lamp_g, RIGHT, buff=0.3)
        sub = txt(beat.get("sub", ""), 18, T.TEXT_DIM).next_to(readout, UP, buff=0.18)
        body.add(frame, wave, hi_t, lo_t, readout, lamp_g, lamp_t, sub)

        def wave_pts(duty):
            pts, pw = [], w / periods
            for i in range(periods):
                x0 = -w / 2 + i * pw
                x1 = x0 + pw * max(0.01, min(0.99, duty))
                pts += [[x0, -h / 2, 0], [x0, h / 2, 0], [x1, h / 2, 0], [x1, -h / 2, 0],
                        [x0 + pw, -h / 2, 0]]
            return np.array(pts, dtype=float)

        def duty_at(t):
            # glide between the listed duties, ~2.4 s per stop
            n = len(duties)
            k = (t / 2.4) % n
            i, f = int(k), k - int(k)
            f = 0.5 - 0.5 * math.cos(math.pi * min(1, f * 1.6))
            return duties[i] + (duties[(i + 1) % n] - duties[i]) * f

        wave.set_points_as_corners(wave_pts(duties[0]))
        state["readout"] = readout

        def ticker(_m, dt):
            state["clock"] += dt
            if state["clock"] < 2.0:      # let the entrance finish first
                readout.set_opacity(0)
                return
            readout.set_opacity(min(1.0, (state["clock"] - 2.0) / 0.4))
            d = duty_at(state["clock"] - 2.0)
            wave.set_points_as_corners(wave_pts(d))
            new = txt(f"duty {d * 100:.0f}%", 30, T.ACCENT, bold=True).move_to(readout)
            new.set_opacity(readout.get_fill_opacity())
            readout.become(new)
            lamp.set_fill(T.ACCENT, 0.15 + 0.85 * d)
            halo.set_fill(T.ACCENT, 0.05 + 0.3 * d)
        draws += [FadeIn(frame), Create(wave, run_time=1.2),
                  FadeIn(VGroup(hi_t, lo_t, sub)), FadeIn(VGroup(lamp_g, lamp_t))]

    elif kind == "bars":
        segs = beat["segments"]
        total = sum(s["size"] for s in segs)
        w, h = beat.get("w", 12.0), 1.0
        x = -w / 2
        bar = VGroup()
        for s in segs:
            sw = max(0.35, w * s["size"] / total)
            col = SIG.get(s.get("color", ""), T.ACCENT)
            r = Rectangle(width=sw, height=h, stroke_color=T.BG, stroke_width=3)
            r.set_fill(col, 0.85).move_to([x + sw / 2, 0, 0])
            lab = fit_text(s["label"], sw - 0.1, 20, color=T.BG, bold=True).move_to(r)
            size = txt(s.get("note", f"{s['size']:g} {beat.get('unit', '')}"), 16, T.TEXT_DIM)
            size.next_to(r, DOWN if len(bar) % 2 == 0 else UP, buff=0.18)
            bar.add(VGroup(r, lab, size))
            x += sw
        cap = txt(beat.get("total", ""), 22, T.TEXT_DIM).next_to(bar, UP, buff=0.75)
        body.add(bar, cap)
        draws.append(FadeIn(cap))
        draws.append(LaggedStart(*[GrowFromEdge(b, LEFT) for b in bar], lag_ratio=0.25))

    elif kind == "fields":
        fields = beat["fields"]
        unit_w = beat.get("unit_w", 0.42)
        widths = [max(1.05, min(3.2, f["bytes"] * unit_w)) if isinstance(f["bytes"], int)
                  else f.get("w", 3.0) for f in fields]
        rows, cur, max_w = [[]], 0.0, beat.get("max_w", 12.6)
        for f, wd in zip(fields, widths):
            if cur + wd > max_w and rows[-1]:
                rows.append([])
                cur = 0
            rows[-1].append((f, wd))
            cur += wd
        grid = VGroup()
        for row in rows:
            r = VGroup()
            for f, wd in row:
                col = SIG.get(f.get("color", ""), T.TEXT_MUTED)
                box = Rectangle(width=wd, height=1.0, stroke_color=col, stroke_width=2.5)
                box.set_fill(col, 0.18)
                name = fit_text(f["label"], wd - 0.12, 19, bold=True)
                size = txt(f"{f['bytes']} B" if isinstance(f["bytes"], int) else f["bytes"], 15,
                           T.TEXT_MUTED, mono=True)
                r.add(VGroup(box, VGroup(name, size).arrange(DOWN, buff=0.08).move_to(box)))
            r.arrange(RIGHT, buff=0)
            grid.add(r)
        grid.arrange(DOWN, buff=0.35, aligned_edge=LEFT)
        body.add(grid)
        if beat.get("total"):
            body.add(txt(beat["total"], 20, T.TEXT_DIM).next_to(grid, DOWN, buff=0.4))
        draws.append(LaggedStart(*[FadeIn(b, shift=RIGHT * 0.2) for r in grid for b in r],
                                 lag_ratio=0.12))
        if beat.get("total"):
            draws.append(FadeIn(body[-1]))

    elif kind == "timeline":
        w = beat.get("w", 12.0)
        span = beat["span"]
        axis = Line([-w / 2, 0, 0], [w / 2, 0, 0], stroke_color=T.TEXT_MUTED, stroke_width=3)
        body.add(axis)

        def tx(v):
            return -w / 2 + (v - span[0]) / (span[1] - span[0]) * w
        evs = VGroup()
        for i, e in enumerate(beat["events"]):
            x = tx(e["t"])
            col = SIG.get(e.get("color", ""), T.ACCENT)
            tick = Line([x, -0.15, 0], [x, 0.15, 0], stroke_color=col, stroke_width=4)
            t = fit_text(e["label"], 3.2, 19, color=T.TEXT, bold=True)
            st = txt(e.get("at", f"{e['t']:g} {beat.get('unit', '')}"), 15, col, mono=True)
            lab = VGroup(t, st).arrange(DOWN, buff=0.06)
            # events above the axis; every other one raised a lane so close
            # events never collide; zone labels own the lane below the axis
            lab.next_to(tick, UP, buff=0.25 if i % 2 == 0 else 1.05)
            evs.add(VGroup(tick, lab))
        for zone in beat.get("zones", []):
            a, b = tx(zone["from"]), tx(zone["to"])
            col = SIG.get(zone.get("color", ""), T.WARNING)
            z = Rectangle(width=b - a, height=0.3, stroke_width=0).set_fill(col, 0.3)
            z.move_to([(a + b) / 2, 0, 0])
            zl = txt(zone["label"], 16, col).move_to([(a + b) / 2, -0.42, 0])
            body.add(z, zl)
            draws.append(FadeIn(VGroup(z, zl)))
        head = Triangle_(0.18).set_fill(T.ACCENT_HOVER, 1).move_to([tx(span[0]), 0.38, 0])
        body.add(evs, head)
        draws += [Create(axis), LaggedStart(*[FadeIn(e, shift=UP * 0.15) for e in evs],
                                            lag_ratio=0.25), FadeIn(head)]

        def ticker(_m, dt):
            state["clock"] += dt
            u = (state["clock"] / beat.get("play_s", 8.0)) % 1.0
            head.set_x(-w / 2 + u * w)

    elif kind == "queue":
        n = beat.get("slots", 12)
        cap_label = beat.get("capacity", "64 commands")
        sw = 0.62
        slots = VGroup(*[RoundedRectangle(width=sw - 0.06, height=0.8, corner_radius=0.06,
                                          stroke_color=T.BORDER, stroke_width=2)
                         .set_fill(T.CARD, 1) for _ in range(n)]).arrange(RIGHT, buff=0.06)
        items = VGroup(*[RoundedRectangle(width=sw - 0.16, height=0.6, corner_radius=0.05,
                                          stroke_width=0).set_fill(T.ACCENT, 0.9)
                         for _ in range(n)])
        for it, s in zip(items, slots):
            it.move_to(s)
        inl = txt(beat.get("in_label", "handlers enqueue"), 18, T.TEXT_DIM).next_to(slots, LEFT,
                                                                                   buff=0.4)
        outl = txt(beat.get("out_label", "lighting task drains"), 18, T.TEXT_DIM).next_to(
            slots, RIGHT, buff=0.4)
        capt = txt(cap_label, 20, T.ACCENT, bold=True).next_to(slots, UP, buff=0.3)
        drop = txt("", 18, T.DANGER)
        body.add(slots, items, inl, outl, capt, drop)
        draws += [LaggedStart(*[FadeIn(s, scale=0.8) for s in slots], lag_ratio=0.04),
                  FadeIn(VGroup(inl, outl, capt))]
        fill = beat.get("fill", "flow")   # flow | full

        def ticker(_m, dt):
            state["clock"] += dt
            t = state["clock"]
            if fill == "full":
                k = min(n, int(t * 4))
                dropped = max(0, int((t - n / 4) * 4))
            else:
                k = int(3 + 2 * (1 + math.sin(t * 1.3)))
                dropped = 0
            phase = (t * 3) % 1.0
            for i, it in enumerate(items):
                it.set_opacity(0.9 if i < k else 0)
                it.move_to(slots[i].get_center() + RIGHT * (0 if fill == "full" else -phase * 0.0))
            if fill == "full" and dropped:
                drop.become(txt(f"queue full: {dropped} dropped and counted", 18, T.DANGER)
                            .next_to(slots, DOWN, buff=0.35))
            else:
                drop.become(txt("", 18, T.DANGER).next_to(slots, DOWN, buff=0.35))

    else:
        raise ValueError(f"unknown chart kind {kind!r}")

    if beat.get("caption"):
        cap = txt(beat["caption"], 20, T.TEXT_MUTED)
        cap.next_to(body, DOWN, buff=0.4)
        body.add(cap)
        draws.append(FadeIn(cap))
    fit_band(body, heading)
    diagram = VGroup(*([heading] if heading else []), body)
    clock = VGroup()   # carries the live updater (charts with motion)
    diagram.add(clock)

    def tick_all(m, dt):
        if ticker is not None:
            ticker(m, dt)
        else:
            state["clock"] += dt
    clock.add_updater(tick_all)

    def enter():
        anims = ([FadeIn(heading, shift=UP * 0.2)] if heading else []) + draws
        return LaggedStart(*anims, lag_ratio=0.35)

    return Diagram(diagram, enter, lambda b: [], lambda b: None)


def Triangle_(s):
    return Polygon([-s, s, 0], [s, s, 0], [0, -s * 0.4, 0], stroke_width=0)


# =========================================================================
# flow
# =========================================================================
def build_flow(beat: dict, root: Path) -> Diagram:
    spec = beat if "nodes" in beat else json.loads(
        (root / "flows" / f"{beat['flow']}.json").read_text())
    cw, rh = spec.get("col_w", 3.3), spec.get("row_h", 1.55)
    nodes, centers = {}, {}
    for n in spec["nodes"]:
        kind = n.get("kind", "box")
        col = SIG.get(n.get("sig", ""), T.ACCENT if n.get("accent") else T.BORDER)
        nw = n.get("w", cw - 0.3)
        label = fit_text(n["label"], nw - 0.35, 21, bold=kind != "note")
        sub = fit_text(n["sub"], nw - 0.35, 16, color=T.TEXT_MUTED) if n.get("sub") else None
        lab = VGroup(label, *( [sub] if sub else [])).arrange(DOWN, buff=0.06)
        if kind == "diamond":
            if not n.get("sig") and not n.get("accent"):
                col = T.TEXT_MUTED          # decisions stay visible without a signal colour
            s = max(lab.width + 0.6, 1.9) / 2
            shape = Polygon([0, s * 0.55, 0], [s, 0, 0], [0, -s * 0.55, 0], [-s, 0, 0],
                            stroke_color=col, stroke_width=2.5).set_fill(T.CARD, 1)
        elif kind == "pill":
            shape = RoundedRectangle(width=lab.width + 0.6, height=lab.height + 0.4,
                                     corner_radius=(lab.height + 0.4) / 2, stroke_color=col,
                                     stroke_width=2.5).set_fill(T.ACCENT_DIM, 1)
        else:
            shape = RoundedRectangle(width=n.get("w", max(lab.width + 0.5, 2.1)),
                                     height=max(lab.height + 0.45, n.get("h", 0)),
                                     corner_radius=0.12, stroke_color=col,
                                     stroke_width=2.5).set_fill(T.CARD, 1)
        g = VGroup(shape, lab.move_to(shape))
        c = np.array([n["col"] * cw + n.get("dx", 0), -n["row"] * rh + n.get("dy", 0), 0.0])
        g.move_to(c)
        nodes[n["id"]] = g
        centers[n["id"]] = c
    edges, paths = {}, {}
    for e in spec.get("edges", []):
        a, b = e[0], e[1]
        A, B = nodes[a], nodes[b]
        ca, cb = centers[a], centers[b]
        # straight when the boxes overlap on an axis, elbow otherwise
        ax0, ax1 = A[0].get_left()[0], A[0].get_right()[0]
        bx0, bx1 = B[0].get_left()[0], B[0].get_right()[0]
        ay0, ay1 = A[0].get_bottom()[1], A[0].get_top()[1]
        by0, by1 = B[0].get_bottom()[1], B[0].get_top()[1]
        x_ov = min(ax1, bx1) - max(ax0, bx0)
        y_ov = min(ay1, by1) - max(ay0, by0)
        if y_ov > 0.2 and not (x_ov > 0):
            y = (max(ay0, by0) + min(ay1, by1)) / 2 if abs(ca[1] - cb[1]) > 1e-6 else ca[1]
            p0 = np.array([ax1 if cb[0] > ca[0] else ax0, y, 0])
            p1 = np.array([bx0 if cb[0] > ca[0] else bx1, y, 0])
            pts = [p0, p1]
        elif x_ov > 0.2:
            x = ca[0] if bx0 + 0.15 < ca[0] < bx1 - 0.15 else (
                cb[0] if ax0 + 0.15 < cb[0] < ax1 - 0.15 else (max(ax0, bx0) + min(ax1, bx1)) / 2)
            p0 = np.array([x, ay0 if cb[1] < ca[1] else ay1, 0])
            p1 = np.array([x, by1 if cb[1] < ca[1] else by0, 0])
            pts = [p0, p1]
        else:
            p0 = A.get_bottom() if cb[1] < ca[1] else A.get_top()
            p1 = B.get_left() if cb[0] > ca[0] else B.get_right()
            pts = [p0, np.array([p0[0], p1[1], 0]), p1]
        path = VMobject(stroke_color=T.TEXT_MUTED, stroke_width=3)
        path.set_points_as_corners(pts)
        tip = Arrow(pts[-2], pts[-1], buff=0, stroke_width=3, color=T.TEXT_MUTED,
                    max_tip_length_to_length_ratio=0.5, tip_length=0.18)
        tip.put_start_and_end_on(pts[-1] - (pts[-1] - pts[-2]) / max(
            np.linalg.norm(pts[-1] - pts[-2]), 1e-6) * 0.2, pts[-1])
        g = VGroup(path, tip)
        if len(e) > 2 and e[2]:
            t = txt(e[2], 15, T.TEXT_DIM)
            mid = polyline_point(np.array(pts), 0.5)
            bg = RoundedRectangle(width=t.width + 0.16, height=t.height + 0.1, corner_radius=0.05,
                                  stroke_width=0).set_fill(T.BG, 0.95)
            g.add(VGroup(bg, t).move_to(mid + np.array([0, 0.2, 0])))
        edges[f"{a}>{b}"] = g
        paths[f"{a}>{b}"] = np.array(pts)
    graph = VGroup(VGroup(*edges.values()), VGroup(*nodes.values()))
    token = Dot(radius=0.1, color=T.ACCENT_HOVER).set_opacity(0)
    token.set_stroke(T.ACCENT_HOVER, width=8, opacity=0)
    graph.add(token)
    heading = _heading(beat.get("heading"))
    fit_band(graph, heading)
    for k, g in edges.items():   # recompute after scaling
        pts = g[0].get_anchors()
        paths[k] = np.array(pts)
    diagram = VGroup(*([heading] if heading else []), graph)
    state = {"clock": 0.0, "route": []}

    def style(b, animate):
        act = set(b.get("active") or nodes.keys())
        anims = []
        for nid, g in nodes.items():
            on = nid in act
            stroke = T.ACCENT if (on and b.get("active")) else None
            if animate:
                anims.append(level_anim(g, 1.0 if on else 0.3))
                if stroke:
                    anims.append(g[0].animate.set_stroke(stroke, width=3.5))
            else:
                set_level(g, 1.0 if on else 0.3)
                if stroke:
                    g[0].set_stroke(stroke, width=3.5)
        return anims

    def live(b):
        route = b.get("route")
        if route is None:
            route = [k for k in paths]
        state["route"] = [paths[k] for k in route if k in paths]

    def tick(_m, dt):
        state["clock"] += dt
        r = state["route"]
        if not r:
            token.set_opacity(0).set_stroke(opacity=0)
            return
        per = 1.1
        k = (state["clock"] / per) % len(r)
        i, u = int(k), k - int(k)
        token.move_to(polyline_point(r[i], u))
        token.set_opacity(1).set_stroke(opacity=0.3)

    token.add_updater(tick)

    def enter():
        style(beat, False)
        live(beat)
        anims = ([FadeIn(heading, shift=UP * 0.2)] if heading else [])
        order = [n["id"] for n in sorted(spec["nodes"], key=lambda n: (n["row"], n["col"]))]
        anims.append(LaggedStart(*[FadeIn(nodes[i], scale=0.85) for i in order], lag_ratio=0.12))
        anims.append(LaggedStart(*[Create(g[0]) for g in edges.values()], lag_ratio=0.1))
        anims.append(LaggedStart(*[FadeIn(VGroup(*g[1:])) for g in edges.values()],
                                 lag_ratio=0.05))
        return LaggedStart(*anims, lag_ratio=0.4)

    def restyle(b):
        live(b)
        return style(b, True)

    return Diagram(diagram, enter, restyle, live)
