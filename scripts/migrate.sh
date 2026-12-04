#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
    echo "Missing .env. Run: python3 scripts/bootstrap-env.py" >&2
    exit 1
fi

docker compose exec -T timescaledb sh -ec \
    'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE TABLE IF NOT EXISTS public.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"'

for migration in database/migrations/[0-9][0-9][0-9]_*.sql; do
    [ -f "$migration" ] || continue
    version=$(basename "$migration")

    case "$version" in
        *[!A-Za-z0-9_.-]*)
            echo "Unsafe migration filename: $version" >&2
            exit 1
            ;;
    esac

    applied=$(
        printf "SELECT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '%s');\n" "$version" |
            docker compose exec -T timescaledb sh -ec \
                'psql -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    )
    if [ "$applied" = "t" ]; then
        echo "Already applied: $version"
        continue
    fi

    {
        cat "$migration"
        printf "\nINSERT INTO public.schema_migrations (version) VALUES ('%s');\n" "$version"
    } | docker compose exec -T timescaledb sh -ec \
        'psql -v ON_ERROR_STOP=1 --single-transaction -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    echo "Applied: $version"
done
