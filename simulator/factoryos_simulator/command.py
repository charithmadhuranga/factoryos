from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
import uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from jsonschema import Draft202012Validator, FormatChecker

from .model import FactorySimulator, MachineSimulator, utc_timestamp


class CommandError(ValueError):
    """Raised when a command cannot safely be processed."""


def _command_fingerprint(command: dict[str, Any]) -> str:
    canonical = json.dumps(command, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class CommandLedger:
    """Durable QoS 1 command deduplication ledger."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        with closing(self._connect()) as connection:
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS command_ledger (
                    command_id TEXT PRIMARY KEY,
                    machine_id TEXT NOT NULL,
                    fingerprint TEXT NOT NULL,
                    responses_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """
            )
            connection.commit()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=10)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=FULL")
        return connection

    def get(self, command_id: str) -> tuple[str, list[dict[str, Any]]] | None:
        with self._lock, closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT fingerprint, responses_json FROM command_ledger WHERE command_id = ?",
                (command_id,),
            ).fetchone()
        if row is None:
            return None
        return row[0], json.loads(row[1])

    def claim(
        self,
        command_id: str,
        machine_id: str,
        fingerprint: str,
        pending_responses: list[dict[str, Any]],
    ) -> bool:
        with self._lock, closing(self._connect()) as connection:
            cursor = connection.execute(
                """
                INSERT INTO command_ledger
                    (command_id, machine_id, fingerprint, responses_json, created_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (command_id) DO NOTHING
                """,
                (
                    command_id,
                    machine_id,
                    fingerprint,
                    json.dumps(pending_responses, separators=(",", ":")),
                    utc_timestamp(),
                ),
            )
            connection.commit()
            return cursor.rowcount == 1

    def complete(self, command_id: str, responses: list[dict[str, Any]]) -> None:
        with self._lock, closing(self._connect()) as connection:
            cursor = connection.execute(
                "UPDATE command_ledger SET responses_json = ? WHERE command_id = ?",
                (json.dumps(responses, separators=(",", ":")), command_id),
            )
            if cursor.rowcount != 1:
                raise RuntimeError(f"Command ledger entry disappeared for {command_id}.")
            connection.commit()


class CommandProcessor:
    def __init__(
        self,
        simulator: FactorySimulator,
        ledger: CommandLedger,
        schema_path: Path,
        persist_machine: Callable[[MachineSimulator], None] | None = None,
        persist_factory: Callable[[FactorySimulator], None] | None = None,
    ) -> None:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        Draft202012Validator.check_schema(schema)
        self.validator = Draft202012Validator(schema, format_checker=FormatChecker())
        self.simulator = simulator
        self.ledger = ledger
        self.persist_machine = persist_machine or (lambda _machine: None)
        self.persist_factory = persist_factory or (lambda _simulator: None)
        profile_schema = json.loads(
            schema_path.with_name("simulator-profile.schema.json").read_text(
                encoding="utf-8"
            )
        )
        self.profile_validator = Draft202012Validator(
            profile_schema,
            format_checker=FormatChecker(),
        )
        self._lock = threading.RLock()

    def handle(
        self,
        command: dict[str, Any],
        emit: Callable[[dict[str, Any]], None],
    ) -> list[dict[str, Any]]:
        errors = sorted(self.validator.iter_errors(command), key=lambda error: list(error.path))
        if errors:
            raise CommandError(f"Command failed schema validation: {errors[0].message}")

        command_id = command["command_id"]
        machine_id = command["machine_id"]
        fingerprint = _command_fingerprint(command)

        with self._lock:
            machine = self.simulator.get_machine(machine_id)
            cached = self.ledger.get(command_id)
            if cached is not None:
                cached_fingerprint, responses = cached
                if cached_fingerprint != fingerprint:
                    return self._failure(command, machine, "COMMAND_ID_REUSE", emit)
                for response in responses:
                    emit(response)
                return responses

            expiry = command.get("expires_at")
            if expiry is not None and _parse_timestamp(expiry) <= datetime.now(timezone.utc):
                return self._record_failure(
                    command, machine, fingerprint, "COMMAND_EXPIRED", emit
                )

            action = command["action"]
            if action == "SET_PROFILE":
                action_allowed = machine.is_valid_profile(command["params"]["profile"])
                reason = "INVALID_PROFILE"
            else:
                action_allowed, reason = machine.transition_allowed(action)
            if not action_allowed:
                return self._record_failure(command, machine, fingerprint, reason, emit)

            ack = self._result(command, machine, "ACK")
            pending = [
                ack,
                self._result(command, machine, "FAILED", reason_code="UNKNOWN_OUTCOME"),
            ]
            if not self.ledger.claim(command_id, machine_id, fingerprint, pending):
                cached = self.ledger.get(command_id)
                if cached is None:
                    raise RuntimeError("Command ledger claim conflicted without an existing row.")
                cached_fingerprint, responses = cached
                if cached_fingerprint != fingerprint:
                    return self._failure(command, machine, "COMMAND_ID_REUSE", emit)
                for response in responses:
                    emit(response)
                return responses

            emit(ack)
            if action == "SET_PROFILE":
                machine.set_profile(command["params"]["profile"])
            else:
                changed, failure_code = machine.transition(action)
                if not changed:
                    failure = self._result(
                        command,
                        machine,
                        "FAILED",
                        reason_code=failure_code,
                    )
                    responses = [ack, failure]
                    self.ledger.complete(command_id, responses)
                    emit(failure)
                    return responses

            self.persist_machine(machine)
            completion = self._result(command, machine, "COMPLETED")
            responses = [ack, completion]
            self.ledger.complete(command_id, responses)
            emit(completion)
            return responses

    def handle_profile(
        self,
        command: dict[str, Any],
        emit: Callable[[dict[str, Any]], None],
    ) -> list[dict[str, Any]]:
        errors = sorted(
            self.profile_validator.iter_errors(command),
            key=lambda error: list(error.path),
        )
        if errors:
            raise CommandError(
                f"Profile command failed schema validation: {errors[0].message}"
            )

        command_id = command["command_id"]
        fingerprint = _command_fingerprint(command)
        with self._lock:
            cached = self.ledger.get(command_id)
            if cached is not None:
                cached_fingerprint, responses = cached
                if cached_fingerprint != fingerprint:
                    return self._profile_failure(command, "COMMAND_ID_REUSE", emit)
                for response in responses:
                    emit(response)
                return responses

            expiry = command.get("expires_at")
            if expiry is not None and _parse_timestamp(expiry) <= datetime.now(timezone.utc):
                return self._record_profile_failure(
                    command, fingerprint, "COMMAND_EXPIRED", emit
                )

            machines = list(self.simulator.machines.values())
            previous = {
                machine.config.machine_id: (machine.state.value, machine.profile)
                for machine in machines
            }
            acknowledgements = [
                self._profile_result(command, machine, "ACK")
                for machine in machines
            ]
            pending = acknowledgements + [
                self._profile_result(
                    command,
                    machine,
                    "FAILED",
                    reason_code="UNKNOWN_OUTCOME",
                )
                for machine in machines
            ]
            if not self.ledger.claim(
                command_id,
                "*",
                fingerprint,
                pending,
            ):
                cached = self.ledger.get(command_id)
                if cached is None:
                    raise RuntimeError(
                        "Profile command ledger claim conflicted without an existing row."
                    )
                cached_fingerprint, responses = cached
                if cached_fingerprint != fingerprint:
                    return self._profile_failure(command, "COMMAND_ID_REUSE", emit)
                for response in responses:
                    emit(response)
                return responses

            for acknowledgement in acknowledgements:
                emit(acknowledgement)
            self.simulator.set_profile(command["profile"])
            self.persist_factory(self.simulator)

            completions = [
                self._profile_result(command, machine, "COMPLETED")
                for machine in machines
            ]
            state_events = [
                {
                    "schema_version": 1,
                    "event_type": "STATE_CHANGED",
                    "event_id": f"sim-state-{machine.config.machine_id}-{uuid.uuid4().hex}",
                    "machine_id": machine.config.machine_id,
                    "machine_state": machine.state.value,
                    "profile": machine.profile,
                    "command_id": command_id,
                    "timestamp": utc_timestamp(),
                }
                for machine in machines
                if previous[machine.config.machine_id]
                != (machine.state.value, machine.profile)
            ]
            responses = acknowledgements + completions + state_events
            self.ledger.complete(command_id, responses)
            for response in completions + state_events:
                emit(response)
            return responses

    def _failure(
        self,
        command: dict[str, Any],
        machine: MachineSimulator,
        reason_code: str,
        emit: Callable[[dict[str, Any]], None],
    ) -> list[dict[str, Any]]:
        failure = self._result(command, machine, "FAILED", reason_code=reason_code)
        emit(failure)
        return [failure]

    def _record_failure(
        self,
        command: dict[str, Any],
        machine: MachineSimulator,
        fingerprint: str,
        reason_code: str,
        emit: Callable[[dict[str, Any]], None],
    ) -> list[dict[str, Any]]:
        failure = self._result(command, machine, "FAILED", reason_code=reason_code)
        if not self.ledger.claim(
            command["command_id"],
            command["machine_id"],
            fingerprint,
            [failure],
        ):
            cached = self.ledger.get(command["command_id"])
            if cached is None:
                raise RuntimeError("Command ledger claim conflicted without an existing row.")
            cached_fingerprint, responses = cached
            if cached_fingerprint != fingerprint:
                return self._failure(command, machine, "COMMAND_ID_REUSE", emit)
            for response in responses:
                emit(response)
            return responses
        emit(failure)
        return [failure]

    def _profile_result(
        self,
        command: dict[str, Any],
        machine: MachineSimulator,
        status: str,
        *,
        reason_code: str | None = None,
    ) -> dict[str, Any]:
        response: dict[str, Any] = {
            "schema_version": 1,
            "command_id": command["command_id"],
            "machine_id": machine.config.machine_id,
            "status": status,
            "machine_state": machine.state.value,
            "profile": machine.profile,
            "timestamp": utc_timestamp(),
        }
        if reason_code is not None:
            response["reason_code"] = reason_code
        return response

    def _profile_failure(
        self,
        command: dict[str, Any],
        reason_code: str,
        emit: Callable[[dict[str, Any]], None],
    ) -> list[dict[str, Any]]:
        responses = [
            self._profile_result(command, machine, "FAILED", reason_code=reason_code)
            for machine in self.simulator.machines.values()
        ]
        for response in responses:
            emit(response)
        return responses

    def _record_profile_failure(
        self,
        command: dict[str, Any],
        fingerprint: str,
        reason_code: str,
        emit: Callable[[dict[str, Any]], None],
    ) -> list[dict[str, Any]]:
        responses = [
            self._profile_result(command, machine, "FAILED", reason_code=reason_code)
            for machine in self.simulator.machines.values()
        ]
        if not self.ledger.claim(
            command["command_id"],
            "*",
            fingerprint,
            responses,
        ):
            cached = self.ledger.get(command["command_id"])
            if cached is None:
                raise RuntimeError(
                    "Profile failure claim conflicted without an existing row."
                )
            cached_fingerprint, cached_responses = cached
            if cached_fingerprint != fingerprint:
                return self._profile_failure(command, "COMMAND_ID_REUSE", emit)
            for response in cached_responses:
                emit(response)
            return cached_responses
        for response in responses:
            emit(response)
        return responses

    @staticmethod
    def _result(
        command: dict[str, Any],
        machine: MachineSimulator,
        status: str,
        *,
        reason_code: str | None = None,
    ) -> dict[str, Any]:
        response: dict[str, Any] = {
            "schema_version": 1,
            "command_id": command["command_id"],
            "machine_id": command["machine_id"],
            "status": status,
            "machine_state": machine.state.value,
            "timestamp": utc_timestamp(),
        }
        if reason_code is not None:
            response["reason_code"] = reason_code
        return response


def _parse_timestamp(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise CommandError("Command timestamps must include a timezone.")
    return parsed.astimezone(timezone.utc)
