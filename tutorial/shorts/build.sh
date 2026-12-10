#!/usr/bin/env bash
# Rebuild the YouTube Short, TikTok and Instagram Reel from the dashboard's
# MOBILE take (tutorial/demo/recordings-mobile), plus the shared cover.
# To re-record that take (stack running, esp32_console.py holding the board):
#   node demo/recorder/record.mjs demo --spec demo.mobile.json \
#        --shots shots.mobile.mjs --out recordings-mobile
#   tools/reset_demo.sh      # the alarms shot leaves the overheating profile on
#   bash tutorial/shorts/build.sh
# Beats, focus boxes and end cards live in make_specs.py; short_build.py reads
# the generated specs from tutorial/demo/short.<platform>.json.
set -euo pipefail
cd "$(dirname "$0")/.."
.venv/bin/python shorts/make_specs.py
node shorts/cover/render.mjs
for n in youtube tiktok reels; do
  .venv/bin/python demo/video/short_build.py all --spec "short.$n.json"
  mkdir -p "shorts/$n"
  cp "demo/final/factoryos-$n-short.mp4" "shorts/$n/"
  cp shorts/cover/cover.png "shorts/$n/factoryos-$n-cover.png"
done
