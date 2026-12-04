"use strict";

const crypto = require("crypto");
const db = require("../db");
const log = require("../log");
const rbac = require("../rbac");
const audit = require("../audit");
const { DelayState, evaluate, toRuntimeEvents } = require("./evaluate");

const ACTION_TIMEOUT_MS = 5000;
const AUTO_PAUSE_AFTER_FAILURES = 10;

function withTimeout(promise, ms, code = "TIMED_OUT") {
    let timer;
    return Promise.race([
        promise.finally(() => clearTimeout(timer)),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error("Action timed out"), { code })), ms);
        }),
    ]);
}

class Limiter {
    constructor(concurrency, maxQueue) {
        this.concurrency = concurrency;
        this.maxQueue = maxQueue;
        this.active = 0;
        this.queue = [];
    }
    /** Returns false when the queue is full instead of growing unbounded. */
    run(task) {
        if (this.active >= this.concurrency && this.queue.length >= this.maxQueue) return false;
        this.queue.push(task);
        this.pump();
        return true;
    }
    pump() {
        while (this.active < this.concurrency && this.queue.length) {
            const task = this.queue.shift();
            this.active += 1;
            Promise.resolve()
                .then(task)
                .catch((error) => log.error("automation.task_failed", { error }))
                .finally(() => {
                    this.active -= 1;
                    this.pump();
                });
        }
    }
}

class AutomationEngine {
    /**
     * @param {object} deps
     * @param {import('../commands').CommandService} deps.commands
     * @param {{acknowledge: Function}} deps.alarms
     * @param {(type: string, payload: object) => void} deps.emit realtime fan-out
     */
    constructor({ commands, alarms, emit, maxDepth = 3, maxPerMinute = 30, commandTimeoutSec = 10, now = () => Date.now() }) {
        this.commands = commands;
        this.alarms = alarms;
        this.emit = emit;
        this.maxDepth = maxDepth;
        this.maxPerMinute = maxPerMinute;
        this.commandTimeoutMs = commandTimeoutSec * 1000;
        this.now = now;
        this.rules = new Map(); // rule_id -> {rule, definition, publisher}
        this.delayState = new DelayState();
        this.recent = new Map(); // rule_id -> [timestamps]
        this.lastRun = new Map(); // `${rule_id}|${scope}` -> ms
        this.lastSkipRecord = new Map();
        this.limiter = new Limiter(4, 200);
        this.counters = { evaluated: 0, executed: 0, skipped: 0, duplicates: 0, failed: 0, dropped: 0 };
        this.healthy = true;
        this.lastError = null;
    }

    async reload() {
        const result = await db.query(
            `SELECT r.*, v.definition, u.username AS publisher_username, u.is_active AS publisher_active,
                    ro.name AS publisher_role
               FROM automation_rules r
               JOIN automation_rule_versions v ON v.rule_id = r.rule_id AND v.version = r.published_version
               LEFT JOIN users u ON u.id = r.updated_by
               LEFT JOIN roles ro ON ro.id = u.role_id
              WHERE r.status = 'ENABLED'`,
        );
        const next = new Map();
        for (const row of result.rows) {
            next.set(row.rule_id, {
                rule: row,
                definition: row.definition,
                publisher: row.updated_by
                    ? { id: Number(row.updated_by), username: row.publisher_username, active: row.publisher_active, permissions: rbac.permissionsForRole(row.publisher_role) }
                    : null,
            });
            const previous = this.rules.get(row.rule_id);
            if (previous && previous.rule.published_version !== row.published_version) {
                this.delayState.clearRule(`${row.rule_id}@${previous.rule.published_version}`);
            }
        }
        this.rules = next;
        log.info("automation.rules_loaded", { enabled: next.size });
    }

    /** Entry point for runtime events from the flows. */
    onEvent(kind, payload) {
        for (const event of toRuntimeEvents(kind, payload)) {
            for (const entry of this.rules.values()) this.consider(entry, event);
        }
    }

    consider(entry, event) {
        const { rule, definition } = entry;
        const ruleKey = `${rule.rule_id}@${rule.published_version}`;
        this.counters.evaluated += 1;
        const outcome = evaluate(definition, event, { ruleKey, delayState: this.delayState, now: this.now() });
        if (!outcome.matched || !outcome.actions.length) return;

        const origin = event.origin;
        if (origin && origin.rule_id === rule.rule_id) {
            return this.recordSkip(rule, event, outcome, "SELF_TRIGGER", "Event was caused by this rule's own action.");
        }
        if (origin && origin.depth + 1 > this.maxDepth) {
            return this.recordSkip(rule, event, outcome, "LOOP_DEPTH", `Automation chain depth limit (${this.maxDepth}) reached.`);
        }
        const now = this.now();
        const cooldownMs = ((definition.settings || {}).cooldown_sec || 0) * 1000;
        const scopeKey = `${rule.rule_id}|${event.machine_id}`;
        if (cooldownMs && this.lastRun.has(scopeKey) && now - this.lastRun.get(scopeKey) < cooldownMs) {
            return this.recordSkip(rule, event, outcome, "COOLDOWN", "Rule is cooling down for this machine.");
        }
        const perMinute = Math.min(this.maxPerMinute, (definition.settings || {}).max_executions_per_minute || this.maxPerMinute);
        const recent = (this.recent.get(rule.rule_id) || []).filter((time) => now - time < 60000);
        if (recent.length >= perMinute) {
            this.recent.set(rule.rule_id, recent);
            return this.recordSkip(rule, event, outcome, "RATE_LIMITED", `Rule exceeded ${perMinute} executions per minute.`);
        }
        recent.push(now);
        this.recent.set(rule.rule_id, recent);
        this.lastRun.set(scopeKey, now);
        const accepted = this.limiter.run(() => this.execute(entry, event, outcome));
        if (!accepted) {
            this.counters.dropped += 1;
            this.recordSkip(rule, event, outcome, "QUEUE_FULL", "Automation executor queue is full.");
        }
    }

    async claim(rule, event, status, extra = {}) {
        const executionId = crypto.randomUUID();
        const correlationId = event.origin && event.origin.execution_id ? event.origin.execution_id : executionId;
        const result = await db.query(
            `INSERT INTO automation_executions (execution_id, rule_id, rule_version, trigger_event_id, correlation_id, status,
                                                result_json, error_code, started_at, completed_at, depth, trigger_type)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, now(), $9, $10, $11)
             ON CONFLICT (rule_id, rule_version, trigger_event_id) DO NOTHING
             RETURNING execution_id, correlation_id, started_at`,
            [
                executionId,
                rule.rule_id,
                rule.published_version,
                event.event_id.slice(0, 200),
                correlationId,
                status,
                JSON.stringify(extra.result || {}),
                extra.errorCode || null,
                status === "MATCHED" ? null : new Date(),
                event.origin ? event.origin.depth + 1 : 0,
                event.kind,
            ],
        );
        return result.rows[0] || null;
    }

    async recordSkip(rule, event, outcome, code, message) {
        this.counters.skipped += 1;
        // At most one persisted skip per rule/reason per minute, so throttled rules cannot flood history.
        const key = `${rule.rule_id}|${code}`;
        if (this.now() - (this.lastSkipRecord.get(key) || 0) < 60000) return;
        this.lastSkipRecord.set(key, this.now());
        try {
            const row = await this.claim(rule, event, "SKIPPED", { errorCode: code, result: { summary: message, steps: outcome.steps } });
            if (row) this.announce(rule, row, event, "SKIPPED", message, code);
        } catch (error) {
            this.noteError(error);
        }
    }

    async execute(entry, event, outcome) {
        const { rule, publisher } = entry;
        let row;
        try {
            row = await this.claim(rule, event, "MATCHED", { result: { steps: outcome.steps } });
        } catch (error) {
            this.noteError(error);
            return;
        }
        if (!row) {
            this.counters.duplicates += 1; // duplicate delivery of the same trigger event
            return;
        }
        this.counters.executed += 1;
        const context = { rule, publisher, event, executionId: row.execution_id, correlationId: row.correlation_id, depth: event.origin ? event.origin.depth + 1 : 0 };
        const actionResults = [];
        for (const action of outcome.actions) {
            const started = this.now();
            try {
                const detail = await this.runAction(action, context);
                actionResults.push({ node_id: action.id, kind: action.kind, status: detail.status || "SUCCEEDED", detail: detail.detail || null, duration_ms: this.now() - started });
            } catch (error) {
                const status = error.code === "TIMED_OUT" ? "TIMED_OUT" : "FAILED";
                actionResults.push({ node_id: action.id, kind: action.kind, status, error_code: error.code || "ACTION_FAILED", detail: String(error.message || "").slice(0, 200), duration_ms: this.now() - started });
            }
        }
        const failed = actionResults.find((result) => result.status === "FAILED");
        const timedOut = actionResults.find((result) => result.status === "TIMED_OUT");
        const status = failed ? "FAILED" : timedOut ? "TIMED_OUT" : "SUCCEEDED";
        const errorCode = failed ? failed.error_code : timedOut ? timedOut.error_code || "TIMED_OUT" : null;
        const summary = `${actionResults.length} action(s): ${actionResults.map((result) => `${result.kind} ${result.status.toLowerCase()}`).join(", ")}`;
        try {
            await db.query(
                `UPDATE automation_executions SET status = $2, completed_at = now(), error_code = $3, result_json = $4::jsonb
                  WHERE execution_id = $1`,
                [row.execution_id, status, errorCode, JSON.stringify({ summary, steps: outcome.steps, actions: actionResults })],
            );
            const failures = await db.query(
                `UPDATE automation_rules SET last_execution_at = now(), last_execution_status = $2,
                        consecutive_failures = CASE WHEN $2 = 'SUCCEEDED' THEN 0 ELSE consecutive_failures + 1 END
                  WHERE rule_id = $1 RETURNING consecutive_failures`,
                [rule.rule_id, status],
            );
            if (status !== "SUCCEEDED") this.counters.failed += 1;
            if (failures.rows[0] && failures.rows[0].consecutive_failures >= AUTO_PAUSE_AFTER_FAILURES) {
                await this.autoPause(rule);
            }
        } catch (error) {
            this.noteError(error);
        }
        this.announce(rule, row, event, status, summary, errorCode);
    }

    async autoPause(rule) {
        await db.query("UPDATE automation_rules SET status = 'PAUSED', updated_at = now() WHERE rule_id = $1 AND status = 'ENABLED'", [rule.rule_id]);
        await audit.record({ user: null, action: "automation.auto_paused", resourceType: "automation_rule", resourceId: rule.rule_id, payload: { reason: `${AUTO_PAUSE_AFTER_FAILURES} consecutive failures` } });
        this.rules.delete(rule.rule_id);
        log.warn("automation.auto_paused", { rule_id: rule.rule_id });
        this.emit("automation_rule", { rule_id: rule.rule_id, status: "PAUSED" });
    }

    async runAction(action, context) {
        const { publisher, rule, event } = context;
        const required = rbac.ACTION_PERMISSIONS[action.kind];
        // The publisher's authority is re-checked at execution time.
        if (!publisher || !publisher.active || !publisher.permissions.has(required)) {
            throw Object.assign(new Error("The rule publisher no longer holds the permission for this action."), { code: "PUBLISHER_NOT_AUTHORIZED" });
        }
        const config = action.config;
        const automationIssuer = { id: publisher.id, username: `automation:${rule.name}`.slice(0, 100) };
        switch (action.kind) {
            case "create_notification": {
                const notificationId = crypto.randomUUID();
                await withTimeout(db.query(
                    `INSERT INTO notifications (notification_id, severity, title, message, machine_id, rule_id, execution_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [notificationId, config.severity, config.title, config.message || "", event.machine_id, rule.rule_id, context.executionId],
                ), ACTION_TIMEOUT_MS);
                this.emit("notification", { notification_id: notificationId, severity: config.severity, title: config.title, message: config.message || "", machine_id: event.machine_id, rule_id: rule.rule_id, created_at: new Date().toISOString() });
                return { detail: notificationId };
            }
            case "write_event": {
                await withTimeout(db.query(
                    `INSERT INTO machine_events (machine_id, event_type, details_json, triggered_by)
                     VALUES ($1, $2, $3::jsonb, $4)`,
                    [event.machine_id, config.event_type, JSON.stringify({ message: config.message || "", rule_id: rule.rule_id, execution_id: context.executionId, trigger_event_id: event.event_id }), `automation:${rule.rule_id}`],
                ), ACTION_TIMEOUT_MS);
                return { detail: config.event_type };
            }
            case "acknowledge_alarm": {
                if (!event.alarm_id) throw Object.assign(new Error("Trigger event has no alarm."), { code: "NO_ALARM" });
                const alarm = await withTimeout(this.alarms.acknowledge(event.alarm_id, { id: publisher.id, username: automationIssuer.username }, `Acknowledged by rule ${rule.name}`), ACTION_TIMEOUT_MS);
                return { status: "SUCCEEDED", detail: alarm ? "acknowledged" : "already acknowledged or resolved" };
            }
            case "set_profile":
            case "machine_command": {
                const isProfile = action.kind === "set_profile";
                const machineId = isProfile ? null : config.target === "trigger" ? event.machine_id : config.target;
                const command = await this.commands.request({
                    scope: isProfile ? "FACTORY" : "MACHINE",
                    machineId,
                    action: isProfile ? "SET_PROFILE" : config.action,
                    params: isProfile ? { profile: config.profile } : {},
                    issuer: automationIssuer,
                    origin: "AUTOMATION",
                    executionId: context.executionId,
                    correlationId: context.correlationId,
                });
                if (command.status === "PUBLISH_FAILED") throw Object.assign(new Error("Broker unavailable"), { code: "PUBLISH_FAILED" });
                // ACK is not completion: wait for the correlated outcome.
                const final = await this.commands.waitForOutcome(command.command_id, this.commandTimeoutMs + 2000);
                if (!final || final.status === "TIMED_OUT") {
                    throw Object.assign(new Error(`No result for command ${command.command_id}`), { code: "TIMED_OUT" });
                }
                if (final.status !== "COMPLETED") {
                    throw Object.assign(new Error(`Command ${final.status.toLowerCase()}: ${final.reason_code || "unknown"}`), { code: "COMMAND_FAILED" });
                }
                return { detail: command.command_id };
            }
            default:
                throw Object.assign(new Error("Action is not allowlisted."), { code: "ACTION_NOT_ALLOWED" });
        }
    }

    announce(rule, row, event, status, summary, errorCode) {
        this.emit("automation_execution", {
            schema_version: 1,
            event_id: `automation-${row.execution_id}-${status}`,
            execution_id: row.execution_id,
            rule_id: rule.rule_id,
            rule_name: rule.name,
            rule_version: rule.published_version,
            trigger_event_id: event.event_id,
            correlation_id: row.correlation_id,
            status,
            summary,
            error_code: errorCode || undefined,
            started_at: new Date(row.started_at).toISOString(),
            completed_at: new Date().toISOString(),
        });
    }

    noteError(error) {
        this.lastError = error;
        this.lastErrorAt = new Date();
        log.error("automation.persist_failed", { error });
    }

    stats() {
        return { ...this.counters, enabled_rules: this.rules.size, queue: this.limiter.queue.length, active: this.limiter.active };
    }
}

module.exports = { AutomationEngine, Limiter, withTimeout };
