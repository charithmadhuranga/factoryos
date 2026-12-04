"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const db = require("../lib/db");
const { AlarmEngine } = require("../lib/alarms");

const poolTimeout = () => new Error("timeout exceeded when trying to connect");
const noSleep = async () => {};

test("withRetry retries connection failures with bounded backoff, then succeeds", async () => {
    let calls = 0;
    const delays = [];
    const result = await db.withRetry(async () => {
        calls += 1;
        if (calls < 3) throw poolTimeout();
        return "stored";
    }, { sleep: noSleep, onRetry: (_error, _attempt, delay) => delays.push(delay) });

    assert.equal(result, "stored");
    assert.equal(calls, 3);
    assert.deepEqual(delays, [500, 1000]);
});

test("withRetry does not retry data errors and gives up after the attempt limit", async () => {
    let calls = 0;
    const constraint = Object.assign(new Error("duplicate key value"), { code: "23505" });
    await assert.rejects(db.withRetry(async () => { calls += 1; throw constraint; }, { sleep: noSleep }), constraint);
    assert.equal(calls, 1);

    calls = 0;
    await assert.rejects(db.withRetry(async () => { calls += 1; throw poolTimeout(); }, { sleep: noSleep, attempts: 4 }), /timeout exceeded/);
    assert.equal(calls, 4);
});

test("a failing serialized alarm task rejects to its caller without an unhandled rejection", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const engine = new AlarmEngine({ publish: () => {}, emit: () => {}, staleTimeoutSec: 30 });
        await assert.rejects(engine.serial("M001:stale", async () => { throw poolTimeout(); }), /timeout exceeded/);
        // The chain recovers for the next task on the same key.
        assert.equal(await engine.serial("M001:stale", async () => "ok"), "ok");
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(unhandled, []);
        assert.equal(engine.chains.size, 0);
    } finally {
        process.removeListener("unhandledRejection", onUnhandled);
    }
});
