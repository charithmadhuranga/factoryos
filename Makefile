.DEFAULT_GOAL := help
.SHELLFLAGS := -eu -c

MOSQUITTO_TEST_IMAGE ?= eclipse-mosquitto:2.0.21

.PHONY: help bootstrap config build up down migrate smoke test test-mqtt \
	test-simulator-mqtt test-edgex-bridge integration

help:
	@printf '%s\n' \
		'FactoryOS targets:' \
		'  make bootstrap             Generate private local development secrets' \
		'  make config                Validate Compose configuration (.env required)' \
		'  make build                 Build local simulator and EdgeX bridge images' \
		'  make up                    Start the Compose stack and wait for readiness' \
		'  make down                  Stop the stack without deleting persistent data' \
		'  make migrate               Apply database migrations' \
		'  make smoke                 Start stack and run infrastructure smoke checks' \
		'  make test                  Run unit, contract, and configuration tests' \
		'  make test-mqtt             Run broker authentication/ACL integration test' \
		'  make test-simulator-mqtt   Run simulator-to-broker integration test' \
		'  make test-edgex-bridge     Run live EdgeX bridge MQTT integration test' \
		'  make integration           Run the full Compose smoke integration test'

bootstrap:
	python3 scripts/bootstrap-env.py

config:
	./scripts/check-config.sh

build:
	docker compose build

up: config
	docker compose up -d --wait

down:
	docker compose down

migrate:
	./scripts/migrate.sh

smoke:
	./scripts/smoke-test.sh

test:
	./scripts/run-tests.sh

test-mqtt:
	FACTORYOS_RUN_MQTT_INTEGRATION=1 MOSQUITTO_TEST_IMAGE="$(MOSQUITTO_TEST_IMAGE)" \
		./scripts/run-tests.sh tests/test_mosquitto_integration.py

test-simulator-mqtt:
	FACTORYOS_RUN_SIMULATOR_INTEGRATION=1 MOSQUITTO_TEST_IMAGE="$(MOSQUITTO_TEST_IMAGE)" \
		./scripts/run-tests.sh tests/test_simulator_mqtt_integration.py

test-edgex-bridge:
	FACTORYOS_RUN_EDGEX_BRIDGE_INTEGRATION=1 MOSQUITTO_TEST_IMAGE="$(MOSQUITTO_TEST_IMAGE)" \
		./scripts/run-tests.sh tests/test_edgex_bridge_mqtt_integration.py

integration:
	FACTORYOS_RUN_INTEGRATION=1 ./scripts/run-tests.sh
