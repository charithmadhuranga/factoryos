"""Visual theme for the tutorial videos.

Rebrand this palette to match the product the videos are about — matching the
product's look is the point. Every colour below is sampled from the app's own
theme; change them together, not one at a time.
"""

# --- palette (verbatim from the app) -------------------------------------
BG = "#0b1220"          # THEME bg_dark
PANEL = "#131f33"       # THEME bg_panel
CARD = "#18263d"        # THEME bg_card
INPUT = "#24344f"       # THEME bg_input
ACCENT = "#2dd4bf"      # THEME accent        — primary cyan
ACCENT_HOVER = "#14b8a6"  # THEME accent_hover
ACCENT_DIM = "#115e59"  # THEME accent_dim
FOCUS = "#5eead4"       # THEME focus_border  — highlight glow
SUCCESS = "#34d399"     # THEME success
WARNING = "#fbbf24"     # THEME warning
DANGER = "#f87171"      # THEME danger
TEXT = "#e7eef8"        # THEME text
TEXT_DIM = "#9aabc4"    # THEME text_dim
TEXT_MUTED = "#6f819d"  # THEME text_muted
BORDER = "#24344f"      # THEME border

# --- signal colours for circuits, charts and flows (diagrams.py) -------
SIG_I2C = "#4cc9f0"     # I2C bus (SDA/SCL)
SIG_PWM = "#f4a437"     # PWM / dimmed outputs
SIG_POWER = "#e5484d"   # supply +V
SIG_GND = "#6b7280"     # ground / return
SIG_GPIO = "#3fbf7f"    # digital GPIO / inputs
SIG_DATA = "#b392f0"    # serial / network data

# --- brand (chapter header, right side) -----------------------------------
BRAND = "FACTORYOS"

# --- typography ----------------------------------------------------------
# DejaVu ships with the Linux font stack used for rendering; a missing font
# makes Manim fall back silently, which is why these are pinned.
FONT = "Noto Sans"
FONT_MONO = "DejaVu Sans Mono"

# --- layout --------------------------------------------------------------
FRAME_W, FRAME_H = 1920, 1080
MARGIN = 0.6                      # side margin in Manim units
CONTENT_TOP = 2.55                # top of the content area (below the header)
CONTENT_BOTTOM = -2.65            # bottom of the content area (above the bar)

# --- demo clips (beat type "clip") ---------------------------------------
# Pixel box the recorded footage is composited into at mux time; the clip
# beat draws its frame around exactly this box. 16:9, below the header rule.
CLIP_BOX_PX = (288, 210, 1344, 756)        # x, y, w, h
CLIP_SPEED_RANGE = (0.5, 1.5)              # how far a clip may be re-timed to fit
CLIP_FADE = 0.3                            # seconds, footage fade in/out
CLIP_LEAD = 0.45                           # footage starts after the frame has drawn
CLIP_PUSH_IN = 0.05                        # slow zoom across the beat (keeps holds alive)
