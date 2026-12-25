import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend.engine import validate_resume_checkpoint
from backend.storage import WorkflowStorage


def definition():
    return {"approved": True, "steps": [
        {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
        {"id": "step-2", "action": "calculate_stats", "params": {"source_step": "step-1", "column": "score"}},
    ]}


class InterruptionStorageTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / "runs.sqlite3"
        self.store = WorkflowStorage(self.path)
        self.workflow = definition()
        self.workflow_id = self.store.save_workflow("Interruption", self.workflow)["workflow_id"]
        self.run_id = self.store.create_run(self.workflow_id, self.workflow)

    def tearDown(self):
        self.directory.cleanup()

    def test_reopened_storage_recovers_interrupted_prefix_without_executing(self):
        results = {"step-1": [{"score": "57"}]}
        logs = [{"step_id": "step-1", "action": "load_csv", "status": "succeeded"}]
        self.store.checkpoint_run(self.run_id, results, logs, 1)

        reopened = WorkflowStorage(self.path)
        self.assertEqual(reopened.recover_interrupted_runs(), 1)
        recovered = reopened.get_run(self.run_id)
        self.assertEqual(recovered["status"], "failed")
        self.assertEqual(recovered["checkpoint_index"], 1)
        self.assertEqual(recovered["failed_step_id"], "step-2")
        self.assertEqual(recovered["results"], results)
        self.assertEqual(recovered["logs"][:-1], logs)
        self.assertIn("interrupted", recovered["logs"][-1]["error"])
        self.assertEqual(reopened.list_runs(self.workflow_id)[0]["log_count"], 2)
        self.assertEqual(reopened.recover_interrupted_runs(), 0)

    def test_final_checkpoint_recovers_as_successful(self):
        results = {"step-1": [{"score": "57"}], "step-2": {"average": 57}}
        logs = [{"step_id": "step-1", "action": "load_csv", "status": "succeeded"},
                {"step_id": "step-2", "action": "calculate_stats", "status": "succeeded"}]
        self.store.checkpoint_run(self.run_id, results, logs, 2)
        self.store.recover_interrupted_runs()
        run = self.store.get_run(self.run_id)
        self.assertEqual(run["status"], "succeeded")
        self.assertEqual(run["checkpoint_index"], 2)
        self.assertIsNone(run["failed_step_id"])
        self.assertEqual(run["results"], results)
        self.assertEqual(run["logs"], logs)

    def test_run_without_checkpoint_recovers_at_first_step(self):
        self.store.recover_interrupted_runs()
        run = self.store.get_run(self.run_id)
        self.assertEqual(run["status"], "failed")
        self.assertEqual(run["failed_step_id"], "step-1")
        self.assertEqual(run["checkpoint_index"], 0)
        self.assertEqual(run["results"], {})

    def test_checkpoint_rejects_backward_out_of_range_and_non_finite_state(self):
        self.store.checkpoint_run(self.run_id, {"step-1": []}, [], 1)
        for index in (0, 3, True):
            with self.subTest(index=index), self.assertRaises(ValueError):
                self.store.checkpoint_run(self.run_id, {}, [], index)
        with self.assertRaises(ValueError):
            self.store.checkpoint_run(self.run_id, {"bad": float("nan")}, [], 1)
        run = self.store.get_run(self.run_id)
        self.assertEqual(run["checkpoint_index"], 1)
        self.assertEqual(run["results"], {"step-1": []})

    def test_prepare_resume_derives_legacy_failed_index_and_preserves_prefix(self):
        results = {"step-1": [{"score": "57"}]}
        logs = [{"step_id": "step-1", "action": "load_csv", "status": "succeeded"},
                {"step_id": "step-2", "action": "calculate_stats", "status": "failed", "error": "test"}]
        self.store.finish_run(self.run_id, {"status": "failed", "results": results, "logs": logs})
        run = self.store.get_run(self.run_id)
        self.assertEqual(run["checkpoint_index"], 1)
        with sqlite3.connect(self.path) as connection:
            connection.execute("UPDATE workflow_runs SET checkpoint_index = 0 WHERE id = ?", (self.run_id,))
        self.assertTrue(self.store.prepare_resume(self.run_id, self.workflow, run["revision"]))
        resumed = self.store.get_run(self.run_id)
        self.assertEqual(resumed["checkpoint_index"], 1)
        self.assertEqual(resumed["results"], results)
        self.assertEqual(resumed["logs"], logs)

    def test_serialization_failure_preserves_durable_prefix_and_resumability(self):
        results = {"step-1": [{"score": "57"}]}
        logs = [{"step_id": "step-1", "action": "load_csv", "status": "succeeded"}]
        self.store.checkpoint_run(self.run_id, results, logs, 1)
        with patch("backend.storage.MAX_STORAGE_JSON_BYTES", 512):
            self.store.finish_run(self.run_id, {
                "status": "succeeded", "results": {**results, "step-2": "x" * 2000},
                "logs": logs + [{"step_id": "step-2", "action": "calculate_stats", "status": "succeeded"}],
            })
        run = self.store.get_run(self.run_id)
        self.assertEqual(run["status"], "failed")
        self.assertEqual(run["results"], results)
        self.assertEqual(run["logs"][:-1], logs)
        self.assertIn("could not be stored", run["logs"][-1]["error"])
        validate_resume_checkpoint(self.workflow, run["checkpoint_index"], run["results"], run["logs"])

    def test_serialization_failure_uses_complete_durable_result(self):
        results = {"step-1": [{"score": "57"}], "step-2": {"average": 57}}
        logs = [{"step_id": "step-1", "action": "load_csv", "status": "succeeded"},
                {"step_id": "step-2", "action": "calculate_stats", "status": "succeeded"}]
        self.store.checkpoint_run(self.run_id, results, logs, 2)
        self.store.finish_run(self.run_id, {"status": "succeeded", "results": {"bad": float("nan")}, "logs": []})
        run = self.store.get_run(self.run_id)
        self.assertEqual(run["status"], "succeeded")
        self.assertEqual(run["results"], results)
        self.assertEqual(run["logs"], logs)

    def test_recovery_skips_unselected_branch_before_marking_failure(self):
        workflow = {"approved": True, "steps": self.workflow["steps"] + [
            {"id": "step-3", "action": "if_else", "params": {
                "condition": {"source_step": "step-2", "field": "average", "operator": "lt", "value": 0},
                "true_branch": ["step-4"], "false_branch": ["step-5"],
            }},
            {"id": "step-4", "action": "filter_rows", "params": {
                "source_step": "step-1", "column": "score", "operator": "lt", "value": 40,
            }},
            {"id": "step-5", "action": "filter_rows", "params": {
                "source_step": "step-1", "column": "score", "operator": "gte", "value": 40,
            }},
        ]}
        workflow_id = self.store.save_workflow("Branch interruption", workflow)["workflow_id"]
        run_id = self.store.create_run(workflow_id, workflow)
        results = {"step-1": [{"score": "57"}], "step-2": {"average": 57}, "step-3": {"matched": False}}
        logs = [{"step_id": step["id"], "action": step["action"], "status": "succeeded"}
                for step in workflow["steps"][:3]]
        self.store.checkpoint_run(run_id, results, logs, 3)
        self.store.recover_interrupted_runs()
        run = self.store.get_run(run_id)
        self.assertEqual(run["failed_step_id"], "step-5")
        self.assertEqual(run["checkpoint_index"], 4)
        self.assertEqual(run["logs"][-2]["status"], "skipped")
        validate_resume_checkpoint(workflow, 4, run["results"], run["logs"])

    def test_migration_backfills_history_counts_and_finished_checkpoint_index(self):
        legacy_path = Path(self.directory.name) / "legacy.sqlite3"
        with sqlite3.connect(legacy_path) as connection:
            connection.executescript("""
                CREATE TABLE saved_workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    definition_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL,
                    original_definition_json TEXT NOT NULL, definition_json TEXT NOT NULL,
                    status TEXT NOT NULL, failed_step_id TEXT, revision INTEGER NOT NULL DEFAULT 0,
                    results_json TEXT NOT NULL, logs_json TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
            """)
            encoded = json.dumps(self.workflow)
            connection.execute("INSERT INTO saved_workflows VALUES (?, ?, ?, ?, ?)",
                               ("workflow", "Legacy", encoded, "now", "now"))
            logs = [{"step_id": "step-1", "status": "succeeded"}, {"step_id": "step-2", "status": "succeeded"}]
            connection.execute("INSERT INTO workflow_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                               ("run", "workflow", encoded, encoded, "succeeded", None, 1, "{}", json.dumps(logs), "now", "now"))
        migrated = WorkflowStorage(legacy_path)
        self.assertEqual(migrated.list_runs("workflow")[0]["log_count"], 2)
        self.assertEqual(migrated.get_run("run")["checkpoint_index"], 2)
        self.assertIsNotNone(migrated.get_workflow("workflow", owner_id="local"))
        self.assertIsNone(migrated.get_workflow("workflow", owner_id="new-user"))
        self.assertEqual(migrated.list_workflows("local")[0]["workflow_id"], "workflow")
        self.assertEqual(migrated.list_workflows("new-user"), [])

    def test_startup_recovers_interrupted_runs_for_supabase_owners(self):
        definition = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score"}},
        ]}
        user_store = WorkflowStorage(Path(self.directory.name) / "user-owned.sqlite3")
        saved = user_store.save_workflow("User run", {**definition, "approved": False}, owner_id="user-a")
        run_id = user_store.create_run(saved["workflow_id"], definition, owner_id="user-a")
        from backend.engine import execute_workflow
        def checkpoint(results, logs, next_index):
            user_store.checkpoint_run(run_id, results, logs, next_index)
            if next_index == 1:
                raise RuntimeError("simulated stop after the first durable step")
        with self.assertRaises(RuntimeError):
            execute_workflow(definition, on_checkpoint=checkpoint)

        self.assertEqual(user_store.recover_interrupted_runs(), 1)
        run = user_store.get_run(run_id, owner_id="user-a")
        self.assertEqual(run["status"], "failed")
        self.assertEqual(run["failed_step_id"], "step-2")
        self.assertEqual(run["results"]["step-1"][0]["name"], "Demo Student 01")
        self.assertIsNone(user_store.get_run(run_id, owner_id="user-b"))


if __name__ == "__main__":
    unittest.main()
