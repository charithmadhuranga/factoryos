"""Visual theme for narration-free screen demos.

FactoryOS palette (dashboard/assets/app.css tokens). Rebrand this to the product being demoed: sample the colours from the app's
own design tokens so cards, captions and the recording read as one piece.
Change colours together, never one at a time.
"""

# --- palette -------------------------------------------------------------
BG = "#0b1220"          # card background (match the app's darkest surface)
BG_GLOW = "#12233d"     # soft radial glow behind titles
PANEL = "#131f33"       # caption panel fill
PANEL_OPACITY = 0.90    # caption panels sit over live UI: keep them solid
ACCENT = "#2dd4bf"      # brand accent: bars, eyebrows, spotlights
ACCENT_2 = "#fbbf24"    # secondary accent (sparingly)
TEXT = "#e7eef8"
TEXT_DIM = "#9aabc4"
TEXT_MUTED = "#6f819d"
BORDER = "#24344f"

# --- typography ----------------------------------------------------------
# Pin fonts that exist on the render machine; Manim silently falls back
# otherwise and the series stops matching. Check with `fc-list : family`.
FONT = "Noto Sans"
FONT_MONO = "DejaVu Sans Mono"

# --- timing (seconds) ----------------------------------------------------
TITLE_SECONDS = 5.0     # opening title card
SECTION_SECONDS = 3.2   # bumper before each section clip
OUTRO_SECONDS = 5.5
XFADE = 0.5             # bumper → clip crossfade
CAPTION_IN = 0.45       # caption entrance
CAPTION_OUT = 0.35      # caption exit
WORD_LAG = 0.055        # per-word stagger in captions/titles

# --- output --------------------------------------------------------------
WIDTH, HEIGHT, FPS = 1920, 1080, 30
