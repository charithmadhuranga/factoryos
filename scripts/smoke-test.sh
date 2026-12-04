#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

./scripts/check-config.sh
docker compose up -d --wait --wait-timeout 120
./scripts/migrate.sh

landing_page=$(curl --fail --silent --show-error http://127.0.0.1:"${HTTP_PORT:-8080}"/)
printf '%s' "$landing_page" | grep -q "FactoryOS infrastructure is running"

status=$(curl --silent --output /dev/null --write-out '%{http_code}' \
    http://127.0.0.1:"${HTTP_PORT:-8080}"/healthz)
[ "$status" = "200" ] || {
    echo "Nginx health endpoint returned HTTP $status." >&2
    exit 1
}

docker compose exec -T mosquitto sh -ec '
    mosquitto_pub -h 127.0.0.1 -u factoryos_app -P "$MQTT_APP_PASSWORD" \
        -t factory/system/healthcheck -m smoke -q 1

    set +e
    mosquitto_sub -h 127.0.0.1 -u factoryos_app -P "$MQTT_APP_PASSWORD" \
        -t factory/telemetry/M001 -C 1 -W 3 >/tmp/acl-allowed 2>/dev/null &
    subscriber=$!
    set -e
    sleep 1
    mosquitto_pub -h 127.0.0.1 -u edgex_normalizer -P "$MQTT_EDGEX_NORMALIZER_PASSWORD" \
        -t factory/telemetry/M001 -m allowed -q 1
    set +e
    wait "$subscriber"
    allowed_result=$?
    set -e
    if [ "$allowed_result" -ne 0 ]; then
        echo "Allowed EdgeX-to-application telemetry was not delivered." >&2
        exit 1
    fi

    set +e
    mosquitto_sub -h 127.0.0.1 -u factoryos_app -P "$MQTT_APP_PASSWORD" \
        -t factory/telemetry/M001 -C 1 -W 3 >/tmp/acl-check 2>/dev/null &
    subscriber=$!
    set -e
    sleep 1
    mosquitto_pub -h 127.0.0.1 -u factoryos_simulator -P "$MQTT_SIMULATOR_PASSWORD" \
        -t factory/simulator/machine/M001/telemetry -m allowed -q 1
    set +e
    mosquitto_pub -h 127.0.0.1 -u factoryos_simulator -P "$MQTT_SIMULATOR_PASSWORD" \
        -t factory/telemetry/M001 -m forbidden -q 1 >/tmp/acl-publish 2>&1
    publish_status=$?
    set -e
    wait "$subscriber" || true
    if [ -s /tmp/acl-check ]; then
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
    http://127.0.0.1:1880/)
[ "$editor_status" = "401" ] || {
    echo "Expected Node-RED editor to require authentication (HTTP 401), got $editor_status." >&2
    exit 1
}

echo "Infrastructure smoke tests passed. Containers remain running; stop with: docker compose down"
