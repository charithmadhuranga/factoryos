"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const auth = require("../lib/auth");
const rbac = require("../lib/rbac");
const log = require("../lib/log");
const { RealtimeHub } = require("../lib/realtime");

test("CSRF: mutations need the session token and a same-origin Origin", () => {
    const session = { csrfToken: "abc123" };
    const headers = (extra) => ({ host: "localhost:8080", ...extra });
    assert.equal(auth.checkCsrf({ method: "GET", headers: headers({}), session: null }), true);
    assert.equal(auth.checkCsrf({ method: "POST", headers: headers({ "x-csrf-token": "abc123" }), session }), true);
    assert.equal(auth.checkCsrf({ method: "POST", headers: headers({}), session }), false);
    assert.equal(auth.checkCsrf({ method: "POST", headers: headers({ "x-csrf-token": "wrong!" }), session }), false);
    assert.equal(auth.checkCsrf({ method: "POST", headers: headers({ "x-csrf-token": "abc123", origin: "https://evil.example" }), session }), false);
    assert.equal(auth.checkCsrf({ method: "DELETE", headers: headers({ "x-csrf-token": "abc123", origin: "http://localhost:8080" }), session }), true);
    assert.equal(auth.checkCsrf({ method: "POST", headers: headers({ "x-csrf-token": "abc123" }), session: null }), false);
});

test("session cookies are HttpOnly, SameSite=Lax, and Secure when TLS is enabled", () => {
    const local = auth.sessionCookie("token", { secure: false, maxAgeSec: 60 });
    assert.match(local, /HttpOnly/);
    assert.match(local, /SameSite=Lax/);
    assert.doesNotMatch(local, /Secure/);
    assert.match(auth.sessionCookie("token", { secure: true, maxAgeSec: 60 }), /; Secure$/);
    assert.match(auth.clearedCookie({ secure: false }), /Max-Age=0/);
    assert.deepEqual(auth.parseCookies("a=1; fos_session=xyz; b=2"), { a: "1", fos_session: "xyz", b: "2" });
});

test("only a hash of the session token is stored", () => {
    const token = auth.randomToken();
    assert.notEqual(auth.sha256(token), token);
    assert.equal(auth.sha256(token).length, 64);
});

test("login throttling blocks after the limit and recovers after the window", () => {
    let now = 0;
    const limiter = new auth.SlidingWindowLimiter({ limit: 3, windowMs: 1000, now: () => now });
    assert.equal(limiter.hit("ip"), 0);
    assert.equal(limiter.hit("ip"), 0);
    assert.equal(limiter.hit("ip"), 0);
    assert.ok(limiter.hit("ip") > 0);
    now = 1500;
    assert.equal(limiter.hit("ip"), 0);
});

test("password policy rejects short or trivial passwords", () => {
    assert.ok(auth.validatePassword("short1"));
    assert.ok(auth.validatePassword("onlyletterslong"));
    assert.equal(auth.validatePassword("correct-horse-42-battery"), null);
});

test("permission matrix follows the specification", () => {
    const admin = rbac.permissionsForRole("Administrator");
    const engineer = rbac.permissionsForRole("Engineer");
    const operator = rbac.permissionsForRole("Operator");
    assert.equal(admin.size, Object.keys(rbac.PERMISSIONS).length);
    for (const permission of ["alarms.configure", "automation.manage", "devices.manage", "analytics.read"]) assert.ok(engineer.has(permission));
    for (const permission of ["simulator.control", "simulator.profile", "users.manage"]) assert.equal(engineer.has(permission), false, permission);
    for (const permission of ["monitor.read", "alarms.acknowledge", "simulator.control"]) assert.ok(operator.has(permission));
    for (const permission of ["simulator.profile", "automation.manage", "alarms.configure", "users.manage", "alarms.resolve"]) assert.equal(operator.has(permission), false, permission);
    assert.equal(rbac.has(null, "monitor.read"), false);
    assert.throws(() => rbac.has({ permissions: admin }, "made.up"));
});

test("log redaction removes secrets at any depth", () => {
    const redacted = log.redact({ password: "p", nested: { csrf_token: "t", ok: 1 }, list: [{ Authorization: "Bearer x" }] });
    assert.deepEqual(redacted, { password: "[redacted]", nested: { csrf_token: "[redacted]", ok: 1 }, list: [{ Authorization: "[redacted]" }] });
});

function fakeResponse() {
    return {
        frames: [],
        writableLength: 0,
        ended: false,
        writeHead() {},
        write(frame) { this.frames.push(frame); return true; },
        end() { this.ended = true; },
    };
}

function fakeRequest() {
    return { headers: { cookie: "fos_session=t" }, on() {} };
}

test("realtime events are filtered by permission and streams close when sessions end", async () => {
    let valid = true;
    const hub = new RealtimeHub({ idleMinutes: 60, resolveSession: async () => (valid ? { sid: "s1", user: { username: "op", permissions: rbac.permissionsForRole("Operator") } } : null) });
    try {
        const operatorRes = fakeResponse();
        const adminRes = fakeResponse();
        hub.attach(fakeRequest(), operatorRes, { sid: "s1", user: { username: "op", permissions: rbac.permissionsForRole("Operator") } });
        hub.attach(fakeRequest(), adminRes, { sid: "s2", user: { username: "ad", permissions: rbac.permissionsForRole("Administrator") } });
        hub.broadcast("health", [{ component: "db" }]);
        hub.broadcast("telemetry", { machine_id: "M001" });
        assert.equal(operatorRes.frames.filter((frame) => frame.includes("event: health")).length, 0);
        assert.equal(adminRes.frames.filter((frame) => frame.includes("event: health")).length, 1);
        assert.equal(operatorRes.frames.filter((frame) => frame.includes("event: telemetry")).length, 1);

        valid = false;
        await hub.revalidate();
        assert.equal(operatorRes.ended, true);
        assert.ok(operatorRes.frames.some((frame) => frame.includes("event: session_ended")));
        assert.equal(hub.count(), 0, "s2 does not match the resolved session either");
    } finally {
        hub.close();
    }
});

test("slow realtime consumers are disconnected instead of buffering without bound", () => {
    const hub = new RealtimeHub({ idleMinutes: 60, resolveSession: async () => null });
    try {
        const res = fakeResponse();
        hub.attach(fakeRequest(), res, { sid: "s", user: { username: "u", permissions: rbac.permissionsForRole("Operator") } });
        res.writableLength = 5 * 1024 * 1024;
        hub.broadcast("telemetry", { machine_id: "M001" });
        assert.equal(res.ended, true);
        assert.equal(hub.count(), 0);
    } finally {
        hub.close();
    }
});
