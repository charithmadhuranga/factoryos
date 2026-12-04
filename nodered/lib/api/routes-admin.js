"use strict";

const audit = require("../audit");
const auth = require("../auth");
const db = require("../db");
const errors = require("../errors");
const rbac = require("../rbac");
const v = require("./validate");

const USERNAME = /^[a-z][a-z0-9._-]{2,49}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

async function roleId(name) {
    const result = await db.query("SELECT id FROM roles WHERE name = $1", [name]);
    if (!result.rowCount) throw errors.validation("Unknown role.");
    return result.rows[0].id;
}

async function activeAdministrators(client, excludingUserId) {
    const result = await client.query(
        `SELECT count(*)::int AS count FROM users u JOIN roles r ON r.id = u.role_id
          WHERE r.name = 'Administrator' AND u.is_active AND u.id <> $1`,
        [excludingUserId],
    );
    return result.rows[0].count;
}

module.exports = function routes(router, ctx, { guard }) {
    router.get("/v1/roles", guard("users.manage", async (req, res) => {
        res.json({
            roles: Object.entries(rbac.ROLE_PERMISSIONS).map(([name, permissions]) => ({ name, permissions })),
            permissions: rbac.PERMISSIONS,
        });
    }));

    router.get("/v1/users", guard("users.manage", async (req, res) => {
        // Never return password hashes or session identifiers.
        const result = await db.query(
            `SELECT u.id, u.username, u.display_name, u.email, r.name AS role, u.is_active, u.created_at, u.updated_at,
                    u.last_login_at, u.locked_until,
                    (SELECT count(*)::int FROM user_sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expire > now()) AS active_sessions
               FROM users u JOIN roles r ON r.id = u.role_id ORDER BY u.username`,
        );
        res.json({ users: result.rows });
    }));

    router.post("/v1/users", guard("users.manage", async (req, res) => {
        const body = v.body(req);
        const username = v.text(body.username, "username", { min: 3, max: 50 }).toLowerCase();
        if (!USERNAME.test(username)) throw errors.validation("Usernames use lowercase letters, numbers, dot, dash, or underscore.");
        const email = v.text(body.email, "email", { min: 3, max: 254 });
        if (!EMAIL.test(email)) throw errors.validation("Enter a valid email address.");
        const displayName = v.text(body.display_name || username, "display_name", { min: 1, max: 100 });
        const role = v.oneOf(body.role, Object.keys(rbac.ROLE_PERMISSIONS), "role");
        const policy = auth.validatePassword(body.password);
        if (policy) throw errors.validation(policy);
        const hash = await auth.hashPassword(body.password);
        const user = await db.tx(async (client) => {
            const inserted = await client.query(
                `INSERT INTO users (username, email, display_name, password_hash, role_id)
                 VALUES ($1, $2, $3, $4, $5) RETURNING id, username, display_name, email, is_active, created_at`,
                [username, email, displayName, hash, await roleId(role)],
            );
            await audit.record({ client, user: req.session.user, action: "user.created", resourceType: "user", resourceId: inserted.rows[0].id, payload: { username, role }, ip: req.clientIp });
            return { ...inserted.rows[0], role };
        });
        res.status(201).json({ user });
    }));

    router.patch("/v1/users/:id", guard("users.manage", async (req, res) => {
        const userId = v.int(req.params.id, "id", { min: 1 });
        const body = v.body(req);
        const role = body.role === undefined ? null : v.oneOf(body.role, Object.keys(rbac.ROLE_PERMISSIONS), "role");
        const isActive = body.is_active === undefined ? null : v.bool(body.is_active, "is_active");
        const displayName = body.display_name === undefined ? null : v.text(body.display_name, "display_name", { min: 1, max: 100 });
        if (role === null && isActive === null && displayName === null) throw errors.validation("No changes supplied.");
        const updated = await db.tx(async (client) => {
            const current = await client.query(
                "SELECT u.id, u.username, u.is_active, r.name AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1 FOR UPDATE",
                [userId],
            );
            if (!current.rowCount) throw errors.notFound("User");
            const before = current.rows[0];
            const removingAdmin = before.role === "Administrator" && ((role && role !== "Administrator") || isActive === false);
            if (removingAdmin && (await activeAdministrators(client, userId)) === 0) {
                throw errors.conflict("LAST_ADMINISTRATOR", "At least one active Administrator must remain.");
            }
            const row = await client.query(
                `UPDATE users SET role_id = coalesce($2, role_id), is_active = coalesce($3, is_active),
                        display_name = coalesce($4, display_name), updated_at = now(),
                        authz_version = authz_version + CASE WHEN $2 IS NOT NULL OR $3 IS NOT NULL THEN 1 ELSE 0 END
                  WHERE id = $1 RETURNING id, username, display_name, is_active`,
                [userId, role ? await roleId(role) : null, isActive, displayName],
            );
            if (isActive === false) {
                await client.query("UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
            }
            await audit.record({
                client,
                user: req.session.user,
                action: role && role !== before.role ? "user.role_changed" : isActive === false ? "user.deactivated" : "user.updated",
                resourceType: "user",
                resourceId: userId,
                payload: { before: { role: before.role, is_active: before.is_active }, after: { role: role || before.role, is_active: isActive ?? before.is_active } },
                ip: req.clientIp,
            });
            return { ...row.rows[0], role: role || before.role };
        });
        // Open realtime streams re-check permissions on their next revalidation cycle.
        ctx.realtime.revalidate().catch(() => undefined);
        res.json({ user: updated });
    }));

    router.post("/v1/users/:id/reset-password", guard("users.manage", async (req, res) => {
        const userId = v.int(req.params.id, "id", { min: 1 });
        const body = v.body(req);
        const policy = auth.validatePassword(body.password);
        if (policy) throw errors.validation(policy);
        const hash = await auth.hashPassword(body.password);
        await db.tx(async (client) => {
            const row = await client.query(
                "UPDATE users SET password_hash = $2, password_changed_at = now(), failed_login_count = 0, locked_until = NULL, updated_at = now() WHERE id = $1",
                [userId, hash],
            );
            if (!row.rowCount) throw errors.notFound("User");
            await client.query("UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
            await audit.record({ client, user: req.session.user, action: "user.password_reset", resourceType: "user", resourceId: userId, ip: req.clientIp });
        });
        ctx.realtime.revalidate().catch(() => undefined);
        res.json({ ok: true, sessions_revoked: true });
    }));

    router.post("/v1/users/:id/revoke-sessions", guard("users.manage", async (req, res) => {
        const userId = v.int(req.params.id, "id", { min: 1 });
        const count = await auth.revokeUserSessions(userId);
        await audit.record({ user: req.session.user, action: "user.sessions_revoked", resourceType: "user", resourceId: userId, payload: { count }, ip: req.clientIp });
        ctx.realtime.revalidate().catch(() => undefined);
        res.json({ revoked: count });
    }));

    router.get("/v1/audit", guard("audit.read", async (req, res) => {
        const span = v.range(req.query, { defaultHours: 24 * 7, maxDays: 366 });
        const action = req.query.action ? v.text(req.query.action, "action", { max: 60 }) : null;
        const username = req.query.username ? v.text(req.query.username, "username", { max: 100 }) : null;
        const { size, offset, page } = v.page(req.query, { maxSize: 200, defaultSize: 50 });
        const result = await db.query(
            `SELECT id, user_id, username, action, resource_type, resource_id, payload_json, ip_address, created_at
               FROM audit_logs
              WHERE created_at >= $1 AND created_at < $2 AND ($3::text IS NULL OR action LIKE $3 || '%')
                AND ($4::text IS NULL OR username = $4)
              ORDER BY created_at DESC, id DESC LIMIT $5 OFFSET $6`,
            [span.from, span.to, action, username, size + 1, offset],
        );
        res.json({ entries: result.rows.slice(0, size), page, page_size: size, has_more: result.rows.length > size });
    }));
};
