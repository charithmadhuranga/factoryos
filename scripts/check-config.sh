#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
    echo "Missing .env. Run: python3 scripts/bootstrap-env.py" >&2
    exit 1
fi

docker compose config --quiet
echo "Compose configuration is valid."
