#!/bin/sh
# Applies versioned migrations, then idempotent runtime configuration.
# Runs inside the db-migrate container (TimescaleDB image, psql 16).
set -eu

: "${PGHOST:?PGHOST is required}"
: "${PGUSER:?PGUSER is required}"
: "${PGDATABASE:?PGDATABASE is required}"
: "${PGPASSWORD:?PGPASSWORD is required}"
: "${FACTORYOS_DB_APP_PASSWORD:?FACTORYOS_DB_APP_PASSWORD is required}"

MIGRATIONS_DIR=${MIGRATIONS_DIR:-/migrations}
RETENTION_DAYS=${TELEMETRY_RETENTION_DAYS:-365}
COMPRESS_AFTER_DAYS=${TELEMETRY_COMPRESS_AFTER_DAYS:-7}

case "$RETENTION_DAYS$COMPRESS_AFTER_DAYS" in
    *[!0-9]*|"")
        echo "TELEMETRY_RETENTION_DAYS and TELEMETRY_COMPRESS_AFTER_DAYS must be positive integers." >&2
        exit 1
        ;;
esac
if [ "$RETENTION_DAYS" -le "$COMPRESS_AFTER_DAYS" ]; then
    echo "TELEMETRY_RETENTION_DAYS must be greater than TELEMETRY_COMPRESS_AFTER_DAYS." >&2
    exit 1
fi

attempt=0
until pg_isready -q; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 30 ]; then
        echo "Database did not become ready." >&2
        exit 1
    fi
    sleep 2
done

psql_cmd() {
    psql -v ON_ERROR_STOP=1 -X -q "$@"
}

psql_cmd -c "CREATE TABLE IF NOT EXISTS public.schema_migrations (
    version text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now())"
psql_cmd -c "ALTER TABLE public.schema_migrations ADD COLUMN IF NOT EXISTS checksum text"

for migration in "$MIGRATIONS_DIR"/[0-9][0-9][0-9]_*.sql; do
    [ -f "$migration" ] || continue
    version=$(basename "$migration")
    case "$version" in
        *[!A-Za-z0-9_.-]*)
            echo "Unsafe migration filename: $version" >&2
            exit 1
            ;;
    esac
    checksum=$(sha256sum "$migration" | cut -d' ' -f1)
    recorded=$(psql_cmd -At -v version="$version" <<'SQL'
SELECT coalesce(checksum, 'legacy') FROM public.schema_migrations WHERE version = :'version';
SQL
)
    if [ -n "$recorded" ]; then
        if [ "$recorded" != "legacy" ] && [ "$recorded" != "$checksum" ]; then
            echo "Migration $version changed after it was applied. Add a new migration instead." >&2
            exit 1
        fi
        if [ "$recorded" = "legacy" ]; then
            psql_cmd -v version="$version" -v checksum="$checksum" <<'SQL'
UPDATE public.schema_migrations SET checksum = :'checksum' WHERE version = :'version';
SQL
        fi
        echo "Already applied: $version"
        continue
    fi
    {
        cat "$migration"
        printf "\nINSERT INTO public.schema_migrations (version, checksum) VALUES (:'version', :'checksum');\n"
    } | psql_cmd --single-transaction -v version="$version" -v checksum="$checksum"
    echo "Applied: $version"
done

# Runtime configuration is reapplied on every run so .env changes take effect.
psql_cmd -v retention="$RETENTION_DAYS" -v compress="$COMPRESS_AFTER_DAYS" <<'SQL'
\getenv app_password FACTORYOS_DB_APP_PASSWORD
ALTER ROLE factoryos_app WITH LOGIN PASSWORD :'app_password' CONNECTION LIMIT 40;
SELECT remove_retention_policy('telemetry', if_exists => TRUE);
SELECT add_retention_policy('telemetry', drop_after => make_interval(days => :retention));
SELECT remove_compression_policy('telemetry', if_exists => TRUE);
SELECT add_compression_policy('telemetry', compress_after => make_interval(days => :compress));
UPDATE system_settings SET setting_value = to_jsonb(:retention::int), updated_at = now()
    WHERE setting_key = 'telemetry.retention_days';
UPDATE system_settings SET setting_value = to_jsonb(:compress::int), updated_at = now()
    WHERE setting_key = 'telemetry.compression_after_days';
SQL

echo "Database migrations and runtime policies are current."
