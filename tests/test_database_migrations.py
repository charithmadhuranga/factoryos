from pathlib import Path
import re

from pglast import parse_sql


ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "database" / "migrations"


def test_migrations_are_ordered_and_include_timescale_and_application_schema():
    files = sorted(MIGRATIONS.glob("[0-9][0-9][0-9]_*.sql"))
    assert [path.name for path in files] == [
        "001_timescale_extension.sql",
        "002_application_schema.sql",
        "003_application_runtime.sql",
        "004_app_role_permission_sync.sql",
    ]

    extension_sql = files[0].read_text().lower()
    schema_sql = files[1].read_text().lower()
    for path in files:
        parse_sql(path.read_text())
    assert "create extension if not exists timescaledb" in extension_sql
    for table in (
        "roles",
        "users",
        "user_sessions",
        "machines",
        "devices",
        "sensors",
        "ingested_events",
        "telemetry",
        "alarms",
        "alarm_transitions",
        "machine_events",
        "maintenance",
        "production_records",
        "energy_records",
        "audit_logs",
        "automation_rules",
        "automation_rule_versions",
        "automation_executions",
        "event_outbox",
        "system_settings",
    ):
        assert f"create table {table}" in schema_sql


def test_timeseries_and_automation_have_duplicate_and_retention_controls():
    schema_sql = (MIGRATIONS / "002_application_schema.sql").read_text().lower()
    assert "create_hypertable(" in schema_sql
    assert "create materialized view telemetry_hourly" in schema_sql
    assert "add_continuous_aggregate_policy(" in schema_sql
    assert "add_compression_policy(" in schema_sql
    assert "add_retention_policy(" in schema_sql
    assert "source_event_id text primary key" in schema_sql
    assert "unique (rule_id, rule_version, trigger_event_id)" in schema_sql
    assert "'telemetry.retention_days', '365'" in schema_sql
    assert "'telemetry.compression_after_days', '7'" in schema_sql


def test_alarm_and_operational_constraints_are_present():
    schema_sql = re.sub(
        r"\s+",
        " ",
        (MIGRATIONS / "002_application_schema.sql").read_text().lower(),
    )
    assert "check (status in ('active', 'acknowledged', 'resolved'))" in schema_sql
    assert "check (transition in ('active', 'acknowledged', 'resolved'))" in schema_sql
    assert "check (units_produced >= 0)" in schema_sql
    assert (
        "constraint production_units_consistent check "
        "( good_units + scrap_units <= units_produced )"
    ) in schema_sql
    assert "check (cost is null or cost >= 0)" in schema_sql
    assert "(acknowledged_at is null) = (acknowledged_by is null)" in schema_sql


def _app_role_grants():
    """(operation, table) pairs granted to factoryos_app across all migrations."""
    granted = set()
    sql = " ".join(path.read_text() for path in sorted(MIGRATIONS.glob("*.sql")))
    sql = re.sub(r"--[^\n]*", " ", sql)
    for operations, tables in re.findall(
        r"GRANT\s+([A-Z ,()_a-z]+?)\s+ON\s+([a-z_,\s]+?)\s+TO\s+factoryos_app", sql
    ):
        if "ALL" in operations or "SCHEMA" in tables or "SEQUENCES" in tables:
            continue
        ops = {op for op in ("INSERT", "UPDATE", "DELETE") if op in operations}
        for table in re.split(r"[,\s]+", tables.strip()):
            granted.update((op, table) for op in ops)
    return granted


def test_application_role_can_write_every_table_the_runtime_writes():
    source = " ".join(
        path.read_text()
        for path in (ROOT / "nodered").glob("*/**/*.js")
        if "node_modules" not in path.parts and "test" not in path.parts
    )
    used = set()
    for op, table in re.findall(r"\b(INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)\b", source):
        used.add((op.split()[0], table))
    used.discard(("UPDATE", "set"))  # "ON CONFLICT ... DO UPDATE SET"
    assert used, "no SQL writes found in the Node-RED runtime"

    missing = sorted(used - _app_role_grants())
    assert missing == [], f"factoryos_app lacks grants for: {missing}"
