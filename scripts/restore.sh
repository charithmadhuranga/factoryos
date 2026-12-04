#!/bin/sh
# Restores a backup made by scripts/backup.sh into the FactoryOS database.
# DESTRUCTIVE: replaces the current database. Requires CONFIRM=yes.
# Usage: CONFIRM=yes scripts/restore.sh backups/factoryos-<stamp>.dump
set -eu

cd "$(dirname "$0")/.."
file=${1:?Usage: CONFIRM=yes scripts/restore.sh <backup.dump>}
[ -f "$file" ] || { echo "Backup not found: $file" >&2; exit 1; }
if [ -f "$file.sha256" ]; then
    ( cd "$(dirname "$file")" && sha256sum -c "$(basename "$file").sha256" >/dev/null ) || {
        echo "Checksum mismatch for $file; refusing to restore." >&2
        exit 1
    }
fi
if [ "${CONFIRM:-}" != "yes" ]; then
    echo "This replaces the current FactoryOS database with $file." >&2
    echo "Re-run with CONFIRM=yes to proceed." >&2
    exit 1
fi

echo "Stopping the application so nothing writes during the restore…"
docker compose stop nodered >/dev/null
docker compose up -d --wait timescaledb >/dev/null

docker compose exec -T timescaledb sh -ec '
    psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -q <<SQL
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '"'"'$POSTGRES_DB'"'"' AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS "$POSTGRES_DB";
CREATE DATABASE "$POSTGRES_DB";
SQL
    psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -q -c "CREATE EXTENSION IF NOT EXISTS timescaledb" -c "SELECT timescaledb_pre_restore()" >/dev/null
'
docker compose exec -T timescaledb sh -ec \
    'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < "$file"
docker compose exec -T timescaledb sh -ec \
    'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -q -c "SELECT timescaledb_post_restore()" >/dev/null'

echo "Re-applying migrations and the application role password…"
docker compose run --rm --no-deps db-migrate
docker compose up -d --wait nodered
echo "Restore complete from $file."
