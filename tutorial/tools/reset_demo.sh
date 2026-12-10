#!/usr/bin/env bash
# Put the running stack in a known state before recording takes:
# normal profile, demo rules disabled, every machine RUNNING.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
python3 scripts/demo.py reset
