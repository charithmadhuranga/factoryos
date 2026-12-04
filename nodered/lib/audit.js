"use strict";

const db = require("./db");
const log = require("./log");

/**
 * Appends an audit record. Payloads pass through the log redactor so secrets
 * cannot be persisted by mistake. Audit failure is surfaced to the caller.
 */
async function record({ user, action, resourceType, resourceId, payload = {}, ip, client }) {
    const safePayload = log.redact(payload);
    const runner = client || db;
    await runner.query(
        `INSERT INTO audit_logs (user_id, username, action, resource_type, resource_id, payload_json, ip_address)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::inet)`,
        [
            user ? user.id : null,
            user ? user.username : "system",
            action,
            resourceType,
            resourceId == null ? null : String(resourceId),
            JSON.stringify(safePayload),
            ip || null,
        ],
    );
    log.info("audit", { action, resource_type: resourceType, resource_id: resourceId, actor: user ? user.username : "system" });
}

module.exports = { record };
