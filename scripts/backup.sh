#!/bin/sh
# Online logical backup of the FactoryOS database (TimescaleDB-aware pg_dump).
# Usage: scripts/backup.sh [output-dir]      (default: ./backups)
set -eu

cd "$(dirname "$0")/.."
out_dir=${1:-backups}
mkdir -p "$out_dir"
chmod 700 "$out_dir"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="$out_dir/factoryos-$stamp.dump"

docker compose exec -T timescaledb sh -ec \
    'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --compress=6 --no-owner' > "$file.partial"
mv "$file.partial" "$file"
chmod 600 "$file"
( cd "$out_dir" && sha256sum "$(basename "$file")" > "$(basename "$file").sha256" )
size=$(du -h "$file" | cut -f1)
echo "Backup written: $file ($size)"
echo "Restore with: make restore BACKUP=$file"
