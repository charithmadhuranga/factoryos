.DEFAULT_GOAL := help
.SHELLFLAGS := -eu -c

MOSQUITTO_TEST_IMAGE ?= eclipse-mosquitto:2.0.21
SCENARIO ?= status
SERVICE ?=
PROD := docker compose -f compose.yaml -f compose.prod.yaml
ESP32_COMPOSE := COMPOSE_PROFILES=simulator docker compose -f compose.yaml -f compose.esp32.yaml
ESP32_DIR := examples/esp32-factoryos-node
PIO ?= pio
PYTHON := $(shell test -x .venv/bin/python && echo .venv/bin/python || echo python3)
ESP32_SERIAL_PORT ?= $(or $(shell sed -n 's/^ESP32_SERIAL_PORT=//p' .env 2>/dev/null),/dev/ttyUSB0)
ESP32_MQTT_PORT ?= $(or $(shell sed -n 's/^ESP32_MQTT_PORT=//p' .env 2>/dev/null),1884)
HTTP_PORT ?= $(shell sed -n 's/^HTTP_PORT=//p' .env 2>/dev/null || true)
DASHBOARD_URL := http://127.0.0.1:$(or $(HTTP_PORT),8080)

.PHONY: help bootstrap bootstrap-upgrade credentials config build up down restart status logs migrate \
	demo demo-list demo-scenario demo-tour demo-reset demo-stop-simulator demo-start-simulator \
	screenshots backup restore clean test test-node test-all flows flows-check smoke e2e sql-check prod-config prod-up \
	test-mqtt test-simulator-mqtt test-edgex-bridge integration \
	esp32-config esp32-build esp32-upload esp32-monitor esp32-run esp32-test \
	esp32-stack-up esp32-stack-down esp32-demo esp32-erase esp32-log-snapshot

help:
	@printf '%s\n' \
		'FactoryOS' \
		'' \
		'Demo (simulated factory):' \
		'  make demo                    Build and start everything with the simulator, then print the logins' \
		'  make demo-tour               Run the guided scenario tour against the running stack' \
		'  make demo-scenario SCENARIO=overheating   Run one scenario (see: make demo-list)' \
		'  make demo-reset              Back to normal profile, restart stopped machines' \
		'  make credentials             Show the generated local dashboard/editor logins' \
		'  make screenshots             Capture dashboard and Node-RED screenshots into docs/screenshots' \
		'' \
		'ESP32 device simulator (examples/esp32-factoryos-node; set ESP32_WIFI_* in .env):' \
		'  make esp32-demo              Start the stack for the ESP32, flash it, and follow its serial log' \
		'  make esp32-stack-up          Start the stack with the device listener; ESP32_MACHINES move to the ESP32' \
		'  make esp32-upload            Build and flash the firmware (ESP32_SERIAL_PORT, default /dev/ttyUSB0)' \
		'  make esp32-run               Flash, then follow the serial log' \
		'  make esp32-monitor           Follow the serial log (keys: e = local E-stop, s = status)' \
		'  make esp32-build             Compile only (no board needed)' \
		'  make esp32-test              Host unit tests and contract checks for the firmware' \
		'  make esp32-stack-down        Hand the machines back to the bundled simulator' \
		'  make esp32-erase CONFIRM=yes Erase the board (firmware and saved machine state)' \
		'  make esp32-log-snapshot      Render the board'"'"'s real serial log to docs/screenshots/esp32-serial-log.svg' \
		'' \
		'Operate:' \
		'  make bootstrap               Generate a private .env with unique secrets' \
		'  make bootstrap-upgrade       Add settings introduced since .env was created' \
		'  make up | down | restart     Start / stop (data kept) / restart the stack' \
		'  make status                  Service state and application health' \
		'  make logs [SERVICE=nodered]  Follow logs' \
		'  make migrate                 Apply database migrations' \
		'  make backup                  Database backup into ./backups' \
		'  make restore BACKUP=file CONFIRM=yes   Replace the database from a backup' \
		'  make prod-config | prod-up   Validate / start with the TLS production overlay' \
		'' \
		'Test:' \
		'  make test                    Python unit, contract, and configuration tests' \
		'  make test-node               Node-RED application tests and flow check' \
		'  make test-all                Both of the above' \
		'  make smoke                   Start the stack and run smoke checks' \
		'  make e2e                     End-to-end API tests against the running stack' \
		'  make sql-check               Type-check all runtime SQL against the live schema' \
		'  make integration             Full Compose integration test' \
		'  make test-mqtt | test-simulator-mqtt | test-edgex-bridge   Focused broker tests'

# ---------------------------------------------------------------- setup
.env:
	python3 scripts/bootstrap-env.py

bootstrap:
	python3 scripts/bootstrap-env.py

bootstrap-upgrade:
	python3 scripts/bootstrap-env.py --upgrade

credentials:
	@test -f .demo-credentials || python3 scripts/bootstrap-env.py --upgrade >/dev/null
	@cat .demo-credentials

config:
	./scripts/check-config.sh

prod-config:
	$(PROD) config --quiet && echo "Production overlay is valid."

# ---------------------------------------------------------------- run
build: .env
	docker compose build

up: .env config
	docker compose up -d --wait --wait-timeout 300

prod-up: .env
	$(PROD) up -d --wait --wait-timeout 300

down:
	docker compose down

restart:
	docker compose restart $(SERVICE)

status:
	@docker compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Health}}'
	@printf '\nApplication: '
	@curl -fsS $(DASHBOARD_URL)/api/v1/health/ready || echo "not ready"
	@echo

logs:
	docker compose logs -f --tail=200 $(SERVICE)

migrate:
	./scripts/migrate.sh

# ---------------------------------------------------------------- demo
demo: .env
	python3 scripts/bootstrap-env.py --upgrade
	COMPOSE_PROFILES=simulator docker compose build
	COMPOSE_PROFILES=simulator docker compose up -d --wait --wait-timeout 300
	@python3 scripts/demo.py status || true
	@printf '\n\033[1mFactoryOS is running (simulation).\033[0m\n'
	@printf '  Dashboard:        %s\n' "$(DASHBOARD_URL)"
	@printf '  Node-RED editor:  http://127.0.0.1:%s  (loopback only)\n\n' "$$(sed -n 's/^NODERED_PORT=//p' .env | grep . || echo 1880)"
	@cat .demo-credentials
	@printf '\nNext: make demo-tour   or   make demo-scenario SCENARIO=overheating\n'

demo-list:
	@python3 scripts/demo.py list

demo-scenario:
	python3 scripts/demo.py $(SCENARIO)

demo-tour:
	python3 scripts/demo.py tour

demo-reset:
	python3 scripts/demo.py reset

demo-stop-simulator:
	docker compose stop simulator

demo-start-simulator:
	COMPOSE_PROFILES=simulator docker compose up -d --wait simulator

screenshots:
	FACTORYOS_SCREENSHOT_ESP32=$$(docker compose ps mosquitto --format '{{.Ports}}' | grep -q 1884 && echo 1 || echo 0) \
		node scripts/screenshots.mjs

# ---------------------------------------------------------------- ESP32 device simulator
# The ESP32 simulates ESP32_MACHINES (default M001) over MQTT; the bundled
# simulator keeps the other machines. Simulation only: no equipment is controlled.

esp32-config:
	@$(PYTHON) $(ESP32_DIR)/scripts/generate_config.py

esp32-build: esp32-config
	cd $(ESP32_DIR) && $(PIO) run -e esp32dev

esp32-upload:
	@$(PYTHON) $(ESP32_DIR)/scripts/generate_config.py --require-wifi
	@test -e "$(ESP32_SERIAL_PORT)" || { echo "No board at $(ESP32_SERIAL_PORT). Connect the ESP32 or set ESP32_SERIAL_PORT."; exit 1; }
	cd $(ESP32_DIR) && $(PIO) run -e esp32dev -t upload --upload-port "$(ESP32_SERIAL_PORT)"

esp32-monitor:
	cd $(ESP32_DIR) && $(PIO) device monitor -p "$(ESP32_SERIAL_PORT)" -b 115200 --filter esp32_exception_decoder

esp32-run: esp32-upload esp32-monitor

esp32-erase:
	@test "$(CONFIRM)" = "yes" || { echo "Erases the ESP32 flash (firmware and saved machine state). Re-run: make esp32-erase CONFIRM=yes"; exit 1; }
	cd $(ESP32_DIR) && $(PIO) run -e esp32dev -t erase --upload-port "$(ESP32_SERIAL_PORT)"

esp32-test:
	cd $(ESP32_DIR) && $(PIO) test -e native
	FACTORYOS_RUN_ESP32_TESTS=1 ./scripts/run-tests.sh tests/test_esp32_device.py

esp32-stack-up: .env
	python3 scripts/bootstrap-env.py --upgrade
	$(ESP32_COMPOSE) build
	$(ESP32_COMPOSE) up -d --wait --wait-timeout 300
	@$(PYTHON) $(ESP32_DIR)/scripts/generate_config.py
	@printf '\n\033[1mFactoryOS is running with the ESP32 device listener.\033[0m\n'
	@printf '  Machines simulated by the ESP32: %s\n' "$$(sed -n 's/^ESP32_MACHINES=//p' .env | grep . || echo M001)"
	@printf '  Device MQTT listener:            port %s on this host (account factoryos_device)\n' "$(ESP32_MQTT_PORT)"
	@printf '  Dashboard:                       %s\n' "$(DASHBOARD_URL)"
	@printf 'Until the ESP32 connects, its machines show as stale. Hand them back with: make esp32-stack-down\n'

esp32-stack-down:
	COMPOSE_PROFILES=simulator docker compose up -d --wait --wait-timeout 300
	@echo "Device listener closed; the bundled simulator covers every machine again."

esp32-demo: esp32-stack-up esp32-upload esp32-monitor

# Real serial log of a board restart (boot → Wi-Fi → NTP → MQTT) and a simulated
# local E-stop, rendered to an SVG for the docs. Wi-Fi name and MAC are masked.
PIO_PYTHON ?= $(HOME)/.platformio/penv/bin/python
esp32-log-snapshot:
	$(PIO_PYTHON) $(ESP32_DIR)/scripts/serial_snapshot.py --port "$(ESP32_SERIAL_PORT)" \
		--out docs/screenshots/esp32-serial-log.svg --reset --seconds 40 --send e@24 --send s@36

# ---------------------------------------------------------------- data
backup:
	./scripts/backup.sh

restore:
	@test -n "$(BACKUP)" || { echo "Usage: make restore BACKUP=backups/factoryos-<stamp>.dump CONFIRM=yes"; exit 1; }
	CONFIRM=$(CONFIRM) ./scripts/restore.sh "$(BACKUP)"

clean:
	@test "$(CONFIRM)" = "yes" || { echo "Deletes all containers AND data volumes. Re-run: make clean CONFIRM=yes"; exit 1; }
	docker compose --profile simulator down -v --remove-orphans

# ---------------------------------------------------------------- tests
test:
	./scripts/run-tests.sh

test-node:
	cd nodered && npm test
	cd nodered && node scripts/generate-flows.js --check

test-all: test test-node

flows:
	cd nodered && node scripts/generate-flows.js

flows-check:
	cd nodered && node scripts/generate-flows.js --check

smoke:
	./scripts/smoke-test.sh

# Type-checks every runtime SQL statement against the migrated schema (PREPARE only, no execution).
sql-check:
	@node scripts/sql-check.js | docker compose exec -T timescaledb \
		sh -c 'psql -q -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"' 2>&1 | \
		awk '/^checking /{label=$$0; sub(/^checking /, "", label); next} \
		     /ERROR/{print label ": " $$0; failed=1} END{if (failed) exit 1; print "All runtime SQL statements prepare cleanly."}'

e2e:
	FACTORYOS_RUN_E2E=1 ./scripts/run-tests.sh tests/test_e2e_api.py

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
