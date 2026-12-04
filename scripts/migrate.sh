#!/bin/sh
# Applies database migrations through the one-shot db-migrate service.
set -eu

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
    echo "Missing .env. Run: make bootstrap" >&2
    exit 1
fi

docker compose up -d --wait timescaledb
docker compose run --rm --no-deps db-migrate
