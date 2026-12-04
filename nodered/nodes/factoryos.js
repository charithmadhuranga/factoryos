"use strict";

const path = require("path");

const lib = (name) => require(path.join(__dirname, "..", "lib", name));
const { runtime, housekeeping } = lib("runtime");
const log = lib("log");
const production = lib("production");

// Messages held per node while the shared runtime starts (database, registry, engines).
const MAX_PENDING_BEFORE_READY = 1000;

/**
 * FactoryOS Node-RED nodes. Business logic lives in ../lib so it can be unit
 * tested; these nodes connect it to MQTT wires and expose status in the editor.
 */
module.exports = function register(RED) {
    /**
     * Runs `handler(services)` once the shared runtime has started.
     *
     * Messages can arrive before that (MQTT connects and delivers as soon as
     * flows start, and Node-RED status events fire once). The input listener is
     * therefore registered immediately: early messages are buffered (bounded)
     * and replayed, in order, to the input handlers registered by `handler`.
     */
    function withRuntime(node, handler) {
        node.status({ fill: "yellow", shape: "ring", text: "starting" });
        let inputs = null;
        let startError = null;
        const pending = [];
        const dispatch = (msg, send, done) => {
            if (startError) return done(startError);
            if (inputs.length === 0) return done();
            for (const input of inputs) input(msg, send, done);
        };
        node.on("input", (msg, send, done) => {
            if (inputs || startError) return dispatch(msg, send, done);
            if (pending.length >= MAX_PENDING_BEFORE_READY) {
                log.warn("node.input_dropped_before_ready", { node: node.type, topic: msg.topic });
                return done();
            }
            pending.push([msg, send, done]);
        });
        const replay = () => {
            for (const [msg, send, done] of pending.splice(0)) dispatch(msg, send, done);
        };
        runtime.start(RED).then(
            (services) => {
                const captured = [];
                const on = node.on;
                node.on = function captureInput(event, listener) {
                    if (event === "input") {
                        captured.push(listener);
                        return node;
                    }
                    return on.call(node, event, listener);
                };
                try {
                    handler(services);
                } finally {
                    node.on = on;
                }
                inputs = captured;
                replay();
            },
            (error) => {
                startError = error;
                node.status({ fill: "red", shape: "dot", text: `start failed: ${error.code || error.message}`.slice(0, 60) });
                replay();
            },
        );
    }

    function guarded(node, msg, done, work) {
        Promise.resolve()
            .then(work)
            .then(() => done(), (error) => {
                log.error("node.message_failed", { node: node.type, topic: msg.topic, error });
                done(error);
            });
    }

    // ---- Ingestion ------------------------------------------------------------
    function IngestNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        withRuntime(node, (services) => {
            const refresh = () => {
                const stats = services.ingest.snapshot();
                node.status({ fill: stats.queued ? "yellow" : "green", shape: "dot", text: `ok ${stats.accepted} · dup ${stats.duplicates} · rej ${stats.rejected}${stats.queued ? ` · queued ${stats.queued}` : ""}` });
            };
            const timer = setInterval(refresh, 5000);
            node.on("close", () => clearInterval(timer));
            node.on("input", (msg, send, done) => guarded(node, msg, done, async () => {
                const outcome = await services.ingest.ingest(msg.payload, msg.topic);
                if (outcome.status === "accepted") {
                    services.realtime.broadcast("telemetry", msg.payload);
                    send([{ topic: "telemetry", payload: msg.payload, _event_id: msg.payload.event_id }, null]);
                } else if (outcome.status === "rejected") {
                    send([null, { topic: msg.topic, payload: outcome.reason }]);
                }
            }));
            refresh();
        });
    }
    RED.nodes.registerType("fos-ingest", IngestNode);

    // ---- Alarm engine ---------------------------------------------------------
    function AlarmsNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        withRuntime(node, (services) => {
            runtime.publishers.alarm = (topic, payload) => node.send([{ topic, payload, qos: 1 }, null]);
            runtime.publishers.alarmEvent = (event) => node.send([null, { topic: "alarm_transition", payload: event }]);
            const refresh = () => {
                const stats = services.alarms.stats();
                const critical = stats.bySeverity.CRITICAL;
                node.status({ fill: critical ? "red" : stats.open ? "yellow" : "green", shape: "dot", text: `${stats.open} open (${critical} critical)` });
            };
            const timer = setInterval(refresh, 5000);
            node.on("close", () => {
                clearInterval(timer);
                runtime.publishers.alarm = null;
                runtime.publishers.alarmEvent = null;
            });
            node.on("input", (msg, send, done) => guarded(node, msg, done, async () => {
                if (msg.topic === "telemetry") await services.alarms.onTelemetry(msg.payload);
                else if (msg.topic === "machine_state") await services.alarms.onMachineState({ machine_id: msg.payload.machine_id, machine_state: msg.payload.state, reason: msg.payload.reason });
                else if (msg.topic === "stale_check") {
                    const offline = await services.alarms.checkStale();
                    for (const event of offline) send([null, { topic: "offline", payload: event }]);
                }
            }));
            refresh();
        });
    }
    RED.nodes.registerType("fos-alarms", AlarmsNode);

    // ---- Commands and machine state ------------------------------------------
    function CommandsNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        withRuntime(node, (services) => {
            runtime.publishers.command = (msg) => {
                if (!services.health.mqttConnected) return false;
                node.send([{ topic: msg.topic, payload: msg.payload, qos: 1, retain: false }, null]);
                return true;
            };
            node.status({ fill: "green", shape: "dot", text: "ready" });
            const sweep = setInterval(() => {
                services.commands.sweepTimeouts().catch((error) => log.warn("command.sweep_failed", { error }));
            }, 1000);
            node.on("close", () => {
                clearInterval(sweep);
                runtime.publishers.command = null;
            });
            node.on("input", (msg, send, done) => guarded(node, msg, done, async () => {
                const stateEvent = await services.commands.onStateMessage(msg.topic, msg.payload);
                if (stateEvent) {
                    services.realtime.broadcast("machine", stateEvent);
                    send([null, { topic: "machine_state", payload: stateEvent }]);
                    node.status({ fill: "green", shape: "dot", text: `${stateEvent.machine_id} → ${stateEvent.state}` });
                }
            }));
        });
    }
    RED.nodes.registerType("fos-commands", CommandsNode);

    // ---- Automation -----------------------------------------------------------
    function AutomationNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        withRuntime(node, (services) => {
            const refresh = () => {
                const stats = services.automation.stats();
                node.status({ fill: "green", shape: "dot", text: `${stats.enabled_rules} rules · ran ${stats.executed} · skipped ${stats.skipped}` });
            };
            const timer = setInterval(refresh, 5000);
            node.on("close", () => clearInterval(timer));
            node.on("input", (msg, send, done) => guarded(node, msg, done, async () => {
                if (["telemetry", "machine_state", "alarm_transition", "offline"].includes(msg.topic)) {
                    services.automation.onEvent(msg.topic, msg.payload);
                }
            }));
            refresh();
        });
    }
    RED.nodes.registerType("fos-automation", AutomationNode);

    // ---- Health ---------------------------------------------------------------
    function HealthNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        withRuntime(node, (services) => {
            node.on("input", (msg, send, done) => guarded(node, msg, done, async () => {
                if (msg.status && msg.status.source && /mqtt/.test(msg.status.source.type || "")) {
                    services.health.onMqttStatus(msg.status);
                    return;
                }
                if (typeof msg.topic === "string" && msg.topic.startsWith("factory/system/heartbeat/")) {
                    services.health.onHeartbeat(msg.topic, msg.payload);
                    return;
                }
                if (msg.topic === "health_check") {
                    const snapshot = await services.health.check();
                    const unhealthy = snapshot.filter((component) => component.status !== "HEALTHY").length;
                    node.status({ fill: unhealthy ? "yellow" : "green", shape: "dot", text: unhealthy ? `${unhealthy} component(s) not healthy` : "all healthy" });
                    send({ topic: "factory/system/health/nodered", payload: services.health.mqttSnapshot(), qos: 1 });
                }
            }));
            node.status({ fill: "grey", shape: "ring", text: "waiting for first check" });
        });
    }
    RED.nodes.registerType("fos-health", HealthNode);

    // ---- API / dashboard backend ----------------------------------------------
    function ApiNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        withRuntime(node, (services) => {
            const refresh = () => node.status({ fill: "green", shape: "dot", text: `/api/v1 · ${services.realtime.count()} live client(s)` });
            const timer = setInterval(refresh, 5000);
            node.on("close", () => clearInterval(timer));
            refresh();
        });
    }
    RED.nodes.registerType("fos-api", ApiNode);

    // ---- Scheduled jobs -------------------------------------------------------
    function JobsNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        withRuntime(node, () => {
            node.status({ fill: "grey", shape: "ring", text: "idle" });
            node.on("input", (msg, send, done) => guarded(node, msg, done, async () => {
                if (msg.topic === "production") {
                    const count = await production.aggregate();
                    node.status({ fill: "green", shape: "dot", text: `production: ${count} period(s) at ${new Date().toISOString().slice(11, 16)}Z` });
                } else if (msg.topic === "housekeeping") {
                    const result = await housekeeping();
                    node.status({ fill: "green", shape: "dot", text: `housekeeping: ${result.sessions} sessions, ${result.ingested_events} dedupe rows` });
                }
            }));
        });
    }
    RED.nodes.registerType("fos-jobs", JobsNode);
};
