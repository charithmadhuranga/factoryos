from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import closing
from pathlib import Path

from .model import FactorySimulator, MachineSimulator, utc_timestamp


class SimulatorStateStore:
    """Persists simulated state and cumulative counters across container restarts."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        with closing(self._connect()) as connection:
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS simulator_machine_state (
                    machine_id TEXT PRIMARY KEY,
                    snapshot_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )
            connection.commit()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=10)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=FULL")
        return connection

    def restore(
        self, simulator: FactorySimulator, *, ignore: frozenset[str] = frozenset()
    ) -> None:
        """Restores saved machines. IDs in ``ignore`` stay stored but are not loaded."""
        with self._lock, closing(self._connect()) as connection:
            rows = connection.execute(
                "SELECT machine_id, snapshot_json FROM simulator_machine_state"
            ).fetchall()
        snapshots = {
            machine_id: json.loads(snapshot_json)
            for machine_id, snapshot_json in rows
            if machine_id not in ignore
        }
        simulator.restore(snapshots)

    def save(self, simulator: FactorySimulator) -> None:
        snapshots = simulator.snapshots()
        now = utc_timestamp()
        with self._lock, closing(self._connect()) as connection:
            connection.executemany(
                """
                INSERT INTO simulator_machine_state (machine_id, snapshot_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT (machine_id) DO UPDATE SET
                    snapshot_json = excluded.snapshot_json,
                    updated_at = excluded.updated_at
                """,
                [
                    (
                        machine_id,
                        json.dumps(snapshot, sort_keys=True, separators=(",", ":")),
                        now,
                    )
                    for machine_id, snapshot in snapshots.items()
                ],
            )
            connection.commit()

    def save_machine(self, machine: MachineSimulator) -> None:
        snapshot = machine.snapshot()
        with self._lock, closing(self._connect()) as connection:
            connection.execute(
                """
                INSERT INTO simulator_machine_state (machine_id, snapshot_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT (machine_id) DO UPDATE SET
                    snapshot_json = excluded.snapshot_json,
                    updated_at = excluded.updated_at
                """,
                (
                    machine.config.machine_id,
                    json.dumps(snapshot, sort_keys=True, separators=(",", ":")),
                    utc_timestamp(),
                ),
            )
            connection.commit()

    def snapshot_count(self) -> int:
        with self._lock, closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT count(*) FROM simulator_machine_state"
            ).fetchone()
        return int(row[0])

