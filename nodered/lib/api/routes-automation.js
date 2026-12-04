"use strict";

const crypto = require("crypto");
const audit = require("../audit");
const contracts = require("../contracts");
const db = require("../db");
const errors = require("../errors");
const rbac = require("../rbac");
const registry = require("../registry");
const definitionLib = require("../automation/definition");
const { DelayState, evaluate, toRuntimeEvents } = require("../automation/evaluate");
const v = require("./validate");

function catalog() {
    const machines = new Set(registry.machineIds());
    const sensors = new Map();
    for (const id of machines) sensors.set(id, new Set(registry.sensorsFor(id).map((row) => row.sensor_name)));
    return { machines, sensors };
}

function validateDefinition(definition) {
    if (!definition || typeof definition !== "object") throw errors.validation("definition must be an object.");
    return definitionLib.validate(definition, catalog());
}

function missingPermissions(user, validation) {
    return validation.required_permissions.filter((permission) => !rbac.has(user, permission));
}

async function loadRule(ruleId) {
    const result = await db.query(
        `SELECT r.*, cu.username AS created_by_name, uu.username AS updated_by_name
           FROM automation_rules r
           LEFT JOIN users cu ON cu.id = r.created_by LEFT JOIN users uu ON uu.id = r.updated_by
          WHERE r.rule_id = $1`,
        [ruleId],
    );
    if (!result.rowCount) throw errors.notFound("Rule");
    return result.rows[0];
}

async function loadVersion(ruleId, version) {
    const result = await db.query("SELECT * FROM automation_rule_versions WHERE rule_id = $1 AND version = $2", [ruleId, version]);
    if (!result.rowCount) throw errors.notFound("Rule version");
    return result.rows[0];
}

/** Builds a realistic sample event from current data for dry runs. */
async function sampleEvent(definition) {
    const trigger = definition.nodes.find((node) => node.type === "trigger");
    if (!trigger) throw errors.validation("The rule has no trigger.");
    const scope = trigger.config.machine_ids || [];
    const machineId = scope.includes("*") || !scope.length ? registry.machineIds()[0] : scope[0];
    const machine = registry.machine(machineId);
    switch (trigger.kind) {
        case "telemetry": {
            const row = registry.sensor(machineId, trigger.config.sensor);
            if (!row || row.last_value === null) throw errors.conflict("NO_SAMPLE", `No recent ${trigger.config.sensor} reading for ${machineId}; provide a sample event.`);
            return {
                kind: "telemetry", event_id: `dryrun-${crypto.randomUUID()}`, machine_id: machineId, sensor: trigger.config.sensor,
                fields: { value: Number(row.last_value), quality: row.last_quality, machine_state: machine.status }, origin: null,
            };
        }
        case "machine_state":
            return { kind: "machine_state", event_id: `dryrun-${crypto.randomUUID()}`, machine_id: machineId, fields: { state: machine.status, previous_state: null }, origin: null };
        case "alarm_transition": {
            const alarm = await db.query(
                "SELECT * FROM alarms WHERE ($1::text IS NULL OR machine_id = $1) ORDER BY triggered_at DESC LIMIT 1",
                [scope.includes("*") ? null : machineId],
            );
            const row = alarm.rows[0];
            if (!row) throw errors.conflict("NO_SAMPLE", "No alarms exist yet for this scope; provide a sample event.");
            return {
                kind: "alarm_transition", event_id: `dryrun-${crypto.randomUUID()}`, machine_id: row.machine_id, alarm_id: row.alarm_id,
                fields: { severity: row.severity, transition: row.status, alarm_type: row.alarm_type, value: row.last_value }, origin: null,
            };
        }
        default:
            return { kind: "offline", event_id: `dryrun-${crypto.randomUUID()}`, machine_id: machineId, fields: { age_sec: ctxStale }, origin: null };
    }
}
let ctxStale = 30;

function sampleFromRequest(sample) {
    if (!sample || typeof sample !== "object") return null;
    const kind = v.oneOf(sample.kind, definitionLib.TRIGGER_KINDS, "sample.kind");
    const machineId = v.machineId(sample.machine_id);
    if (kind === "telemetry") {
        const sensor = v.sensor(sample.sensor);
        const value = v.number(sample.value, "sample.value");
        return toRuntimeEvents("telemetry", {
            event_id: `dryrun-${crypto.randomUUID()}`, machine_id: machineId, machine_state: sample.machine_state || "RUNNING",
            measurements: { [sensor]: { value, unit: "", quality: sample.quality || "GOOD" } },
        })[0];
    }
    const fields = sample.fields && typeof sample.fields === "object" ? sample.fields : {};
    return { kind, event_id: `dryrun-${crypto.randomUUID()}`, machine_id: machineId, fields, origin: null, alarm_id: null };
}

function ruleView(row, extra = {}) {
    return {
        rule_id: row.rule_id,
        name: row.name,
        description: row.description,
        status: row.status,
        current_version: row.current_version,
        published_version: row.published_version,
        command_capable: row.command_capable,
        last_execution_at: row.last_execution_at,
        last_execution_status: row.last_execution_status,
        consecutive_failures: row.consecutive_failures,
        created_by: row.created_by_name || null,
        updated_by: row.updated_by_name || null,
        created_at: row.created_at,
        updated_at: row.updated_at,
        ...extra,
    };
}

module.exports = function routes(router, ctx, { guard }) {
    ctxStale = ctx.config.staleTimeoutSec;

    router.get("/v1/automation/catalog", guard("automation.read", async (req, res) => {
        const machines = registry.machineIds().map((id) => {
            const machine = registry.machine(id);
            return {
                machine_id: id,
                name: machine.name,
                sensors: registry.sensorsFor(id).map((row) => ({ name: row.sensor_name, unit: row.unit })),
            };
        });
        res.json({
            schema_version: 1,
            triggers: definitionLib.TRIGGER_KINDS,
            trigger_fields: definitionLib.TRIGGER_FIELDS,
            operators: definitionLib.OPERATORS,
            actions: definitionLib.ACTION_KINDS.map((kind) => ({
                kind,
                permission: rbac.ACTION_PERMISSIONS[kind],
                allowed: rbac.has(req.session.user, rbac.ACTION_PERMISSIONS[kind]),
                simulator_command: definitionLib.COMMAND_ACTIONS.has(kind),
            })),
            profiles: contracts.PROFILES,
            machines,
            limits: { max_executions_per_minute: ctx.automation.maxPerMinute, max_depth: ctx.automation.maxDepth },
        });
    }));

    router.get("/v1/automation/rules", guard("automation.read", async (req, res) => {
        const status = v.oneOf(req.query.status, ["DRAFT", "ENABLED", "PAUSED", "DISABLED", "ARCHIVED"], "status", { optional: true });
        const q = req.query.q ? v.text(req.query.q, "q", { max: 100 }) : null;
        const result = await db.query(
            `SELECT r.*, cu.username AS created_by_name, uu.username AS updated_by_name, v.definition,
                    (SELECT count(*)::int FROM automation_executions e WHERE e.rule_id = r.rule_id AND e.status IN ('FAILED', 'TIMED_OUT')
                       AND e.started_at > now() - interval '24 hours') AS failures_24h,
                    (SELECT count(*)::int FROM automation_executions e WHERE e.rule_id = r.rule_id
                       AND e.started_at > now() - interval '24 hours') AS executions_24h
               FROM automation_rules r
               JOIN automation_rule_versions v ON v.rule_id = r.rule_id AND v.version = r.current_version
               LEFT JOIN users cu ON cu.id = r.created_by LEFT JOIN users uu ON uu.id = r.updated_by
              WHERE ($1::text IS NULL OR r.status = $1) AND ($1::text IS NOT NULL OR r.status <> 'ARCHIVED')
                AND ($2::text IS NULL OR r.name ILIKE '%' || $2 || '%' OR r.description ILIKE '%' || $2 || '%')
              ORDER BY r.updated_at DESC LIMIT 200`,
            [status, q],
        );
        const rules = result.rows.map((row) => {
            const validation = validateDefinition(row.definition);
            const triggers = row.definition.nodes.filter((node) => node.type === "trigger").map((node) => node.kind);
            return ruleView(row, {
                valid: validation.valid,
                simple_compatible: validation.simple_compatible,
                summary: validation.summary,
                trigger_kinds: [...new Set(triggers)],
                action_kinds: [...new Set(row.definition.nodes.filter((node) => node.type === "action").map((node) => node.kind))],
                has_unpublished_changes: row.published_version !== null && row.published_version !== row.current_version,
                failures_24h: row.failures_24h,
                executions_24h: row.executions_24h,
            });
        });
        res.json({ rules, executor: ctx.automation.stats() });
    }));

    router.post("/v1/automation/validate", guard("automation.read", async (req, res) => {
        const body = v.body(req);
        res.json(validateDefinition(body.definition));
    }));

    router.post("/v1/automation/convert", guard("automation.read", async (req, res) => {
        const body = v.body(req);
        const to = v.oneOf(body.to, ["simple", "flow"], "to");
        if (to === "simple") {
            const validation = validateDefinition(body.definition);
            if (!validation.valid) throw errors.validation("Fix validation errors before switching modes.", { errors: validation.errors });
            try {
                const simple = definitionLib.toSimple(body.definition);
                res.json({ simple });
            } catch (error) {
                throw errors.conflict("FLOW_ONLY", "This rule uses flow-only features and stays in Flow mode. It has not been changed.", { reason: error.message });
            }
            return;
        }
        if (!body.simple || typeof body.simple !== "object") throw errors.validation("simple must be an object.");
        res.json({ definition: definitionLib.fromSimple(body.simple) });
    }));

    router.post("/v1/automation/rules", guard("automation.manage", async (req, res) => {
        const body = v.body(req);
        const name = v.text(body.name, "name", { min: 3, max: 100 });
        const description = v.text(body.description || "", "description", { max: 1000 });
        const mode = v.oneOf(body.editor_mode || "SIMPLE", ["SIMPLE", "FLOW"], "editor_mode");
        const validation = validateDefinition(body.definition);
        if (validation.errors.some((error) => error.code === "SCHEMA_INVALID")) {
            throw errors.validation("The rule definition is malformed.", { errors: validation.errors });
        }
        const ruleId = crypto.randomUUID();
        await db.tx(async (client) => {
            await client.query(
                `INSERT INTO automation_rules (rule_id, name, description, current_version, enabled, status, created_by, updated_by)
                 VALUES ($1, $2, $3, 1, false, 'DRAFT', $4, $4)`,
                [ruleId, name, description, req.session.user.id],
            );
            await client.query(
                `INSERT INTO automation_rule_versions (rule_id, version, definition, editor_mode, definition_schema_version, status, created_by)
                 VALUES ($1, 1, $2::jsonb, $3, 1, $4, $5)`,
                [ruleId, JSON.stringify(body.definition), mode, validation.valid ? "VALIDATED" : "DRAFT", req.session.user.id],
            );
            await audit.record({ client, user: req.session.user, action: "automation.created", resourceType: "automation_rule", resourceId: ruleId, payload: { name, version: 1 }, ip: req.clientIp });
        });
        res.status(201).json({ rule: ruleView(await loadRule(ruleId)), validation });
    }));

    router.get("/v1/automation/rules/:id", guard("automation.read", async (req, res) => {
        const ruleId = v.uuid(req.params.id, "rule id");
        const rule = await loadRule(ruleId);
        const current = await loadVersion(ruleId, rule.current_version);
        const published = rule.published_version ? await loadVersion(ruleId, rule.published_version) : null;
        const versions = await db.query(
            `SELECT v.version, v.status, v.editor_mode, v.created_at, u.username AS created_by
               FROM automation_rule_versions v LEFT JOIN users u ON u.id = v.created_by
              WHERE v.rule_id = $1 ORDER BY v.version DESC LIMIT 50`,
            [ruleId],
        );
        res.json({
            rule: ruleView(rule),
            definition: current.definition,
            editor_mode: current.editor_mode,
            validation: validateDefinition(current.definition),
            published_definition: published ? published.definition : null,
            versions: versions.rows,
        });
    }));

    router.put("/v1/automation/rules/:id", guard("automation.manage", async (req, res) => {
        const ruleId = v.uuid(req.params.id, "rule id");
        const body = v.body(req);
        const baseVersion = v.int(body.base_version, "base_version", { min: 1 });
        const name = v.text(body.name, "name", { min: 3, max: 100 });
        const description = v.text(body.description || "", "description", { max: 1000 });
        const mode = v.oneOf(body.editor_mode || "FLOW", ["SIMPLE", "FLOW"], "editor_mode");
        const validation = validateDefinition(body.definition);
        if (validation.errors.some((error) => error.code === "SCHEMA_INVALID")) {
            throw errors.validation("The rule definition is malformed.", { errors: validation.errors });
        }
        if (mode === "SIMPLE" && validation.valid && !validation.simple_compatible) {
            throw errors.validation("This definition cannot be represented in Simple mode; save it in Flow mode.");
        }
        const version = await db.tx(async (client) => {
            const locked = await client.query("SELECT current_version, status FROM automation_rules WHERE rule_id = $1 FOR UPDATE", [ruleId]);
            if (!locked.rowCount) throw errors.notFound("Rule");
            if (locked.rows[0].status === "ARCHIVED") throw errors.conflict("RULE_ARCHIVED", "Archived rules cannot be edited.");
            if (locked.rows[0].current_version !== baseVersion) {
                throw errors.conflict("VERSION_CONFLICT", "The rule was changed by someone else. Reload to see the latest version.", { current_version: locked.rows[0].current_version });
            }
            const next = baseVersion + 1;
            await client.query(
                `INSERT INTO automation_rule_versions (rule_id, version, definition, editor_mode, definition_schema_version, status, created_by)
                 VALUES ($1, $2, $3::jsonb, $4, 1, $5, $6)`,
                [ruleId, next, JSON.stringify(body.definition), mode, validation.valid ? "VALIDATED" : "DRAFT", req.session.user.id],
            );
            // Saving a draft never changes the executing (published) version.
            await client.query(
                "UPDATE automation_rules SET current_version = $2, name = $3, description = $4, updated_at = now() WHERE rule_id = $1",
                [ruleId, next, name, description],
            );
            await audit.record({ client, user: req.session.user, action: "automation.draft_saved", resourceType: "automation_rule", resourceId: ruleId, payload: { version: next, valid: validation.valid }, ip: req.clientIp });
            return next;
        });
        res.json({ rule: ruleView(await loadRule(ruleId)), version, validation });
    }));

    router.post("/v1/automation/rules/:id/dry-run", guard("automation.read", async (req, res) => {
        const ruleId = v.uuid(req.params.id, "rule id");
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const rule = await loadRule(ruleId);
        const version = body.version ? v.int(body.version, "version", { min: 1 }) : rule.current_version;
        const definition = body.definition || (await loadVersion(ruleId, version)).definition;
        const validation = validateDefinition(definition);
        if (!validation.valid) throw errors.validation("Fix validation errors before testing.", { errors: validation.errors });
        const event = sampleFromRequest(body.sample) || (await sampleEvent(definition));
        // Dry run: throwaway delay state, no persistence, no actions executed.
        const result = evaluate(definition, event, { ruleKey: "dry-run", delayState: new DelayState(), dryRun: true });
        await audit.record({ user: req.session.user, action: "automation.dry_run", resourceType: "automation_rule", resourceId: ruleId, payload: { version, matched: result.matched, actions: result.actions.length }, ip: req.clientIp });
        res.json({
            dry_run: true,
            side_effects: "none",
            event: { kind: event.kind, machine_id: event.machine_id, sensor: event.sensor || null, fields: event.fields },
            matched: result.matched,
            steps: result.steps,
            would_execute: result.actions.map((action) => ({ node_id: action.id, kind: action.kind, description: definitionLib.describeNode(action), simulator_command: definitionLib.COMMAND_ACTIONS.has(action.kind) })),
        });
    }));

    router.post("/v1/automation/rules/:id/publish", guard("automation.manage", async (req, res) => {
        const ruleId = v.uuid(req.params.id, "rule id");
        const body = v.body(req);
        const rule = await loadRule(ruleId);
        if (rule.status === "ARCHIVED") throw errors.conflict("RULE_ARCHIVED", "Archived rules cannot be enabled.");
        const version = v.int(body.version, "version", { min: 1 });
        if (version !== rule.current_version) throw errors.conflict("VERSION_CONFLICT", "Publish the latest saved version.", { current_version: rule.current_version });
        const versionRow = await loadVersion(ruleId, version);
        const validation = validateDefinition(versionRow.definition);
        if (!validation.valid) throw errors.validation("The rule is not valid and cannot be enabled.", { errors: validation.errors });
        const missing = missingPermissions(req.session.user, validation);
        if (missing.length) throw new errors.ApiError(403, "PERMISSION_DENIED", "Your role cannot enable a rule with these actions.", { missing });
        if (validation.command_capable && body.confirm_simulator_commands !== true) {
            throw new errors.ApiError(428, "CONFIRMATION_REQUIRED", "This rule can send simulator commands. Confirm the simulator-only scope to enable it.", { summary: validation.summary });
        }
        await db.tx(async (client) => {
            await client.query("UPDATE automation_rule_versions SET status = 'ARCHIVED' WHERE rule_id = $1 AND status = 'PUBLISHED'", [ruleId]);
            await client.query("UPDATE automation_rule_versions SET status = 'PUBLISHED' WHERE rule_id = $1 AND version = $2", [ruleId, version]);
            await client.query(
                `UPDATE automation_rules SET published_version = $2, status = 'ENABLED', enabled = true, command_capable = $3,
                        updated_by = $4, consecutive_failures = 0, updated_at = now() WHERE rule_id = $1`,
                [ruleId, version, validation.command_capable, req.session.user.id],
            );
            await audit.record({ client, user: req.session.user, action: "automation.enabled", resourceType: "automation_rule", resourceId: ruleId, payload: { version, command_capable: validation.command_capable, confirmed: body.confirm_simulator_commands === true, summary: validation.summary }, ip: req.clientIp });
        });
        await ctx.automation.reload();
        ctx.realtime.broadcast("automation_rule", { rule_id: ruleId, status: "ENABLED", version });
        res.json({ rule: ruleView(await loadRule(ruleId)), validation });
    }));

    const transition = (name, from, to, auditAction) => router.post(`/v1/automation/rules/:id/${name}`, guard("automation.manage", async (req, res) => {
        const ruleId = v.uuid(req.params.id, "rule id");
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const rule = await loadRule(ruleId);
        if (!from.includes(rule.status)) throw errors.conflict("INVALID_RULE_STATE", `Cannot ${name} a rule that is ${rule.status.toLowerCase()}.`);
        if (to === "ENABLED") {
            if (!rule.published_version) throw errors.conflict("NOT_PUBLISHED", "Publish the rule before resuming it.");
            const validation = validateDefinition((await loadVersion(ruleId, rule.published_version)).definition);
            const missing = missingPermissions(req.session.user, validation);
            if (missing.length) throw new errors.ApiError(403, "PERMISSION_DENIED", "Your role cannot resume a rule with these actions.", { missing });
            if (validation.command_capable && body.confirm_simulator_commands !== true) {
                throw new errors.ApiError(428, "CONFIRMATION_REQUIRED", "Confirm the simulator-only scope to resume this command-capable rule.", { summary: validation.summary });
            }
        }
        await db.tx(async (client) => {
            await client.query(
                `UPDATE automation_rules SET status = $2, enabled = ($2 = 'ENABLED'), updated_at = now(),
                        updated_by = CASE WHEN $2 = 'ENABLED' THEN $3 ELSE updated_by END,
                        consecutive_failures = CASE WHEN $2 = 'ENABLED' THEN 0 ELSE consecutive_failures END
                  WHERE rule_id = $1`,
                [ruleId, to, req.session.user.id],
            );
            await audit.record({ client, user: req.session.user, action: auditAction, resourceType: "automation_rule", resourceId: ruleId, payload: { from: rule.status, to }, ip: req.clientIp });
        });
        await ctx.automation.reload();
        ctx.realtime.broadcast("automation_rule", { rule_id: ruleId, status: to });
        res.json({ rule: ruleView(await loadRule(ruleId)) });
    }));
    transition("pause", ["ENABLED"], "PAUSED", "automation.paused");
    transition("resume", ["PAUSED", "DISABLED"], "ENABLED", "automation.resumed");
    transition("disable", ["ENABLED", "PAUSED"], "DISABLED", "automation.disabled");
    transition("archive", ["DRAFT", "DISABLED", "PAUSED"], "ARCHIVED", "automation.archived");

    router.post("/v1/automation/rules/:id/duplicate", guard("automation.manage", async (req, res) => {
        const ruleId = v.uuid(req.params.id, "rule id");
        const rule = await loadRule(ruleId);
        const current = await loadVersion(ruleId, rule.current_version);
        const newId = crypto.randomUUID();
        await db.tx(async (client) => {
            await client.query(
                `INSERT INTO automation_rules (rule_id, name, description, current_version, enabled, status, created_by, updated_by)
                 VALUES ($1, $2, $3, 1, false, 'DRAFT', $4, $4)`,
                [newId, `${rule.name} (copy)`.slice(0, 100), rule.description, req.session.user.id],
            );
            await client.query(
                `INSERT INTO automation_rule_versions (rule_id, version, definition, editor_mode, definition_schema_version, status, created_by)
                 VALUES ($1, 1, $2::jsonb, $3, 1, 'DRAFT', $4)`,
                [newId, JSON.stringify(current.definition), current.editor_mode, req.session.user.id],
            );
            await audit.record({ client, user: req.session.user, action: "automation.duplicated", resourceType: "automation_rule", resourceId: newId, payload: { source: ruleId }, ip: req.clientIp });
        });
        res.status(201).json({ rule: ruleView(await loadRule(newId)) });
    }));

    const executions = async (req, res, ruleId) => {
        const status = v.oneOf(req.query.status, ["MATCHED", "SKIPPED", "SUCCEEDED", "FAILED", "TIMED_OUT"], "status", { optional: true });
        const { size, offset, page } = v.page(req.query, { maxSize: 100, defaultSize: 25 });
        const result = await db.query(
            `SELECT e.execution_id, e.rule_id, r.name AS rule_name, e.rule_version, e.trigger_event_id, e.trigger_type,
                    e.correlation_id, e.status, e.error_code, e.result_json, e.depth, e.started_at, e.completed_at,
                    extract(epoch FROM (e.completed_at - e.started_at)) * 1000 AS duration_ms
               FROM automation_executions e JOIN automation_rules r ON r.rule_id = e.rule_id
              WHERE ($1::uuid IS NULL OR e.rule_id = $1) AND ($2::text IS NULL OR e.status = $2)
              ORDER BY e.started_at DESC LIMIT $3 OFFSET $4`,
            [ruleId, status, size, offset],
        );
        res.json({ executions: result.rows, page, page_size: size });
    };
    router.get("/v1/automation/rules/:id/executions", guard("automation.read", async (req, res) => executions(req, res, v.uuid(req.params.id, "rule id"))));
    router.get("/v1/automation/executions", guard("automation.read", async (req, res) => executions(req, res, null)));
};
