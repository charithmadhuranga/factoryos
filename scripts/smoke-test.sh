#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

./scripts/check-config.sh
docker compose up -d --wait --wait-timeout 300

base=http://127.0.0.1:"${HTTP_PORT:-8080}"
landing_page=$(curl --fail --silent --show-error "$base"/)
printf '%s' "$landing_page" | grep -q "FactoryOS — Simulation console"

# Application API through Nginx: liveness is public, everything else needs a session.
curl --fail --silent --show-error "$base"/api/v1/health/live >/dev/null
api_status=$(curl --silent --output /dev/null --write-out '%{http_code}' "$base"/api/v1/overview)
[ "$api_status" = "401" ] || {
    echo "Expected unauthenticated API request to return 401, got $api_status." >&2
    exit 1
}
headers=$(curl --silent --head "$base"/)
printf '%s' "$headers" | grep -qi "content-security-policy: default-src 'self'" || {
    echo "Dashboard is missing its Content-Security-Policy header." >&2
    exit 1
}

status=$(curl --silent --output /dev/null --write-out '%{http_code}' \
    http://127.0.0.1:"${HTTP_PORT:-8080}"/healthz)
[ "$status" = "200" ] || {
    echo "Nginx health endpoint returned HTTP $status." >&2
    exit 1
}

docker compose exec -T mosquitto sh -ec '
    mosquitto_pub -h 127.0.0.1 -u factoryos_app -P "$MQTT_APP_PASSWORD" \
        -t factory/system/healthcheck -m smoke -q 1

    # Live normalized telemetry also flows on this topic, so each probe carries a
    # unique marker and the subscriber output is searched for it.
    marker="smoke-acl-$$-$(date +%s)"

    set +e
    mosquitto_sub -h 127.0.0.1 -u factoryos_app -P "$MQTT_APP_PASSWORD" \
        -t factory/telemetry/M001 -W 3 >/tmp/acl-allowed 2>/dev/null &
    subscriber=$!
    set -e
    sleep 1
    mosquitto_pub -h 127.0.0.1 -u edgex_normalizer -P "$MQTT_EDGEX_NORMALIZER_PASSWORD" \
        -t factory/telemetry/M001 -m "$marker-allowed" -q 1
    set +e
    wait "$subscriber"
    set -e
    if ! grep -q "$marker-allowed" /tmp/acl-allowed; then
        echo "Allowed EdgeX-to-application telemetry was not delivered." >&2
        exit 1
    fi

    set +e
    mosquitto_sub -h 127.0.0.1 -u factoryos_app -P "$MQTT_APP_PASSWORD" \
        -t factory/telemetry/M001 -W 3 >/tmp/acl-check 2>/dev/null &
    subscriber=$!
    set -e
    sleep 1
    mosquitto_pub -h 127.0.0.1 -u factoryos_simulator -P "$MQTT_SIMULATOR_PASSWORD" \
        -t factory/simulator/machine/M001/telemetry -m allowed -q 1
    set +e
    mosquitto_pub -h 127.0.0.1 -u factoryos_simulator -P "$MQTT_SIMULATOR_PASSWORD" \
        -t factory/telemetry/M001 -m "$marker-forbidden" -q 1 >/tmp/acl-publish 2>&1
    publish_status=$?
    set -e
    wait "$subscriber" || true
    if grep -q "$marker-forbidden" /tmp/acl-check; then
        echo "Simulator client unexpectedly published to normalized telemetry." >&2
        exit 1
    fi
    if [ "$publish_status" -ne 0 ] &&
        ! grep -Eiq "not authori[sz]ed|not permitted|not allowed" /tmp/acl-publish; then
        echo "Simulator publish failed for a reason other than the expected ACL denial." >&2
        exit 1
    fi
    rm -f /tmp/acl-allowed /tmp/acl-check /tmp/acl-publish
'

editor_status=$(curl --silent --output /dev/null --write-out '%{http_code}' \
    http://127.0.0.1:"${NODERED_PORT:-1880}"/flows)
[ "$editor_status" = "401" ] || {
    echo "Expected Node-RED editor to require authentication (HTTP 401), got $editor_status." >&2
    exit 1
}

# Nginx serves the dashboard for unknown paths; it must never proxy the editor's admin API.
curl --silent "$base"/flows | grep -q "FactoryOS — Simulation console" || {
    echo "Nginx must not expose the Node-RED editor API." >&2
    exit 1
}

echo "Smoke tests passed. Containers remain running; stop with: docker compose down"
