"use strict";

const audit = require("../audit");
const contracts = require("../contracts");
const db = require("../db");
const errors = require("../errors");
const rbac = require("../rbac");
const v = require("./validate");

// Per-user rate limit for control actions.
const recent = new Map();
function throttle(userId, limit = 20, windowMs = 60000) {
    const now = Date.now();
    const hits = (recent.get(userId) || []).filter((time) => now - time < windowMs);
    if (hits.length >= limit) throw errors.rateLimited(Math.ceil((hits[0] + windowMs - now) / 1000));
    hits.push(now);
    recent.set(userId, hits);
}

module.exports = function routes(router, ctx, { guard }) {
    router.post("/v1/machines/:id/commands", guard("monitor.read", async (req, res) => {
        const machineId = v.machineId(req.params.id);
        const body = v.body(req);
        const action = v.oneOf(body.action, ["START", "STOP", "RESET_FAULT"], "action");
        const permission = rbac.COMMAND_PERMISSIONS[action];
        if (!rbac.has(req.session.user, permission)) throw errors.forbidden(permission);
        if (body.confirm !== true) throw errors.validation("Confirm the simulator-only command before sending it.");
        throttle(req.session.user.id);
        const command = await ctx.commands.request({ scope: "MACHINE", machineId, action, issuer: req.session.user });
        await audit.record({
            user: req.session.user,
            action: "command.requested",
            resourceType: "command",
            resourceId: command.command_id,
            payload: { machine_id: machineId, action, status: command.status },
            ip: req.clientIp,
        });
        if (command.status === "PUBLISH_FAILED") {
            throw errors.unavailable("broker", "The command was recorded but could not be sent because the MQTT broker is unavailable.");
        }
        res.status(202).json({ command, note: "Accepted for delivery to the simulator. ACK means received, not executed." });
    }));

    router.post("/v1/simulator/profile", guard("simulator.profile", async (req, res) => {
        const body = v.body(req);
        const profile = v.oneOf(body.profile, contracts.PROFILES, "profile");
        if (body.confirm !== true) throw errors.validation("Confirm the factory-wide simulator profile change.");
        throttle(req.session.user.id);
        const command = await ctx.commands.request({ scope: "FACTORY", action: "SET_PROFILE", params: { profile }, issuer: req.session.user });
        await audit.record({
            user: req.session.user,
            action: "simulator.profile_requested",
            resourceType: "command",
            resourceId: command.command_id,
            payload: { profile, status: command.status },
            ip: req.clientIp,
        });
        if (command.status === "PUBLISH_FAILED") throw errors.unavailable("broker");
        res.status(202).json({ command });
    }));

    router.get("/v1/simulator", guard("monitor.read", async (req, res) => {
        const result = await db.query(
            `SELECT profile, count(*)::int AS machines, max(state_updated_at) AS updated_at
               FROM machines GROUP BY profile ORDER BY count(*) DESC`,
        );
        const last = await db.query(
            `SELECT command_id, params->>'profile' AS profile, status, reason_code, issued_by_name, requested_at, completed_at
               FROM commands WHERE scope = 'FACTORY' ORDER BY requested_at DESC LIMIT 5`,
        );
        res.json({
            enabled: ctx.config.simulatorEnabled,
            profiles: contracts.PROFILES,
            current: result.rows.length === 1 ? result.rows[0].profile : null,
            by_profile: result.rows,
            recent_changes: last.rows,
        });
    }));

    router.get("/v1/commands/:id", guard("monitor.read", async (req, res) => {
        const commandId = v.uuid(req.params.id, "command id");
        const command = await db.query("SELECT * FROM commands WHERE command_id = $1", [commandId]);
        if (!command.rowCount) throw errors.notFound("Command");
        const results = await db.query(
            "SELECT machine_id, status, machine_state, reason_code, reported_at, received_at FROM command_results WHERE command_id = $1 ORDER BY received_at",
            [commandId],
        );
        res.json({ command: command.rows[0], results: results.rows });
    }));

    router.get("/v1/commands", guard("monitor.read", async (req, res) => {
        const machineId = v.machineId(req.query.machine_id, { optional: true });
        const { size, offset, page } = v.page(req.query, { maxSize: 100, defaultSize: 25 });
        const result = await db.query(
            `SELECT command_id, scope, machine_id, action, params, origin, issued_by_name, status, reason_code,
                    result_machine_state, requested_at, acknowledged_at, completed_at, expires_at
               FROM commands WHERE ($1::text IS NULL OR machine_id = $1)
              ORDER BY requested_at DESC LIMIT $2 OFFSET $3`,
            [machineId, size, offset],
        );
        res.json({ commands: result.rows, page, page_size: size });
    }));
};
