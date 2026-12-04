"use strict";

const crypto = require("crypto");
const contracts = require("./contracts");
const db = require("./db");
const errors = require("./errors");
const log = require("./log");
const registry = require("./registry");

const MACHINE_ACTIONS = new Set(["START", "STOP", "RESET_FAULT"]);
const FINAL = new Set(["COMPLETED", "FAILED", "TIMED_OUT", "PUBLISH_FAILED"]);

/**
 * Simulator state and command results arrive once over MQTT (QoS 1, already
 * acknowledged to the broker), so a transient database stall must not drop them.
 * Both writes are idempotent (source event id / command result uniqueness).
 */
function persistWithRetry(kind, payload, work) {
    return db.withRetry(work, {
        onRetry: (error, attempt, delayMs) => log.warn(`${kind}.persist_retry`, {
            machine_id: payload.machine_id, command_id: payload.command_id || null, attempt, delay_ms: delayMs, error: error.code || error.message,
        }),
    });
}

class CommandService {
    /**
     * @param {object} options
     * @param {(msg: {topic: string, payload: object}) => boolean} options.publish returns false if not connected
     * @param {(event: object) => void} options.emit command lifecycle updates
     */
    constructor({ timeoutSec, publish, emit, now = () => new Date() }) {
        this.timeoutSec = timeoutSec;
        this.publish = publish;
        this.emit = emit;
        this.now = now;
        this.waiters = new Map(); // command_id -> [resolve]
    }

    /**
     * Records and publishes a simulator command. Returns the persisted command.
     * The caller must already have checked the issuer's permission.
     */
    async request({ scope, machineId = null, action, params = {}, issuer, origin = "USER", executionId = null, correlationId = null }) {
        if (scope === "MACHINE") {
            if (!registry.machine(machineId)) throw errors.notFound("Machine");
            if (!MACHINE_ACTIONS.has(action)) throw errors.validation("Unsupported machine action.", { action });
            params = {};
        } else if (scope === "FACTORY") {
            if (action !== "SET_PROFILE" || !contracts.PROFILES.includes(params.profile)) {
                throw errors.validation("Factory commands must set an allowlisted simulator profile.");
            }
            params = { profile: params.profile };
        } else {
            throw errors.validation("Unknown command scope.");
        }
        const commandId = crypto.randomUUID();
        const issuedAt = this.now();
        const expiresAt = new Date(issuedAt.getTime() + this.timeoutSec * 1000);
        const issuedBy = issuer.username;
        const payload = scope === "MACHINE"
            ? {
                schema_version: 1,
                command_id: commandId,
                machine_id: machineId,
                action,
                params,
                issued_by: issuedBy,
                issued_at: issuedAt.toISOString(),
                expires_at: expiresAt.toISOString(),
            }
            : {
                schema_version: 1,
                command_id: commandId,
                profile: params.profile,
                issued_by: issuedBy,
                issued_at: issuedAt.toISOString(),
                expires_at: expiresAt.toISOString(),
            };
        const contractError = contracts.check(scope === "MACHINE" ? "command" : "simulatorProfile", payload);
        if (contractError) throw errors.validation(`Command does not satisfy the contract: ${contractError}`);

        const expected = scope === "MACHINE" ? 1 : registry.machineIds().length;
        const inserted = await db.query(
            `INSERT INTO commands (command_id, scope, machine_id, action, params, origin, issued_by, issued_by_name,
                                   automation_execution_id, correlation_id, status, expected_results, requested_at, expires_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, 'PENDING', $11, $12, $13)
             RETURNING *`,
            [
                commandId,
                scope,
                machineId,
                action,
                JSON.stringify(params),
                origin,
                origin === "USER" ? issuer.id : null,
                issuedBy,
                executionId,
                correlationId || commandId,
                expected,
                issuedAt,
                expiresAt,
            ],
        );
        const topic = scope === "MACHINE" ? `factory/machines/${machineId}/command` : "factory/simulator/profile";
        const published = this.publish({ topic, payload });
        if (!published) {
            const failed = await db.query(
                `UPDATE commands SET status = 'PUBLISH_FAILED', reason_code = 'BROKER_UNAVAILABLE', completed_at = now()
                  WHERE command_id = $1 RETURNING *`,
                [commandId],
            );
            this.announce(failed.rows[0]);
            log.warn("command.publish_failed", { command_id: commandId, action, machine_id: machineId });
            return failed.rows[0];
        }
        log.info("command.requested", { command_id: commandId, action, machine_id: machineId, origin, issued_by: issuedBy });
        this.announce(inserted.rows[0]);
        return inserted.rows[0];
    }

    /** Waits for a final outcome (used by automation); resolves with the command row. */
    waitForOutcome(commandId, timeoutMs) {
        return new Promise((resolve) => {
            const timer = setTimeout(() => finish(null), timeoutMs);
            const finish = (row) => {
                clearTimeout(timer);
                const list = (this.waiters.get(commandId) || []).filter((entry) => entry !== finish);
                if (list.length) this.waiters.set(commandId, list);
                else this.waiters.delete(commandId);
                resolve(row);
            };
            this.waiters.set(commandId, [...(this.waiters.get(commandId) || []), finish]);
        });
    }

    /**
     * Handles a message from factory/machines/{id}/state. Returns a
     * machine-state event for downstream consumers when the state changed.
     */
    async onStateMessage(topic, payload) {
        const topicMachine = typeof topic === "string" ? topic.split("/")[2] : null;
        if (!payload || typeof payload !== "object" || payload.machine_id !== topicMachine) {
            log.warn("state.rejected", { topic, reason: "machine mismatch or non-object" });
            return null;
        }
        if (payload.event_type === "STATE_CHANGED") {
            const error = contracts.check("machineState", payload);
            if (error) {
                log.warn("state.rejected", { topic, reason: error });
                return null;
            }
            return persistWithRetry("state", payload, () => this.recordStateChange(payload));
        }
        const error = contracts.check("commandResult", payload);
        if (error) {
            log.warn("command_result.rejected", { topic, reason: error });
            return null;
        }
        return persistWithRetry("command_result", payload, () => this.recordResult(payload));
    }

    async recordStateChange(event) {
        const previous = registry.machine(event.machine_id);
        const inserted = await db.tx(async (client) => {
            const row = await client.query(
                `INSERT INTO machine_events (machine_id, event_type, details_json, triggered_by, occurred_at, source_event_id)
                 VALUES ($1, 'STATE_CHANGED', $2::jsonb, $3, $4, $5)
                 ON CONFLICT (source_event_id) WHERE source_event_id IS NOT NULL DO NOTHING RETURNING event_id`,
                [
                    event.machine_id,
                    JSON.stringify({ state: event.machine_state, profile: event.profile, reason: event.reason || null, command_id: event.command_id || null }),
                    event.command_id ? "command" : "simulator",
                    new Date(event.timestamp),
                    event.event_id,
                ],
            );
            if (row.rowCount === 0) return false;
            await client.query(
                "UPDATE machines SET status = $2, profile = $3, state_updated_at = $4, updated_at = now() WHERE machine_id = $1",
                [event.machine_id, event.machine_state, event.profile, new Date(event.timestamp)],
            );
            return true;
        });
        if (!inserted) return null;
        const previousState = previous ? previous.status : null;
        if (previous) {
            previous.status = event.machine_state;
            previous.profile = event.profile;
        }
        const correlation = event.command_id ? await this.correlationFor(event.command_id) : null;
        return {
            event_id: event.event_id,
            machine_id: event.machine_id,
            state: event.machine_state,
            previous_state: previousState,
            profile: event.profile,
            reason: event.reason || null,
            command_id: event.command_id || null,
            timestamp: event.timestamp,
            origin: correlation,
        };
    }

    async correlationFor(commandId) {
        const result = await db.query(
            `SELECT c.origin, c.automation_execution_id, e.rule_id, e.depth
               FROM commands c LEFT JOIN automation_executions e ON e.execution_id = c.automation_execution_id
              WHERE c.command_id = $1`,
            [commandId],
        );
        const row = result.rows[0];
        if (!row || row.origin !== "AUTOMATION") return null;
        return { rule_id: row.rule_id, execution_id: row.automation_execution_id, depth: row.depth || 0 };
    }

    async recordResult(result) {
        const outcome = await db.tx(async (client) => {
            const command = await client.query("SELECT * FROM commands WHERE command_id = $1 FOR UPDATE", [result.command_id]);
            const row = command.rows[0];
            if (!row) return { unknown: true };
            const inserted = await client.query(
                `INSERT INTO command_results (command_id, machine_id, status, machine_state, reason_code, reported_at)
                 VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
                [result.command_id, result.machine_id, result.status, result.machine_state, result.reason_code || null, new Date(result.timestamp)],
            );
            if (inserted.rowCount === 0) return { duplicate: true, row };
            let next = row.status;
            let reason = row.reason_code;
            let acknowledgedAt = row.acknowledged_at;
            let completedAt = row.completed_at;
            if (result.status === "ACK" && row.status === "PENDING") {
                next = "ACKNOWLEDGED";
                acknowledgedAt = new Date(result.timestamp);
            } else if (result.status !== "ACK") {
                const finals = await client.query(
                    `SELECT status, reason_code FROM command_results
                      WHERE command_id = $1 AND status IN ('COMPLETED', 'FAILED')`,
                    [result.command_id],
                );
                if (finals.rowCount >= row.expected_results) {
                    const failed = finals.rows.filter((entry) => entry.status === "FAILED");
                    next = failed.length ? "FAILED" : "COMPLETED";
                    reason = failed.length
                        ? (row.scope === "FACTORY" && failed.length < finals.rowCount ? "PARTIAL_FAILURE" : failed[0].reason_code)
                        : null;
                    completedAt = new Date(result.timestamp);
                    if (row.status === "TIMED_OUT") reason = reason ? `${reason};LATE_RESULT` : "LATE_RESULT";
                } else if (row.status === "PENDING") {
                    next = "ACKNOWLEDGED";
                }
            }
            const updated = await client.query(
                `UPDATE commands SET status = $2, reason_code = $3, acknowledged_at = $4, completed_at = $5,
                        result_machine_state = $6
                  WHERE command_id = $1 RETURNING *`,
                [result.command_id, next, reason, acknowledgedAt, completedAt, result.machine_state],
            );
            await client.query(
                "UPDATE machines SET status = $2, state_updated_at = $3, updated_at = now(), profile = coalesce($4, profile) WHERE machine_id = $1",
                [result.machine_id, result.machine_state, new Date(result.timestamp), result.profile || null],
            );
            return { row: updated.rows[0], previous: row };
        });
        if (outcome.unknown) {
            log.debug("command_result.uncorrelated", { command_id: result.command_id });
            return null;
        }
        const machine = registry.machine(result.machine_id);
        const previousState = machine ? machine.status : null;
        if (machine) {
            machine.status = result.machine_state;
            if (result.profile) machine.profile = result.profile;
        }
        if (outcome.duplicate) return null;
        this.announce(outcome.row);
        if (FINAL.has(outcome.row.status)) {
            for (const waiter of this.waiters.get(outcome.row.command_id) || []) waiter(outcome.row);
        }
        if (result.status === "COMPLETED" && previousState && previousState !== result.machine_state) {
            return {
                event_id: `command-${result.command_id}-${result.machine_id}`,
                machine_id: result.machine_id,
                state: result.machine_state,
                previous_state: previousState,
                profile: result.profile || (machine ? machine.profile : null),
                reason: "COMMAND",
                command_id: result.command_id,
                timestamp: result.timestamp,
                origin: await this.correlationFor(result.command_id),
            };
        }
        return null;
    }

    /** Marks commands without a final result as TIMED_OUT (outcome unknown). */
    async sweepTimeouts() {
        const result = await db.query(
            `UPDATE commands SET status = 'TIMED_OUT', reason_code = 'NO_RESULT_BEFORE_TIMEOUT'
              WHERE status IN ('PENDING', 'ACKNOWLEDGED') AND expires_at < now() RETURNING *`,
        );
        for (const row of result.rows) {
            log.warn("command.timed_out", { command_id: row.command_id, action: row.action, machine_id: row.machine_id });
            this.announce(row);
            for (const waiter of this.waiters.get(row.command_id) || []) waiter(row);
        }
        return result.rowCount;
    }

    announce(row) {
        if (!row) return;
        this.emit({
            command_id: row.command_id,
            scope: row.scope,
            machine_id: row.machine_id,
            action: row.action,
            params: row.params,
            status: row.status,
            reason_code: row.reason_code,
            machine_state: row.result_machine_state,
            origin: row.origin,
            issued_by: row.issued_by_name,
            requested_at: row.requested_at,
            acknowledged_at: row.acknowledged_at,
            completed_at: row.completed_at,
            expires_at: row.expires_at,
        });
    }
}

module.exports = { CommandService, MACHINE_ACTIONS };
