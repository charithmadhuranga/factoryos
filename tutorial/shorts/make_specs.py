"""Write the three platform short specs (YouTube Shorts, TikTok, Reels) from one
beat list. Specs land in tutorial/demo/ because short_build.py reads them there."""
import json
from pathlib import Path

DEMO = Path(__file__).resolve().parent.parent / "demo"
MUSIC = str(Path.home() / "Downloads" / "bensound-beyourself.mp3")   # Indie Box - Be Yourself
LINK = "github.com/charithmadhuranga/factoryos"

# Beats come from the MOBILE take (recordings-mobile/: the dashboard's phone
# layout, 432x768 CSS at 2.5x = 1080x1920). Every focus box is the full phone
# width, so nothing is cut sideways; y picks the part of the screen in play
# (the sticky header ends at ~390 px).
def phone(y, h=920):
    return [0, y, 1080, h]

BEATS = [
    {"section": "esp32", "from": 2.4, "to": 6.4, "focus": phone(400), "zoom": 0,
     "text": "A real *ESP32* hits E-STOP", "sub": "The dashboard shows it live"},
    {"section": "esp32", "from": 8.4, "to": 12.15, "focus": phone(400), "zoom": 0,
     "text": "Recovered *remotely*", "sub": "Reset fault, confirmed by the board"},
    {"section": "overview", "from": 0.6, "to": 4.6, "focus": phone(380), "zoom": 0,
     "text": "Ten machines, *live*", "sub": "Built-in factory simulator"},
    {"section": "commands", "from": 2.8, "to": 6.6, "focus": phone(400), "zoom": 0,
     "text": "ACK is not *done*", "sub": "Every command tracked to its result"},
    {"section": "live", "from": 2.6, "to": 6.4, "focus": phone(380), "zoom": 0,
     "text": "Every reading, *live*", "sub": "Normalized by EdgeX"},
    {"section": "alarms", "from": 10.0, "to": 14.0, "focus": phone(380), "zoom": 0,
     "text": "Overheating? *Alarm.*", "sub": "Critical and warning, by severity"},
    {"section": "automation", "from": 7.6, "to": 12.4, "focus": phone(560), "zoom": 0,
     "text": "Automation, *no code*", "sub": "Dry run: nothing is sent"},
    {"section": "platform", "from": 2.2, "to": 6.6, "focus": phone(380), "zoom": 0,
     "text": "Built on *EdgeX* + Node-RED", "sub": "Every service health-checked"},
]

PLATFORMS = {
    # YouTube: bottom ~240 px and right ~150 px are UI; default window clears it.
    "youtube": {"window": [0, 600, 1080, 1080],
                "end": {"title": "FactoryOS", "text": "*Subscribe* for more",
                        "sub": "Proto Vision Lab", "link": LINK}},
    # TikTok / Reels: caption + music strip cover the bottom ~400 px, so the
    # footage window stops at 1520.
    "tiktok": {"window": [0, 600, 1080, 920],
               "end": {"title": "FactoryOS", "text": "*Follow* for more",
                       "sub": "Proto Vision Lab", "link": "Link in bio"}},
    "reels": {"window": [0, 600, 1080, 920],
              "end": {"title": "FactoryOS", "text": "*Follow* for more builds",
                      "sub": "Proto Vision Lab", "link": "Link in bio"}},
}

for name, p in PLATFORMS.items():
    spec = {"slug": f"factoryos-{name}-short", "recordings": "recordings-mobile", "window": p["window"], "music": MUSIC,
            "music_volume": 0.6, "beats": BEATS, "end": {"dur": 3.5, **p["end"]}}
    out = DEMO / f"short.{name}.json"
    out.write_text(json.dumps(spec, indent=2, ensure_ascii=False) + "\n")
    print("wrote", out)
