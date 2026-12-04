# Authoring automation rules

Rules run on the server, inside Node-RED. The dashboard only edits and observes them. Every rule, whichever editor created it, is one versioned graph ([`contracts/v1/automation-rule.schema.json`](../contracts/v1/automation-rule.schema.json)) of four node types:

| Node | Kinds / settings |
|---|---|
| **Trigger** | `telemetry` (machine scope and sensor), `machine_state` (optional state filter), `alarm_transition` (optional transitions and severities), `offline` (data went stale) |
| **Condition** | `field operator value`; the available fields depend on the trigger. Operators: `= ≠ > ≥ < ≤` (only `=`/`≠` for enumerations) |
| **Delay** | `duration` (the condition must keep matching for *n* s, per machine) or `debounce` (at most once per *n* s) |
| **Action** | `create_notification`, `write_event`, `acknowledge_alarm` (alarm triggers only), `set_profile`*, `machine_command`* (START / STOP / RESET_FAULT; target is the triggering machine or a fixed machine) |

\* Simulator-command actions. Publishing a rule that contains one requires explicit confirmation of the simulator-only scope (HTTP 428 until confirmed). The publisher must also hold the action's permission (`simulator.profile` / `simulator.control`); this is checked again at every execution.

## Simple vs Flow mode

- **Simple mode** has four steps: When → And if → For → Then. It is one trigger, a chain of conditions, at most one delay, then one or more actions.
- **Flow mode** is a node canvas. You can add nodes from the toolbar, drag from a node's right port to another node's left port to connect them, select a node or edge and press Delete, use Ctrl+Z to undo, scroll to zoom, drag the background to pan, and press Fit. The node list beside the canvas gives keyboard access.
- Switching Flow → Simple works only for graphs Simple mode can represent. Otherwise the server answers `FLOW_ONLY` and the rule stays unchanged in Flow mode. Simple → Flow is always lossless.

## Lifecycle

1. **Save draft.** Every save creates a new version. The published version keeps running until you publish again. Saves use optimistic locking (`VERSION_CONFLICT` if someone else saved first).
2. **Test (dry run).** Evaluates against a sample value or the latest real reading. It shows each step's result and the actions it *would* run. It has no side effects.
3. **Publish & enable.** The server re-validates and checks permissions, and asks for confirmation when the rule can send commands.
4. **Pause / Resume / Disable / Archive.** Archived rules are read-only.

## Safeguards

| Guard | Behavior |
|---|---|
| Idempotency | One execution per (rule, version, trigger event); duplicate MQTT deliveries are skipped |
| Cooldown | `settings.cooldown_sec` after a run, per machine |
| Rate limit | `settings.max_executions_per_minute` (≤ 30, the system limit) |
| Loop prevention | Events caused by automation carry origin and depth. A rule never re-triggers itself (`SELF_TRIGGER`), and chains stop at depth 3 (`LOOP_DEPTH`) |
| Concurrency | At most 4 executions at once, with a bounded queue of 200 |
| Timeouts | Actions time out; command actions wait for the simulator's correlated result (ACK is not success) |
| Auto-pause | 10 consecutive failures pause the rule |

Every outcome is stored and shown in **Execution history**: `SUCCEEDED`, `FAILED`, `TIMED_OUT` (outcome unknown), or `SKIPPED` with the reason.

## Example

The rule "When M001 temperature > 78 °C for 10 s, notify and stop the machine" is created by `make demo-scenario SCENARIO=automation`:

```json
{
  "schema_version": 1,
  "nodes": [
    {"id": "trigger", "type": "trigger", "kind": "telemetry", "config": {"machine_ids": ["M001"], "sensor": "temperature"}},
    {"id": "condition1", "type": "condition", "config": {"field": "value", "operator": "gt", "value": 78}},
    {"id": "delay1", "type": "delay", "config": {"mode": "duration", "seconds": 10}},
    {"id": "action1", "type": "action", "kind": "create_notification", "config": {"severity": "WARNING", "title": "Overheating — stopping machine"}},
    {"id": "action2", "type": "action", "kind": "machine_command", "config": {"action": "STOP", "target": "trigger"}}
  ],
  "edges": [
    {"from": "trigger", "to": "condition1"}, {"from": "condition1", "to": "delay1"},
    {"from": "delay1", "to": "action1"}, {"from": "delay1", "to": "action2"}
  ],
  "settings": {"cooldown_sec": 300}
}
```
