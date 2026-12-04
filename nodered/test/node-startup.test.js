"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// Replace the shared runtime with a controllable one before loading the nodes.
const runtimePath = require.resolve(path.join(__dirname, "..", "lib", "runtime"));
let startRuntime;
require.cache[runtimePath] = {
    id: runtimePath,
    filename: runtimePath,
    loaded: true,
    exports: { runtime: { start: () => startRuntime() }, housekeeping: async () => ({}) },
};
const register = require(path.join(__dirname, "..", "nodes", "factoryos.js"));

function loadNodes() {
    const types = {};
    const RED = {
        nodes: {
            createNode(node) {
                node.listeners = { input: [], close: [] };
                node.statuses = [];
                node.on = (event, listener) => { (node.listeners[event] ||= []).push(listener); return node; };
                node.status = (status) => node.statuses.push(status);
            },
            registerType: (name, ctor) => { types[name] = ctor; },
        },
    };
    register(RED);
    return types;
}

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const input = (node, msg) => new Promise((resolve) => {
    for (const listener of node.listeners.input) listener(msg, () => {}, resolve);
});

test("MQTT status that arrives before the runtime is ready is replayed to the health monitor", async () => {
    const start = deferred();
    startRuntime = () => start.promise;
    const types = loadNodes();
    const node = {};
    types["fos-health"].call(node, {});

    const seen = [];
    const connected = { status: { fill: "green", shape: "dot", text: "node-red:common.status.connected", source: { type: "mqtt in" } } };
    const handled = input(node, connected);

    start.resolve({ health: { onMqttStatus: (status) => seen.push(status) } });
    const error = await handled;

    assert.equal(error, undefined);
    assert.deepEqual(seen, [connected.status]);
    assert.equal(node.listeners.input.length, 1, "the handler's input listener is dispatched, not registered twice");

    // After start-up, messages go straight to the handler.
    await input(node, { status: { fill: "red", text: "disconnected", source: { type: "mqtt out" } } });
    assert.equal(seen.length, 2);
});

test("buffered messages complete with the start-up error instead of hanging", async () => {
    const start = deferred();
    startRuntime = () => start.promise;
    const types = loadNodes();
    const node = {};
    types["fos-health"].call(node, {});

    const handled = input(node, { topic: "health_check" });
    const failure = Object.assign(new Error("db down"), { code: "ECONNREFUSED" });
    start.reject(failure);
    await flush();

    assert.equal(await handled, failure);
    assert.match(node.statuses.at(-1).text, /start failed: ECONNREFUSED/);
    assert.equal(await input(node, { topic: "health_check" }), failure);
});
