"""SQLite persistence for named workflows and resumable execution runs."""
from __future__ import annotations

import json
import logging
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Optional, Union

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATABASE = ROOT / "backend" / "workflow_builder.sqlite3"
MAX_STORAGE_JSON_BYTES = 16 * 1024 * 1024
MAX_STORED_LOGS = 500
logger = logging.getLogger(__name__)


def canonical_json(value: Any) -> str:
    encoder = json.JSONEncoder(ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    chunks = []
    size = 0
    for chunk in encoder.iterencode(value):
        size += len(chunk.encode("utf-8"))
        if size > MAX_STORAGE_JSON_BYTES:
            raise ValueError(f"JSON exceeds the {MAX_STORAGE_JSON_BYTES} byte storage limit.")
        chunks.append(chunk)
    return "".join(chunks)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class WorkflowStorage:
    def __init__(self, database: Union[str, Path] = DEFAULT_DATABASE):
        if str(database) == ":memory:":
            raise ValueError("WorkflowStorage requires a persistent file path; ':memory:' is unsupported.")
        self.database = Path(database)
        self.database.parent.mkdir(parents=True, exist_ok=True)
        self._initialize()

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(str(self.database), timeout=5)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        try:
            yield connection
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def _initialize(self) -> None:
        with self._connection() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS saved_workflows (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    definition_json TEXT NOT NULL,
                    owner_id TEXT NOT NULL DEFAULT 'local',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS workflow_runs (
                    id TEXT PRIMARY KEY,
                    workflow_id TEXT NOT NULL REFERENCES saved_workflows(id),
                    owner_id TEXT NOT NULL DEFAULT 'local',
                    original_definition_json TEXT NOT NULL,
                    definition_json TEXT NOT NULL,
                    status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
                    failed_step_id TEXT,
                    revision INTEGER NOT NULL DEFAULT 0,
                    checkpoint_index INTEGER NOT NULL DEFAULT 0,
                    results_json TEXT NOT NULL,
                    logs_json TEXT NOT NULL,
                    log_count INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS workflow_runs_workflow_id_idx
                    ON workflow_runs(workflow_id, created_at);
                CREATE INDEX IF NOT EXISTS workflow_runs_insertion_idx
                    ON workflow_runs(workflow_id);
                CREATE TABLE IF NOT EXISTS report_owners (
                    report_id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                """
            )
            workflow_columns = {row["name"] for row in connection.execute("PRAGMA table_info(saved_workflows)")}
            if "owner_id" not in workflow_columns:
                connection.execute("ALTER TABLE saved_workflows ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'local'")
            run_columns = {row["name"] for row in connection.execute("PRAGMA table_info(workflow_runs)")}
            if "owner_id" not in run_columns:
                connection.execute("ALTER TABLE workflow_runs ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'local'")
            connection.execute("CREATE INDEX IF NOT EXISTS saved_workflows_owner_idx ON saved_workflows(owner_id, updated_at)")
            connection.execute("CREATE INDEX IF NOT EXISTS workflow_runs_owner_idx ON workflow_runs(owner_id, workflow_id, created_at)")
            columns = {row["name"] for row in connection.execute("PRAGMA table_info(workflow_runs)")}
            if "revision" not in columns:
                connection.execute("ALTER TABLE workflow_runs ADD COLUMN revision INTEGER NOT NULL DEFAULT 0")
            if "log_count" not in columns:
                connection.execute("ALTER TABLE workflow_runs ADD COLUMN log_count INTEGER NOT NULL DEFAULT 0")
                # Backfill once for older databases; history reads never load blobs.
                for row in connection.execute("SELECT id, logs_json FROM workflow_runs"):
                    try:
                        logs = json.loads(row["logs_json"])
                        count = len(logs) if isinstance(logs, list) else 0
                    except (TypeError, json.JSONDecodeError):
                        count = 0
                    connection.execute("UPDATE workflow_runs SET log_count = ? WHERE id = ?", (count, row["id"]))
            if "checkpoint_index" not in columns:
                connection.execute("ALTER TABLE workflow_runs ADD COLUMN checkpoint_index INTEGER NOT NULL DEFAULT 0")
                for row in connection.execute(
                    "SELECT id, status, failed_step_id, definition_json FROM workflow_runs"
                ):
                    definition = json.loads(row["definition_json"])
                    steps = definition.get("steps", [])
                    index = len(steps) if row["status"] == "succeeded" else next(
                        (i for i, step in enumerate(steps) if step.get("id") == row["failed_step_id"]), 0
                    )
                    connection.execute("UPDATE workflow_runs SET checkpoint_index = ? WHERE id = ?", (index, row["id"]))

    def save_workflow(self, name: str, definition: dict[str, Any], owner_id: str = "local") -> dict[str, Any]:
        workflow_id = uuid.uuid4().hex
        now = _now()
        encoded = canonical_json(definition)
        with self._connection() as connection:
            connection.execute(
                "INSERT INTO saved_workflows(id, name, definition_json, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                (workflow_id, name, encoded, owner_id, now, now),
            )
        return {"workflow_id": workflow_id, "name": name, "definition": json.loads(encoded),
                "created_at": now, "updated_at": now}

    def get_workflow(self, workflow_id: str, owner_id: str = "local") -> Optional[dict[str, Any]]:
        with self._connection() as connection:
            row = connection.execute(
                "SELECT id, name, definition_json, created_at, updated_at FROM saved_workflows WHERE id = ? AND owner_id = ?",
                (workflow_id, owner_id),
            ).fetchone()
        if row is None:
            return None
        return {"workflow_id": row["id"], "name": row["name"],
                "definition": json.loads(row["definition_json"]),
                "created_at": row["created_at"], "updated_at": row["updated_at"]}

    def list_workflows(self, owner_id: str, limit: int = 50) -> list[dict[str, Any]]:
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
            raise ValueError("Workflow history limit must be between 1 and 100.")
        with self._connection() as connection:
            rows = connection.execute(
                """SELECT id, name, created_at, updated_at FROM saved_workflows
                   WHERE owner_id = ? ORDER BY rowid DESC LIMIT ?""",
                (owner_id, limit),
            ).fetchall()
        return [{"workflow_id": row["id"], "name": row["name"],
                 "created_at": row["created_at"], "updated_at": row["updated_at"]} for row in rows]

    def create_run(self, workflow_id: str, definition: dict[str, Any], owner_id: str = "local") -> str:
        run_id, now = uuid.uuid4().hex, _now()
        encoded = canonical_json(definition)
        with self._connection() as connection:
            owned = connection.execute(
                "SELECT 1 FROM saved_workflows WHERE id = ? AND owner_id = ?", (workflow_id, owner_id)
            ).fetchone()
            if owned is None:
                raise ValueError("Workflow not found for this owner.")
            connection.execute(
                """INSERT INTO workflow_runs
                   (id, workflow_id, owner_id, original_definition_json, definition_json, status,
                    failed_step_id, revision, results_json, logs_json, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, 'running', NULL, 0, '{}', '[]', ?, ?)""",
                (run_id, workflow_id, owner_id, encoded, encoded, now, now),
            )
        return run_id

    def finish_run(self, run_id: str, result: dict[str, Any]) -> None:
        status = result.get("status")
        if status not in {"succeeded", "failed"}:
            raise ValueError("Run result must be succeeded or failed.")
        with self._connection() as connection:
            row = connection.execute(
                """SELECT owner_id, definition_json, checkpoint_index, results_json, logs_json
                   FROM workflow_runs WHERE id = ? AND status = 'running'""", (run_id,)
            ).fetchone()
            if row is None:
                raise ValueError("Run is no longer in the running state.")
            definition = json.loads(row["definition_json"])
            steps = definition.get("steps", [])
            results, logs = result.get("results", {}), result.get("logs", [])
            try:
                if not isinstance(results, dict) or not isinstance(logs, list):
                    raise ValueError("Run output has an invalid shape.")
                results_json = canonical_json(results)
                logs_json = canonical_json(logs)
            except (TypeError, ValueError, OverflowError):
                from backend.engine import interrupted_result

                # The last committed prefix is authoritative. Invalid final
                # output must never erase it or invent succeeded-step logs.
                recovered = interrupted_result(
                    definition, row["checkpoint_index"], json.loads(row["results_json"]),
                    json.loads(row["logs_json"]), error="Run output could not be stored safely."
                )
                status, results, logs = recovered["status"], recovered["results"], recovered["logs"]
                results_json = row["results_json"]
                logs_json = canonical_json(logs)
            failed_step_id = logs[-1].get("step_id") if status == "failed" and logs else None
            checkpoint_index = len(steps) if status == "succeeded" else next(
                (i for i, step in enumerate(steps) if step.get("id") == failed_step_id), 0
            )
            cursor = connection.execute(
                """UPDATE workflow_runs SET status = ?, failed_step_id = ?, results_json = ?,
                   logs_json = ?, log_count = ?, checkpoint_index = ?, revision = revision + 1, updated_at = ?
                   WHERE id = ? AND status = 'running'""",
                (status, failed_step_id, results_json, logs_json,
                 len(logs) if isinstance(logs, list) else 0, checkpoint_index, _now(), run_id),
            )
            if cursor.rowcount != 1:
                raise ValueError("Run is no longer in the running state.")
            # Same transaction as the outcome, so a run recovered at startup
            # keeps its reports downloadable too.
            self._bind_reports(connection, row["owner_id"], results)

    def get_run(self, run_id: str, owner_id: Optional[str] = "local") -> Optional[dict[str, Any]]:
        if owner_id is None:
            where_clause = "id = ?"
            query_args = (run_id,)
        else:
            where_clause = "id = ? AND owner_id = ?"
            query_args = (run_id, owner_id)
        with self._connection() as connection:
            row = connection.execute(
                """SELECT id, workflow_id, original_definition_json, definition_json, status,
                          failed_step_id, revision, checkpoint_index, results_json, logs_json, created_at, updated_at
                   FROM workflow_runs WHERE """ + where_clause,
                query_args,
            ).fetchone()
        if row is None:
            return None
        return {
            "run_id": row["id"], "workflow_id": row["workflow_id"],
            "original_definition": json.loads(row["original_definition_json"]),
            "definition": json.loads(row["definition_json"]), "status": row["status"],
            "failed_step_id": row["failed_step_id"], "revision": row["revision"],
            "checkpoint_index": row["checkpoint_index"],
            "results": json.loads(row["results_json"]),
            "logs": json.loads(row["logs_json"]), "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def list_runs(self, workflow_id: str, limit: int = 50, owner_id: str = "local") -> list[dict[str, Any]]:
        """Return metadata in insertion order, without loading result or log blobs."""
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
            raise ValueError("Run history limit must be between 1 and 100.")
        with self._connection() as connection:
            rows = connection.execute(
                """SELECT id, workflow_id, status, failed_step_id, revision,
                          log_count, created_at, updated_at
                   FROM workflow_runs WHERE workflow_id = ? AND owner_id = ?
                   ORDER BY rowid DESC LIMIT ?""",
                (workflow_id, owner_id, limit),
            ).fetchall()
        return [{
            "run_id": row["id"], "workflow_id": row["workflow_id"],
            "status": row["status"], "failed_step_id": row["failed_step_id"],
            "revision": row["revision"], "log_count": row["log_count"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        } for row in rows]

    def prepare_resume(self, run_id: str, definition: dict[str, Any], expected_revision: int,
                       owner_id: str = "local") -> bool:
        """Atomically accept a resume only if its checkpoint revision is current."""
        encoded = canonical_json(definition)
        with self._connection() as connection:
            row = connection.execute(
                "SELECT failed_step_id FROM workflow_runs WHERE id = ? AND owner_id = ? AND status = 'failed' AND revision = ?",
                (run_id, owner_id, expected_revision),
            ).fetchone()
            if row is None:
                return False
            checkpoint_index = next(
                (i for i, step in enumerate(definition.get("steps", [])) if step.get("id") == row["failed_step_id"]), None
            )
            if checkpoint_index is None:
                raise ValueError("Edited workflow does not contain the failed step.")
            cursor = connection.execute(
                """UPDATE workflow_runs SET definition_json = ?, status = 'running',
                   failed_step_id = NULL, checkpoint_index = ?, revision = revision + 1, updated_at = ?
                   WHERE id = ? AND owner_id = ? AND status = 'failed' AND revision = ?""",
                (encoded, checkpoint_index, _now(), run_id, owner_id, expected_revision),
            )
        return cursor.rowcount == 1

    def register_reports(self, owner_id: str, results: dict[str, Any]) -> None:
        """Bind generated report IDs to the user who executed the workflow."""
        with self._connection() as connection:
            self._bind_reports(connection, owner_id, results)

    @staticmethod
    def _bind_reports(connection: sqlite3.Connection, owner_id: str, results: dict[str, Any]) -> None:
        report_ids = {value.get("report_id") for value in results.values()
                      if isinstance(value, dict) and isinstance(value.get("report_id"), str)
                      and re.fullmatch(r"[0-9a-f]{32}", value["report_id"])}
        connection.executemany(
            "INSERT OR IGNORE INTO report_owners(report_id, owner_id, created_at) VALUES (?, ?, ?)",
            [(report_id, owner_id, _now()) for report_id in report_ids],
        )

    def owns_report(self, report_id: str, owner_id: str) -> bool:
        with self._connection() as connection:
            return connection.execute(
                "SELECT 1 FROM report_owners WHERE report_id = ? AND owner_id = ?",
                (report_id, owner_id),
            ).fetchone() is not None

    def checkpoint_run(self, run_id: str, results: dict[str, Any], logs: list[dict[str, Any]],
                       next_step_index: int) -> None:
        """Durably store a completed prefix before the next action starts."""
        if not isinstance(results, dict) or not isinstance(logs, list) or len(logs) > MAX_STORED_LOGS:
            raise ValueError("Checkpoint results and logs are invalid.")
        if isinstance(next_step_index, bool) or not isinstance(next_step_index, int) or next_step_index < 0:
            raise ValueError("Checkpoint index is invalid.")
        results_json, logs_json = canonical_json(results), canonical_json(logs)
        with self._connection() as connection:
            row = connection.execute(
                "SELECT definition_json, checkpoint_index FROM workflow_runs WHERE id = ? AND status = 'running'",
                (run_id,),
            ).fetchone()
            if row is None:
                raise ValueError("Run is no longer in the running state.")
            step_count = len(json.loads(row["definition_json"]).get("steps", []))
            if not row["checkpoint_index"] <= next_step_index <= step_count:
                raise ValueError("Checkpoint index cannot move backward or beyond the workflow.")
            cursor = connection.execute(
                """UPDATE workflow_runs SET results_json = ?, logs_json = ?, log_count = ?,
                   checkpoint_index = ?, revision = revision + 1, updated_at = ?
                   WHERE id = ? AND status = 'running' AND checkpoint_index <= ?""",
                (results_json, logs_json, len(logs), next_step_index, _now(), run_id, next_step_index),
            )
            if cursor.rowcount != 1:
                raise ValueError("Run changed before the checkpoint could be saved.")

    def recover_interrupted_runs(self) -> int:
        """At application startup, expose interrupted runs without executing actions."""
        from backend.engine import interrupted_result

        with self._connection() as connection:
            run_ids = [row["id"] for row in connection.execute(
                "SELECT id FROM workflow_runs WHERE status = 'running'"
            ).fetchall()]
        recovered = 0
        for run_id in run_ids:
            # Startup recovery is trusted internal maintenance, so it must see
            # checkpoints for every owner. Public API reads always pass owner_id.
            try:
                run = self.get_run(run_id, owner_id=None)
                if run is None or run["status"] != "running":
                    continue
                result = interrupted_result(
                    run["definition"], run["checkpoint_index"], run["results"], run["logs"],
                    error="Execution was interrupted. Review and approve before resuming."
                )
                self.finish_run(run_id, result)
            except (KeyError, TypeError, ValueError):
                # One unreadable checkpoint must not keep the service down.
                # Without a failed step the run is visible but not resumable.
                logger.exception("Run %s has an invalid checkpoint and cannot be resumed.", run_id)
                with self._connection() as connection:
                    connection.execute(
                        """UPDATE workflow_runs SET status = 'failed', failed_step_id = NULL,
                           revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'running'""",
                        (_now(), run_id),
                    )
            recovered += 1
        return recovered
