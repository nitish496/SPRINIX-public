import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from backend import engine
from backend.engine import WorkflowError
from backend.storage import WorkflowStorage


class SafetyLimitTests(unittest.TestCase):
    def test_csv_size_and_row_limits_are_enforced(self):
        with tempfile.TemporaryDirectory() as directory:
            data_dir = Path(directory)
            (data_dir / "large.csv").write_text("name,score\n" + ("A,1\n" * 20), encoding="utf-8")
            with patch.object(engine, "DATA_DIR", data_dir), patch.object(engine, "MAX_CSV_BYTES", 32):
                with self.assertRaisesRegex(WorkflowError, "byte limit"):
                    engine.load_csv("large.csv")

            (data_dir / "rows.csv").write_text("name,score\nA,1\nB,2\n", encoding="utf-8")
            with patch.object(engine, "DATA_DIR", data_dir), patch.object(engine, "MAX_ROWS", 1):
                with self.assertRaisesRegex(WorkflowError, "row limit"):
                    engine.load_csv("rows.csv")

    def test_csv_field_limit_is_enforced(self):
        with tempfile.TemporaryDirectory() as directory:
            data_dir = Path(directory)
            (data_dir / "field.csv").write_text("name,score\nabcdefgh,1\n", encoding="utf-8")
            with patch.object(engine, "DATA_DIR", data_dir), patch.object(engine, "MAX_CSV_FIELD_CHARS", 4):
                with self.assertRaises(WorkflowError):
                    engine.load_csv("field.csv")

    def test_non_finite_filter_stats_and_condition_values_are_rejected(self):
        for value in ("NaN", "Infinity", "-Infinity"):
            with self.subTest(value=value):
                with self.assertRaises(WorkflowError):
                    engine.calculate_stats([{"score": value}], "score")
                with self.assertRaises(WorkflowError):
                    engine.filter_rows([{"score": value}], "score", "lt", 10)
        with self.assertRaises(WorkflowError):
            engine.filter_rows([{"score": "1"}], "score", "lt", float("inf"))
        with self.assertRaises(WorkflowError):
            engine._matches_condition({"average": float("nan")}, {
                "field": "average", "operator": "eq", "value": 0,
            })

    def test_non_finite_csv_run_persists_as_failed(self):
        with tempfile.TemporaryDirectory() as directory:
            data_dir = Path(directory)
            (data_dir / "nonfinite.csv").write_text("score\nNaN\n", encoding="utf-8")
            definition = {"approved": False, "steps": [
                {"id": "step-1", "action": "load_csv", "params": {"filename": "nonfinite.csv"}},
                {"id": "step-2", "action": "calculate_stats", "params": {
                    "source_step": "step-1", "column": "score",
                }},
            ]}
            store = WorkflowStorage(Path(directory) / "runs.sqlite3")
            saved = store.save_workflow("Non-finite input", definition)
            approved = {**definition, "approved": True}
            run_id = store.create_run(saved["workflow_id"], approved)
            with patch.object(engine, "DATA_DIR", data_dir):
                result = engine.execute_workflow(approved)
            store.finish_run(run_id, result)
            run = store.get_run(run_id)
            self.assertEqual(run["status"], "failed")
            self.assertEqual(run["failed_step_id"], "step-2")
            self.assertIn("finite", run["logs"][-1]["error"])

    def test_report_size_cap_and_matching_name_retention(self):
        with tempfile.TemporaryDirectory() as directory:
            report_dir = Path(directory)
            with patch.object(engine, "REPORT_DIR", report_dir), patch.object(engine, "MAX_REPORT_BYTES", 32):
                with self.assertRaisesRegex(WorkflowError, "byte limit"):
                    engine.generate_report("Large", [{"result": "x" * 100}])
                self.assertEqual(list(report_dir.iterdir()), [])

            for index in range(4):
                report = report_dir / f"{uuid.uuid4().hex}.json"
                report.write_text(json.dumps({"old": index}), encoding="utf-8")
                os.utime(report, (1_700_000_000 + index, 1_700_000_000 + index))
            unrelated = report_dir / "notes.json"
            unrelated.write_text("keep", encoding="utf-8")
            with patch.object(engine, "REPORT_DIR", report_dir), patch.object(engine, "MAX_REPORT_FILES", 3):
                engine.generate_report("Current", [{"result": {"ok": True}}])
            generated = [path for path in report_dir.iterdir() if engine.REPORT_NAME.fullmatch(path.name)]
            self.assertEqual(len(generated), 3)
            self.assertTrue(unrelated.exists())

    def test_memory_database_is_rejected_at_initialization(self):
        with self.assertRaisesRegex(ValueError, "persistent file path"):
            WorkflowStorage(":memory:")

    def test_oversized_storage_result_becomes_failed_run_not_running(self):
        with tempfile.TemporaryDirectory() as directory:
            store = WorkflowStorage(Path(directory) / "runs.sqlite3")
            saved = store.save_workflow("Limit", {"approved": False, "steps": []})
            run_id = store.create_run(saved["workflow_id"], {"approved": True, "steps": [
                {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            ]})
            with patch("backend.storage.MAX_STORAGE_JSON_BYTES", 512):
                store.finish_run(run_id, {"status": "succeeded", "results": {"step-1": "x" * 2_000},
                                          "logs": [{"step_id": "step-1", "action": "load_csv", "status": "succeeded"}]})
            record = store.get_run(run_id)
            self.assertEqual(record["status"], "failed")
            self.assertEqual(record["results"], {})
            self.assertIn("could not be stored", record["logs"][-1]["error"])
            self.assertEqual(record["revision"], 1)

    def test_resume_revision_compare_and_swap_rejects_stale_checkpoint(self):
        with tempfile.TemporaryDirectory() as directory:
            store = WorkflowStorage(Path(directory) / "runs.sqlite3")
            definition = {"approved": True, "steps": [
                {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            ]}
            saved = store.save_workflow("CAS", {**definition, "approved": False})
            run_id = store.create_run(saved["workflow_id"], definition)
            store.finish_run(run_id, {"status": "failed", "results": {}, "logs": [
                {"step_id": "step-1", "action": "load_csv", "status": "failed", "error": "temporary"},
            ]})
            first_snapshot = store.get_run(run_id)
            self.assertEqual(first_snapshot["revision"], 1)

            edited = {**definition, "steps": [dict(definition["steps"][0])]}
            edited["steps"][0] = {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}}
            self.assertTrue(store.prepare_resume(run_id, edited, first_snapshot["revision"]))
            store.finish_run(run_id, {"status": "failed", "results": {}, "logs": [
                {"step_id": "step-1", "action": "load_csv", "status": "failed", "error": "again"},
            ]})
            latest = store.get_run(run_id)
            self.assertEqual(latest["revision"], 3)
            stale_definition = {**edited, "steps": [dict(edited["steps"][0])]}
            stale_definition["steps"][0]["params"]["filename"] = "stale.csv"
            self.assertFalse(store.prepare_resume(run_id, stale_definition, first_snapshot["revision"]))
            unchanged = store.get_run(run_id)
            self.assertEqual(unchanged["revision"], 3)
            self.assertEqual(unchanged["definition"]["steps"][0]["params"]["filename"], "students.csv")


if __name__ == "__main__":
    unittest.main()
