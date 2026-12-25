"""Exercise actual process interruption and recovery from durable checkpoints."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.engine import REPORT_DIR
from backend.main import app, current_user_id
from backend.storage import WorkflowStorage


class InterruptionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        app.dependency_overrides[current_user_id] = lambda: "local"

    @classmethod
    def tearDownClass(cls):
        app.dependency_overrides.pop(current_user_id, None)

    def _terminate_after_checkpoint(self, database, run_id, stop_index):
        program = """
import os, sys
from backend.engine import execute_workflow
from backend.storage import WorkflowStorage
store = WorkflowStorage(sys.argv[1])
run_id, stop_index = sys.argv[2], int(sys.argv[3])
def checkpoint(results, logs, index):
    store.checkpoint_run(run_id, results, logs, index)
    if index == stop_index:
        os._exit(17)
execute_workflow(store.get_run(run_id)['definition'], on_checkpoint=checkpoint)
"""
        child = subprocess.run([sys.executable, "-c", program, database, run_id, str(stop_index)],
                               cwd=str(Path(__file__).resolve().parents[2]),
                               capture_output=True, text=True, timeout=15)
        self.assertEqual(child.returncode, 17, child.stderr)

    def test_restart_recovers_completed_prefix_without_repeating_it(self):
        definition = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score"}},
        ]}
        for stop_index in (1, 2):
            with self.subTest(stop_index=stop_index), tempfile.TemporaryDirectory() as directory:
                database = str(Path(directory) / "runs.sqlite3")
                store = WorkflowStorage(database)
                saved = store.save_workflow("Interrupted", {**definition, "approved": False})
                run_id = store.create_run(saved["workflow_id"], definition)
                self._terminate_after_checkpoint(database, run_id, stop_index)
                self.assertEqual(store.get_run(run_id)["status"], "running")

                with patch.dict(os.environ, {"WORKFLOW_DB_PATH": database}), TestClient(app) as client:
                    recovered = client.get(f"/api/runs/{run_id}").json()
                    if stop_index == 2:
                        self.assertEqual(recovered["status"], "succeeded")
                    else:
                        self.assertEqual(recovered["status"], "failed")
                        self.assertEqual(recovered["failed_step_id"], "step-2")
                        response = client.post(f"/api/runs/{run_id}/resume", json={
                            "approved": True, "workflow": definition})
                        self.assertEqual(response.status_code, 200, response.text)
                        recovered = response.json()
                    self.assertEqual(recovered["status"], "succeeded")
                    self.assertEqual(recovered["results"]["step-2"]["average"], 57)
                    self.assertEqual(sum(log["step_id"] == "step-1" for log in recovered["logs"]), 1)

    def test_report_from_a_recovered_run_stays_downloadable_by_its_owner_only(self):
        definition = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "generate_report", "params": {"source_step": "step-1"}},
        ]}
        with tempfile.TemporaryDirectory() as directory:
            database = str(Path(directory) / "runs.sqlite3")
            store = WorkflowStorage(database)
            saved = store.save_workflow("Report", {**definition, "approved": False})
            run_id = store.create_run(saved["workflow_id"], definition)
            self._terminate_after_checkpoint(database, run_id, 2)
            with patch.dict(os.environ, {"WORKFLOW_DB_PATH": database}), TestClient(app) as client:
                run = client.get(f"/api/runs/{run_id}").json()
                self.assertEqual(run["status"], "succeeded")
                report = run["results"]["step-2"]
                self.addCleanup((REPORT_DIR / f"{report['report_id']}.json").unlink)
                self.assertEqual(client.get(report["download_path"]).status_code, 200)
                self.assertFalse(store.owns_report(report["report_id"], "someone-else"))

    def test_invalid_checkpoint_does_not_block_startup_or_other_recoveries(self):
        definition = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}}]}
        with tempfile.TemporaryDirectory() as directory:
            database = str(Path(directory) / "runs.sqlite3")
            store = WorkflowStorage(database)
            saved = store.save_workflow("Damaged", {**definition, "approved": False})
            damaged = store.create_run(saved["workflow_id"], definition)
            healthy = store.create_run(saved["workflow_id"], definition)
            with store._connection() as connection:
                # Claims a completed step that has neither a log nor a result.
                connection.execute("UPDATE workflow_runs SET checkpoint_index = 1 WHERE id = ?", (damaged,))
            with patch.dict(os.environ, {"WORKFLOW_DB_PATH": database}), \
                    self.assertLogs("backend.storage", "ERROR"), TestClient(app) as client:
                self.assertEqual(client.get(f"/api/runs/{damaged}").json()["status"], "failed")
                self.assertEqual(client.get(f"/api/runs/{healthy}").json()["failed_step_id"], "step-1")
                response = client.post(f"/api/runs/{damaged}/resume", json={
                    "approved": True, "workflow": definition})
                self.assertEqual(response.status_code, 409)

    def test_restart_advances_unselected_branch_before_resuming(self):
        definition = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score"}},
            {"id": "step-3", "action": "if_else", "params": {
                "condition": {"source_step": "step-2", "field": "average", "operator": "lt", "value": 60},
                "true_branch": ["step-5"], "false_branch": ["step-4"]}},
            {"id": "step-4", "action": "sort_rows", "params": {
                "source_step": "step-1", "column": "score", "direction": "desc"}},
            {"id": "step-5", "action": "sort_rows", "params": {
                "source_step": "step-1", "column": "score", "direction": "asc"}},
        ]}
        with tempfile.TemporaryDirectory() as directory:
            database = str(Path(directory) / "runs.sqlite3")
            store = WorkflowStorage(database)
            saved = store.save_workflow("Branch interruption", {**definition, "approved": False})
            run_id = store.create_run(saved["workflow_id"], definition)
            self._terminate_after_checkpoint(database, run_id, 3)
            with patch.dict(os.environ, {"WORKFLOW_DB_PATH": database}), TestClient(app) as client:
                recovered = client.get(f"/api/runs/{run_id}").json()
                self.assertEqual(recovered["failed_step_id"], "step-5")
                self.assertEqual(recovered["logs"][-2]["status"], "skipped")
                response = client.post(f"/api/runs/{run_id}/resume", json={
                    "approved": True, "workflow": definition})
                self.assertEqual(response.status_code, 200, response.text)
                result = response.json()
                self.assertEqual(result["status"], "succeeded")
                self.assertNotIn("step-4", result["results"])
                self.assertEqual(result["results"]["step-5"][0]["score"], "28")


if __name__ == "__main__":
    unittest.main()
