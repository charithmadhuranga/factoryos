"use strict";

const crypto = require("crypto");
const express = require("express");
const auth = require("../auth");
const db = require("../db");
const errors = require("../errors");
const log = require("../log");
const rbac = require("../rbac");

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Wraps a route handler with authentication, a permission check, and error
 * translation. `permission` may be null for any signed-in user.
 */
function guard(permission, handler) {
    return async (req, res) => {
        try {
            if (!req.session) throw errors.unauthenticated();
            if (permission && !rbac.has(req.session.user, permission)) {
                log.warn("authz.denied", { request_id: req.requestId, user: req.session.user.username, permission, path: req.path });
                throw errors.forbidden(permission);
            }
            await handler(req, res);
        } catch (error) {
            sendError(req, res, error);
        }
    };
}

function open(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (error) {
            sendError(req, res, error);
        }
    };
}

function sendError(req, res, error) {
    if (res.headersSent) {
        res.end();
        return;
    }
    if (error instanceof errors.ApiError) {
        res.status(error.status).json({ error: { code: error.code, message: error.message, details: error.details, request_id: req.requestId } });
        return;
    }
    if (error && error.type === "entity.parse.failed") {
        res.status(400).json({ error: { code: "MALFORMED_JSON", message: "Request body is not valid JSON.", request_id: req.requestId } });
        return;
    }
    if (error && error.type === "entity.too.large") {
        res.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large.", request_id: req.requestId } });
        return;
    }
    if (db.isConnectionError(error)) {
        log.error("api.dependency_unavailable", { request_id: req.requestId, path: req.path, error });
        res.status(503).json({ error: { code: "DEPENDENCY_UNAVAILABLE", message: "The database is unavailable. Try again shortly.", details: { dependency: "database" }, request_id: req.requestId } });
        return;
    }
    if (error && error.code === "23505") {
        res.status(409).json({ error: { code: "CONFLICT", message: "A record with these values already exists.", request_id: req.requestId } });
        return;
    }
    log.error("api.unhandled", { request_id: req.requestId, path: req.path, error });
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Something went wrong. The error was logged.", request_id: req.requestId } });
}

function clientIp(req) {
    const forwarded = req.headers["x-real-ip"] || "";
    const candidate = forwarded || (req.socket && req.socket.remoteAddress) || "";
    const cleaned = String(candidate).replace(/^::ffff:/, "");
    return /^[0-9a-f:.]+$/i.test(cleaned) ? cleaned : null;
}

function build(ctx) {
    const router = express.Router();
    router.use(express.json({ limit: "256kb", strict: true }));
    router.use((req, res, next) => {
        const incoming = req.headers["x-request-id"];
        req.requestId = typeof incoming === "string" && REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
        req.clientIp = clientIp(req);
        res.set("X-Request-Id", req.requestId);
        res.set("Cache-Control", "no-store");
        res.set("X-Content-Type-Options", "nosniff");
        next();
    });

    // Liveness never touches dependencies; readiness reports only coarse status.
    router.get("/v1/health/live", (req, res) => res.json({ status: "ok" }));
    router.get("/v1/health/ready", open(async (req, res) => {
        const checks = { database: false, broker: ctx.health ? ctx.health.mqttConnected : false, initialised: ctx.ready() };
        try {
            await db.ping();
            checks.database = true;
        } catch {
            checks.database = false;
        }
        const ready = checks.database && checks.initialised;
        res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "not_ready", checks });
    }));

    // Session resolution for every other request under /v1.
    router.use("/v1", async (req, res, next) => {
        try {
            req.session = await auth.resolveSession(req.headers.cookie, { idleMinutes: ctx.config.sessionIdleMinutes });
        } catch (error) {
            return sendError(req, res, error);
        }
        const exempt = req.path === "/auth/login" || req.path.startsWith("/health/");
        if (!exempt && !auth.checkCsrf({ method: req.method, headers: req.headers, session: req.session })) {
            if (!req.session && req.method !== "GET") return sendError(req, res, errors.unauthenticated());
            log.warn("csrf.rejected", { request_id: req.requestId, path: req.path, user: req.session ? req.session.user.username : null });
            return sendError(req, res, errors.csrf());
        }
        next();
    });

    const helpers = { guard, open, clientIp };
    require("./routes-auth")(router, ctx, helpers);
    require("./routes-monitor")(router, ctx, helpers);
    require("./routes-commands")(router, ctx, helpers);
    require("./routes-alarms")(router, ctx, helpers);
    require("./routes-automation")(router, ctx, helpers);
    require("./routes-operations")(router, ctx, helpers);
    require("./routes-admin")(router, ctx, helpers);

    router.use("/v1", (req, res) => sendError(req, res, errors.notFound("Endpoint")));
    // eslint-disable-next-line no-unused-vars
    router.use((error, req, res, _next) => sendError(req, res, error));
    return router;
}

module.exports = { build, guard, sendError };
