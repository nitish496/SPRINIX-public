import unittest
from pathlib import Path

from backend.engine import REPORT_DIR, WorkflowError, calculate_stats, execute_workflow, filter_rows, load_csv


class EngineTests(unittest.TestCase):
    def setUp(self):
        self.reports_before = set(REPORT_DIR.glob("*.json"))

    def tearDown(self):
        # Tests exercise real report creation but must leave no demo artifacts behind.
        for report in set(REPORT_DIR.glob("*.json")) - self.reports_before:
            report.unlink(missing_ok=True)

    def test_filter_stats_and_report_workflow(self):
        result = execute_workflow({"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "filter_rows", "params": {"source_step": "step-1", "column": "score", "operator": "lt", "value": 40}},
            {"id": "step-3", "action": "calculate_stats", "params": {"source_step": "step-1", "column": "score"}},
            {"id": "step-4", "action": "generate_report", "params": {"source_step": "step-3", "title": "Class report"}},
        ]})
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(len(result["results"]["step-2"]), 3)
        self.assertEqual(result["results"]["step-3"]["average"], 57)
        self.assertTrue(result["results"]["step-4"]["download_path"].startswith("/api/reports/"))

    def test_requires_approval(self):
        with self.assertRaises(WorkflowError):
            execute_workflow({"approved": False, "steps": [{"id": "step-1", "action": "load_csv"}]})

    def test_rejects_unsupported_action(self):
        with self.assertRaisesRegex(WorkflowError, "Unsupported action"):
            execute_workflow({"approved": True, "steps": [{"id": "step-1", "action": "shell", "params": {}}]})

    def test_rejects_path_traversal(self):
        with self.assertRaises(WorkflowError):
            load_csv("../../.env")

    def test_empty_stats_rejected(self):
        with self.assertRaises(WorkflowError):
            calculate_stats([], "score")

    def test_stats_after_filter_matching_nothing_explains_the_empty_source(self):
        result = execute_workflow({"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "filter_rows", "params": {
                "source_step": "step-1", "column": "score", "operator": "lt", "value": 1}},
            {"id": "step-3", "action": "calculate_stats", "params": {"source_step": "step-2", "column": "score"}},
        ]})
        self.assertEqual(result["status"], "failed")
        self.assertIn("at least one row", result["logs"][-1]["error"])

    def _sort_workflow(self, column, direction):
        return {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "sort_rows", "params": {
                "source_step": "step-1", "column": column, "direction": direction,
            }},
        ]}

    def test_sort_rows_numeric_ascending_and_descending(self):
        ascending = execute_workflow(self._sort_workflow("score", "asc"))
        descending = execute_workflow(self._sort_workflow("score", "desc"))

        self.assertEqual(ascending["status"], "succeeded")
        self.assertEqual([int(row["score"]) for row in ascending["results"]["step-2"]],
                         [28, 33, 37, 44, 65, 76, 82, 91])
        self.assertEqual(descending["status"], "succeeded")
        self.assertEqual([int(row["score"]) for row in descending["results"]["step-2"]],
                         [91, 82, 76, 65, 44, 37, 33, 28])

    def test_sort_rows_strings_case_insensitively(self):
        result = execute_workflow(self._sort_workflow("name", "asc"))

        self.assertEqual(result["status"], "succeeded")
        self.assertEqual([row["name"] for row in result["results"]["step-2"]],
                         ["Demo Student 01", "Demo Student 02", "Demo Student 03", "Demo Student 04", "Demo Student 05", "Demo Student 06", "Demo Student 07", "Demo Student 08"])

    def test_sort_rows_rejects_bad_direction_and_unknown_column(self):
        with self.assertRaisesRegex(WorkflowError, "direction"):
            execute_workflow(self._sort_workflow("score", "sideways"))

        result = execute_workflow(self._sort_workflow("unknown", "asc"))
        self.assertEqual(result["status"], "failed")
        self.assertIn("Unknown column", result["logs"][-1]["error"])

    def _conditional_workflow(self, operator="lt", threshold=60):
        return {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {"source_step": "step-1", "column": "score"}},
            {"id": "step-3", "action": "if_else", "params": {
                "condition": {"source_step": "step-2", "field": "average", "operator": operator, "value": threshold},
                "true_branch": ["step-4"], "false_branch": ["step-5"],
            }},
            {"id": "step-4", "action": "generate_report", "params": {"source_step": "step-2", "title": "True branch"}},
            {"id": "step-5", "action": "generate_report", "params": {"source_step": "step-2", "title": "False branch"}},
        ]}

    def test_if_else_true_branch_runs_and_false_branch_is_skipped(self):
        result = execute_workflow(self._conditional_workflow())
        self.assertEqual(result["status"], "succeeded")
        self.assertTrue(result["results"]["step-3"]["matched"])
        self.assertIn("step-4", result["results"])
        self.assertNotIn("step-5", result["results"])
        self.assertEqual(result["logs"][-1]["status"], "skipped")

    def test_if_else_false_branch_runs_and_true_branch_is_skipped(self):
        result = execute_workflow(self._conditional_workflow(threshold=50))
        self.assertEqual(result["status"], "succeeded")
        self.assertFalse(result["results"]["step-3"]["matched"])
        self.assertNotIn("step-4", result["results"])
        self.assertIn("step-5", result["results"])
        self.assertEqual(result["logs"][3]["status"], "skipped")

    def test_if_else_rejects_unapproved_operator(self):
        with self.assertRaisesRegex(WorkflowError, "Condition operator"):
            execute_workflow(self._conditional_workflow(operator="__import__"))

    def test_if_else_rejects_oversized_condition_and_branch_lists(self):
        workflow = self._conditional_workflow()
        workflow["steps"][2]["params"]["condition"]["value"] = "x" * 4097
        with self.assertRaisesRegex(WorkflowError, "finite scalar"):
            execute_workflow(workflow)
        workflow = self._conditional_workflow()
        workflow["steps"][2]["params"]["true_branch"] = ["step-4"] * 21
        with self.assertRaisesRegex(WorkflowError, "at most 20"):
            execute_workflow(workflow)

    def test_workflow_rejects_unknown_reference_before_execution(self):
        workflow = self._conditional_workflow()
        workflow["steps"][1]["params"]["source_step"] = "missing-step"
        with self.assertRaisesRegex(WorkflowError, "unknown step"):
            execute_workflow(workflow)

    def test_workflow_rejects_non_ordered_step_ids(self):
        workflow = self._conditional_workflow()
        workflow["steps"][1]["id"] = "step-4"
        with self.assertRaisesRegex(WorkflowError, "unique and ordered"):
            execute_workflow(workflow)

    def test_branch_can_report_its_condition_output(self):
        workflow = self._conditional_workflow()
        workflow["steps"][3]["params"]["source_step"] = "step-3"
        result = execute_workflow(workflow)
        self.assertEqual(result["status"], "succeeded")
        self.assertIn("step-4", result["results"])
        self.assertNotIn("step-5", result["results"])

    def test_report_validates_multiple_source_references(self):
        base = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "generate_report", "params": {"source_steps": ["step-1"]}},
        ]}
        unknown = {**base, "steps": [*base["steps"]]}
        unknown["steps"][1] = {**unknown["steps"][1], "params": {"source_steps": ["step-9"]}}
        with self.assertRaisesRegex(WorkflowError, "unknown step"):
            execute_workflow(unknown)

        duplicate = {**base, "steps": [*base["steps"]]}
        duplicate["steps"][1] = {**duplicate["steps"][1], "params": {"source_steps": ["step-1", "step-1"]}}
        with self.assertRaisesRegex(WorkflowError, "duplicate"):
            execute_workflow(duplicate)

    def test_report_rejects_both_single_and_multiple_source_forms(self):
        workflow = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "generate_report", "params": {
                "source_step": "step-1", "source_steps": ["step-1"]
            }},
        ]}
        with self.assertRaisesRegex(WorkflowError, "exactly one"):
            execute_workflow(workflow)


if __name__ == "__main__":
    unittest.main()
