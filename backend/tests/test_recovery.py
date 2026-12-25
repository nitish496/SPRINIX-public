import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.engine import REPORT_DIR
from backend.main import app, current_user_id
from backend.storage import WorkflowStorage


def workflow_with_failure():
    return {"approved": False, "steps": [
        {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
        {"id": "step-2", "action": "filter_rows", "params": {
            "source_step": "step-1", "column": "missing", "operator": "lt", "value": 40,
        }},
        {"id": "step-3", "action": "generate_report", "params": {
            "source_steps": ["step-2"], "title": "Recovered report",
        }},
    ]}


class StorageAndRecoveryTests(unittest.TestCase):
    def test_concurrent_saved_runs_keep_their_checkpoints_isolated(self):
        workflow_id = self._save({"approved": False, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score"}},
        ]})
        with TestClient(app) as client:
            def start(_index):
                response = client.post(f"/api/workflows/{workflow_id}/runs", json={"approved": True})
                self.assertEqual(response.status_code, 200, response.text)
                return response.json()
            with ThreadPoolExecutor(max_workers=4) as workers:
                runs = list(workers.map(start, range(12)))
            self.assertEqual(len({run["run_id"] for run in runs}), 12)
            for run in runs:
                self.assertEqual(run["status"], "succeeded")
                self.assertEqual(run["results"]["step-2"]["average"], 57)
                self.assertEqual(len(run["logs"]), 2)
            history = client.get(f"/api/workflows/{workflow_id}/runs").json()["runs"]
            self.assertEqual(len(history), 12)
            self.assertTrue(all(run["log_count"] == 2 for run in history))

    def test_saved_workflow_persists_across_storage_connections(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "workflows.sqlite3"
            first = WorkflowStorage(database)
            saved = first.save_workflow("Persistence check", workflow_with_failure())
            second = WorkflowStorage(database)
            loaded = second.get_workflow(saved["workflow_id"])
            self.assertEqual(loaded["name"], "Persistence check")
            self.assertEqual(loaded["definition"]["steps"][0]["action"], "load_csv")

    def setUp(self):
        app.dependency_overrides[current_user_id] = lambda: "local"
        self.tempdir = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.tempdir.name) / "workflow-runs.sqlite3")
        self.env_patch = patch.dict(os.environ, {"WORKFLOW_DB_PATH": self.db_path})
        self.env_patch.start()
        self.client = TestClient(app)
        self.reports_before = set(REPORT_DIR.glob("*.json"))

    def tearDown(self):
        self.client.close()
        for report in set(REPORT_DIR.glob("*.json")) - self.reports_before:
            report.unlink(missing_ok=True)
        self.env_patch.stop()
        self.tempdir.cleanup()
        app.dependency_overrides.pop(current_user_id, None)

    def _save(self, definition=None):
        response = self.client.post("/api/workflows", json={
            "name": "Students workflow", "workflow": definition or workflow_with_failure(),
        })
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["workflow_id"]

    def _start(self, workflow_id):
        response = self.client.post(f"/api/workflows/{workflow_id}/runs", json={"approved": True})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_successful_run_history_is_persisted_and_readable(self):
        definition = {"approved": False, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score",
            }},
        ]}
        workflow_id = self._save(definition)
        saved = self.client.get(f"/api/workflows/{workflow_id}")
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(saved.json()["name"], "Students workflow")
        started = self._start(workflow_id)
        self.assertEqual(started["status"], "succeeded")
        history = self.client.get(f"/api/runs/{started['run_id']}")
        self.assertEqual(history.status_code, 200)
        self.assertEqual(history.json()["results"]["step-2"]["average"], 57)
        self.assertEqual(history.json()["logs"][-1]["status"], "succeeded")

    def test_workflow_run_history_empty_and_unknown_workflow(self):
        workflow_id = self._save()

        empty = self.client.get(f"/api/workflows/{workflow_id}/runs")
        self.assertEqual(empty.status_code, 200, empty.text)
        self.assertEqual(empty.json(), {"workflow_id": workflow_id, "runs": []})

        unknown = self.client.get("/api/workflows/unknown-workflow-id/runs")
        self.assertEqual(unknown.status_code, 404)

    def test_workflow_run_history_is_lightweight_and_orders_same_second_runs(self):
        workflow_id = self._save({"approved": False, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score",
            }},
        ]})
        # UUID lexical order deliberately opposes insertion order in one second.
        with patch("backend.storage._now", return_value="2026-10-26T10:00:00+00:00"), patch(
            "backend.storage.uuid.uuid4",
            side_effect=[SimpleNamespace(hex="f" * 32), SimpleNamespace(hex="0" * 32)],
        ):
            older = self._start(workflow_id)
            newer = self._start(workflow_id)

        response = self.client.get(f"/api/workflows/{workflow_id}/runs")
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["workflow_id"], workflow_id)
        self.assertEqual([run["run_id"] for run in payload["runs"]],
                         [newer["run_id"], older["run_id"]])
        for run in payload["runs"]:
            self.assertEqual(run["status"], "succeeded")
            self.assertEqual(run["log_count"], 2)
            self.assertNotIn("definition", run)
            self.assertNotIn("original_definition", run)
            self.assertNotIn("results", run)
            self.assertNotIn("logs", run)
        details = self.client.get(f"/api/runs/{newer['run_id']}").json()
        self.assertEqual(details["results"]["step-2"]["average"], 57)
        self.assertEqual(details["logs"][-1]["status"], "succeeded")

    def test_history_summaries_do_not_decode_large_result_or_log_blobs(self):
        store = WorkflowStorage(self.db_path)
        definition = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
        ]}
        saved = store.save_workflow("Large results", definition)
        run_id = store.create_run(saved["workflow_id"], definition)
        store.finish_run(run_id, {"status": "succeeded", "results": {"step-1": "x" * 1024 * 1024},
                                  "logs": [{"step_id": "step-1", "action": "load_csv", "status": "succeeded"}]})
        with patch("backend.storage.json.loads", side_effect=AssertionError("history decoded a blob")):
            summaries = store.list_runs(saved["workflow_id"])
        self.assertEqual(summaries[0]["log_count"], 1)
        self.assertLess(len(json.dumps(summaries).encode("utf-8")), 1024)

    def test_failed_run_resumes_from_corrected_step_and_preserves_history(self):
        workflow_id = self._save()
        failed = self._start(workflow_id)
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["failed_step_id"], "step-2")
        run_id = failed["run_id"]
        edited = workflow_with_failure()
        edited["steps"][1]["params"]["column"] = "score"
        edited["approved"] = True

        resumed = self.client.post(f"/api/runs/{run_id}/resume", json={"approved": True, "workflow": edited})
        self.assertEqual(resumed.status_code, 200, resumed.text)
        payload = resumed.json()
        self.assertEqual(payload["status"], "succeeded")
        self.assertEqual(payload["results"]["step-1"][0]["name"], "Demo Student 01")
        self.assertTrue(any(log["step_id"] == "step-2" and log["status"] == "failed" for log in payload["logs"]))
        self.assertTrue(any(log["step_id"] == "step-2" and log["status"] == "succeeded" for log in payload["logs"]))
        self.assertEqual(sum(log["step_id"] == "step-1" for log in payload["logs"]), 1)
        self.assertEqual(len(payload["results"]["step-2"]), 3)
        self.assertIn("step-3", payload["results"])

    def test_resume_rejects_any_change_before_failed_step(self):
        workflow_id = self._save()
        failed = self._start(workflow_id)
        edited = workflow_with_failure()
        edited["steps"][0]["params"]["filename"] = "different.csv"
        edited["steps"][1]["params"]["column"] = "score"

        response = self.client.post(f"/api/runs/{failed['run_id']}/resume",
                                    json={"approved": True, "workflow": edited})
        self.assertEqual(response.status_code, 409)
        self.assertIn("identical", response.json()["detail"])
        current = self.client.get(f"/api/runs/{failed['run_id']}").json()
        self.assertEqual(current["status"], "failed")
        self.assertEqual(current["failed_step_id"], "step-2")

    def test_resume_requires_explicit_approval(self):
        workflow_id = self._save()
        failed = self._start(workflow_id)
        response = self.client.post(f"/api/runs/{failed['run_id']}/resume",
                                    json={"approved": False, "workflow": workflow_with_failure()})
        self.assertEqual(response.status_code, 400)
        self.assertIn("approval", response.json()["detail"].lower())

    def test_first_step_failure_can_resume_with_empty_prefix(self):
        definition = {"approved": False, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "missing.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score",
            }},
        ]}
        workflow_id = self._save(definition)
        failed = self._start(workflow_id)
        self.assertEqual(failed["failed_step_id"], "step-1")
        edited = {"approved": True, "steps": [dict(step) for step in definition["steps"]]}
        edited["steps"][0] = {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}}
        response = self.client.post(f"/api/runs/{failed['run_id']}/resume",
                                    json={"approved": True, "workflow": edited})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "succeeded")
        self.assertEqual(response.json()["results"]["step-2"]["average"], 57)

    def test_unexpected_execution_error_is_persisted_as_failed_run(self):
        workflow_id = self._save({"approved": False, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
        ]})
        with patch("backend.main.execute_workflow", side_effect=RuntimeError("private diagnostic detail")):
            response = self.client.post(f"/api/workflows/{workflow_id}/runs", json={"approved": True})

        self.assertEqual(response.status_code, 200, response.text)
        run = response.json()
        self.assertEqual(run["status"], "failed")
        self.assertEqual(run["failed_step_id"], "step-1")
        self.assertIn("internal error", run["logs"][-1]["error"].lower())
        self.assertNotIn("private diagnostic detail", json.dumps(run))
        stored = self.client.get(f"/api/runs/{run['run_id']}")
        self.assertEqual(stored.status_code, 200)
        self.assertEqual(stored.json()["status"], "failed")

    def test_unexpected_resume_error_preserves_checkpoint_and_failed_status(self):
        workflow_id = self._save()
        failed = self._start(workflow_id)
        edited = workflow_with_failure()
        edited["steps"][1]["params"]["column"] = "score"

        with patch("backend.main.execute_workflow", side_effect=RuntimeError("private diagnostic detail")):
            response = self.client.post(f"/api/runs/{failed['run_id']}/resume", json={
                "approved": True, "workflow": edited,
            })

        self.assertEqual(response.status_code, 200, response.text)
        resumed = response.json()
        self.assertEqual(resumed["status"], "failed")
        self.assertEqual(resumed["failed_step_id"], "step-2")
        self.assertIn("step-1", resumed["results"])
        self.assertTrue(any(log["step_id"] == "step-2" and log["status"] == "failed"
                            and "unknown column" in log.get("error", "").lower()
                            for log in resumed["logs"]))
        self.assertIn("internal error", resumed["logs"][-1]["error"].lower())
        self.assertNotIn("private diagnostic detail", json.dumps(resumed))
        stored = self.client.get(f"/api/runs/{failed['run_id']}")
        self.assertEqual(stored.status_code, 200)
        self.assertEqual(stored.json()["status"], "failed")
        self.assertIn("step-1", stored.json()["results"])


if __name__ == "__main__":
    unittest.main()
