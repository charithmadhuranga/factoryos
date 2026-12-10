#!/bin/sh
set -eu

: "${MQTT_SIMULATOR_PASSWORD:?MQTT_SIMULATOR_PASSWORD is required}"
: "${MQTT_EDGEX_INGRESS_PASSWORD:?MQTT_EDGEX_INGRESS_PASSWORD is required}"
: "${MQTT_EDGEX_DEVICE_PASSWORD:?MQTT_EDGEX_DEVICE_PASSWORD is required}"
: "${MQTT_EDGEX_EXPORT_PASSWORD:?MQTT_EDGEX_EXPORT_PASSWORD is required}"
: "${MQTT_EDGEX_NORMALIZER_PASSWORD:?MQTT_EDGEX_NORMALIZER_PASSWORD is required}"
: "${MQTT_APP_PASSWORD:?MQTT_APP_PASSWORD is required}"

umask 077
password_file=/mosquitto/data/passwords
temporary_file="${password_file}.new"
rm -f "$temporary_file"

write_password() {
    username=$1
    password=$2
    if [ ! -e "$temporary_file" ]; then
        mosquitto_passwd -c -b "$temporary_file" "$username" "$password"
    else
        mosquitto_passwd -b "$temporary_file" "$username" "$password"
    fi
}

write_password factoryos_simulator "$MQTT_SIMULATOR_PASSWORD"
write_password edgex_ingress "$MQTT_EDGEX_INGRESS_PASSWORD"
write_password edgex_device_mqtt "$MQTT_EDGEX_DEVICE_PASSWORD"
write_password edgex_export "$MQTT_EDGEX_EXPORT_PASSWORD"
write_password edgex_normalizer "$MQTT_EDGEX_NORMALIZER_PASSWORD"
write_password factoryos_app "$MQTT_APP_PASSWORD"
if [ "$(id -u)" -eq 0 ]; then
    chown mosquitto:mosquitto "$temporary_file"
fi
chmod 600 "$temporary_file"
mv "$temporary_file" "$password_file"

# Optional device listener (compose.esp32.yaml). Its password file holds only the
# external device account, so LAN clients cannot use any internal credential.
config_file=/mosquitto/config/mosquitto.conf
if [ "${MQTT_DEVICE_LISTENER:-false}" = "true" ]; then
    : "${MQTT_DEVICE_PASSWORD:?MQTT_DEVICE_PASSWORD is required for the device listener (make bootstrap-upgrade)}"
    device_file=/mosquitto/data/device-passwords
    rm -f "${device_file}.new"
    mosquitto_passwd -c -b "${device_file}.new" factoryos_device "$MQTT_DEVICE_PASSWORD"
    if [ "$(id -u)" -eq 0 ]; then
        chown mosquitto:mosquitto "${device_file}.new"
    fi
    chmod 600 "${device_file}.new"
    mv "${device_file}.new" "$device_file"
    config_file=/mosquitto/config/mosquitto-devices.conf
fi

exec mosquitto -c "$config_file"
