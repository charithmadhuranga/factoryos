"use strict";

const auth = require("../auth");
const audit = require("../audit");
const contracts = require("../contracts");
const db = require("../db");
const errors = require("../errors");
const rbac = require("../rbac");
const v = require("./validate");

module.exports = function routes(router, ctx, { guard, open }) {
    const { config } = ctx;

    router.post("/v1/auth/login", open(async (req, res) => {
        // Login has no session yet: require JSON (no simple cross-site form posts) and a same-origin Origin.
        if (!req.is("application/json") || !auth.originMatchesHost(req.headers)) throw errors.csrf();
        const body = v.body(req);
        const username = typeof body.username === "string" ? body.username : "";
        const result = await auth.authenticate(username, body.password, req.clientIp);
        if (!result.ok) {
            await audit.record({
                user: null,
                action: "auth.login_failed",
                resourceType: "user",
                resourceId: result.userId || null,
                payload: { username: username.slice(0, 100), reason: result.reason },
                ip: req.clientIp,
            });
            if (result.reason === "RATE_LIMITED") throw errors.rateLimited(result.retryAfterSec);
            if (result.reason === "LOCKED") {
                throw new errors.ApiError(423, "ACCOUNT_LOCKED", "Too many failed attempts. The account is temporarily locked.");
            }
            throw new errors.ApiError(401, "INVALID_CREDENTIALS", "Username or password is incorrect.");
        }
        const session = await auth.createSession(result.user, { ttlHours: config.sessionTtlHours, userAgent: req.headers["user-agent"], ip: req.clientIp });
        await audit.record({ user: result.user, action: "auth.login", resourceType: "user", resourceId: result.user.id, ip: req.clientIp });
        res.set("Set-Cookie", auth.sessionCookie(session.token, { secure: config.cookieSecure, maxAgeSec: config.sessionTtlHours * 3600 }));
        res.json({ user: auth.publicUser(result.user), csrf_token: session.csrfToken });
    }));

    router.post("/v1/auth/logout", guard(null, async (req, res) => {
        await auth.revokeSession(req.session.sid);
        await audit.record({ user: req.session.user, action: "auth.logout", resourceType: "user", resourceId: req.session.user.id, ip: req.clientIp });
        res.set("Set-Cookie", auth.clearedCookie({ secure: config.cookieSecure }));
        res.json({ ok: true });
    }));

    router.get("/v1/auth/session", guard(null, async (req, res) => {
        res.json({ user: auth.publicUser(req.session.user), csrf_token: req.session.csrfToken });
    }));

    router.post("/v1/auth/password", guard(null, async (req, res) => {
        const body = v.body(req);
        const policy = auth.validatePassword(body.new_password);
        if (policy) throw errors.validation(policy);
        const current = await auth.authenticate(req.session.user.username, body.current_password, req.clientIp);
        if (!current.ok) throw new errors.ApiError(403, "INVALID_CREDENTIALS", "Current password is incorrect.");
        const hash = await auth.hashPassword(body.new_password);
        await db.tx(async (client) => {
            await client.query("UPDATE users SET password_hash = $2, password_changed_at = now(), updated_at = now() WHERE id = $1", [req.session.user.id, hash]);
            await client.query("UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND sid <> $2 AND revoked_at IS NULL", [req.session.user.id, req.session.sid]);
            await audit.record({ client, user: req.session.user, action: "auth.password_changed", resourceType: "user", resourceId: req.session.user.id, ip: req.clientIp });
        });
        res.json({ ok: true });
    }));

    router.get("/v1/meta", guard(null, async (req, res) => {
        res.json({
            product: "FactoryOS",
            version: config.version,
            simulation_only: true,
            simulator_enabled: config.simulatorEnabled,
            profiles: contracts.PROFILES,
            stale_timeout_sec: config.staleTimeoutSec,
            command_timeout_sec: config.commandTimeoutSec,
            permissions: rbac.PERMISSIONS,
            server_time: new Date().toISOString(),
        });
    }));

    router.get("/v1/stream", guard("monitor.read", async (req, res) => {
        ctx.realtime.attach(req, res, req.session);
    }));
};
