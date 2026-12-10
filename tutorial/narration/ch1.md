# ch1

Let's start with the architecture, because every feature follows the same path.

A simulator publishes raw sensor readings over MQTT, one topic per machine.

EdgeX Foundry ingests those readings as devices, and a normalizer republishes them in one versioned contract.

Node-RED is the application layer. It validates every message, stores it in TimescaleDB, evaluates alarms and runs automation.

Finally an Nginx gateway serves the dashboard and the API, and pushes live updates to the browser with server sent events.

The browser never talks to MQTT or to the database. Every read and every write goes through an authenticated API.

Commands travel the other way. The API publishes a command, the machine acknowledges it, and later reports the real result.

That difference matters. An acknowledgement only means the command was received. FactoryOS waits for the actual result before it calls anything done.

Because MQTT delivers at least once, every message carries an ID, and ingestion is idempotent. Duplicates are simply ignored.

In the next three chapters, we open each of these layers in turn: the contracts and the simulator, the EdgeX pipeline, and Node-RED with TimescaleDB.
