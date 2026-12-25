import unittest
from unittest.mock import patch

from backend.contracts import WorkflowValidationError, validate_workflow
from backend.engine import calculate_stats, execute_workflow, filter_rows, interrupted_result, sort_rows


class EngineRegressionTests(unittest.TestCase):
    def _interrupted_branch_checkpoint(self, all_remaining_skipped=False):
        workflow = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score"}},
            {"id": "step-3", "action": "if_else", "params": {
                "condition": {"source_step": "step-2", "field": "average", "operator": "lt", "value": 60},
                "true_branch": [] if all_remaining_skipped else ["step-5"],
                "false_branch": ["step-4", "step-5"] if all_remaining_skipped else ["step-4"]}},
            {"id": "step-4", "action": "sort_rows", "params": {
                "source_step": "step-1", "column": "score", "direction": "desc"}},
            {"id": "step-5", "action": "sort_rows", "params": {
                "source_step": "step-1", "column": "score", "direction": "asc"}},
        ]}
        checkpoint = []
        def interrupt_after_condition(results, logs, index):
            if index == 3:
                checkpoint.extend((results, logs))
                raise OSError("interrupted")
        with self.assertRaisesRegex(OSError, "interrupted"):
            execute_workflow(workflow, on_checkpoint=interrupt_after_condition)
        return workflow, checkpoint[0], checkpoint[1]

    def test_interruption_skips_unselected_pending_branch_before_failing(self):
        workflow, results, logs = self._interrupted_branch_checkpoint()
        interrupted = interrupted_result(workflow, 3, results, logs)
        self.assertEqual(interrupted["status"], "failed")
        self.assertEqual([(entry["step_id"], entry["status"]) for entry in interrupted["logs"][-2:]],
                         [("step-4", "skipped"), ("step-5", "failed")])
        self.assertEqual(len(logs), 3)
        self.assertEqual(set(results), {"step-1", "step-2", "step-3"})
        resumed = execute_workflow(workflow, start_index=4, initial_results=interrupted["results"],
                                   initial_logs=interrupted["logs"])
        self.assertEqual(resumed["status"], "succeeded")
        self.assertNotIn("step-4", resumed["results"])
        self.assertEqual(resumed["results"]["step-5"][0]["score"], "28")

    def test_interruption_with_only_unselected_steps_remaining_is_success(self):
        workflow, results, logs = self._interrupted_branch_checkpoint(all_remaining_skipped=True)
        interrupted = interrupted_result(workflow, 3, results, logs)
        self.assertEqual(interrupted["status"], "succeeded")
        self.assertEqual([entry["status"] for entry in interrupted["logs"][-2:]], ["skipped", "skipped"])
        self.assertEqual(interrupted["results"], results)
        self.assertEqual(len(logs), 3)

    def test_interruption_rejects_invalid_checkpoint_bounds_and_branch_state(self):
        workflow, results, logs = self._interrupted_branch_checkpoint()
        for index in (-1, 6, True):
            with self.subTest(index=index), self.assertRaises(WorkflowValidationError):
                interrupted_result(workflow, index, results, logs)
        invalid_results = dict(results)
        invalid_results["step-3"] = {"matched": "true"}
        with self.assertRaisesRegex(WorkflowValidationError, "branch decision"):
            interrupted_result(workflow, 3, invalid_results, logs)

    def test_filter_and_sort_preserve_integers_above_float_precision(self):
        rows = [{"number": "9007199254740993"}, {"number": "9007199254740992"}]
        self.assertEqual(filter_rows(rows, "number", "eq", 9007199254740992), [rows[1]])
        self.assertEqual(sort_rows(rows, "number", "asc"), [rows[1], rows[0]])
        self.assertEqual(sort_rows(rows, "number", "desc"), rows)

    def test_row_actions_reject_dictionary_outputs_as_sources(self):
        for action, extra in (("filter_rows", {"operator": "lt", "value": 40}),
                              ("sort_rows", {"direction": "asc"}), ("calculate_stats", {})):
            workflow = {"approved": True, "steps": [
                {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
                {"id": "step-2", "action": "calculate_stats", "params": {
                    "source_step": "step-1", "column": "score"}},
                {"id": "step-3", "action": action, "params": {
                    "source_step": "step-2", "column": "score", **extra}},
            ]}
            with self.subTest(action=action), self.assertRaisesRegex(WorkflowValidationError, "produces rows"):
                validate_workflow(workflow)

    def test_checkpoint_callback_follows_successful_and_skipped_steps(self):
        workflow = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score"}},
            {"id": "step-3", "action": "if_else", "params": {
                "condition": {"source_step": "step-2", "field": "average", "operator": "lt", "value": 60},
                "true_branch": ["step-4"], "false_branch": ["step-5"]}},
            {"id": "step-4", "action": "sort_rows", "params": {
                "source_step": "step-1", "column": "score", "direction": "asc"}},
            {"id": "step-5", "action": "sort_rows", "params": {
                "source_step": "step-1", "column": "score", "direction": "desc"}},
        ]}
        snapshots = []
        result = execute_workflow(workflow, on_checkpoint=lambda results, logs, index:
                                  snapshots.append((results, logs, index)))
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual([snapshot[2] for snapshot in snapshots], [1, 2, 3, 4, 5])
        self.assertEqual([len(snapshot[1]) for snapshot in snapshots], [1, 2, 3, 4, 5])
        self.assertEqual(snapshots[-1][1][-1]["status"], "skipped")
        self.assertNotIn("step-2", snapshots[0][0])
        snapshots[-1][0]["step-1"].clear()
        self.assertEqual(len(result["results"]["step-1"]), 8)

    def test_checkpoint_failure_stops_before_the_next_action(self):
        workflow = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "filter_rows", "params": {
                "source_step": "step-1", "column": "score", "operator": "lt", "value": 40}},
        ]}
        def fail_checkpoint(_results, _logs, index):
            self.assertEqual(index, 1)
            raise OSError("checkpoint unavailable")
        with patch("backend.engine.filter_rows") as following_action:
            with self.assertRaisesRegex(OSError, "checkpoint unavailable"):
                execute_workflow(workflow, on_checkpoint=fail_checkpoint)
            following_action.assert_not_called()

    def test_large_finite_mean_does_not_overflow_its_intermediate_sum(self):
        result = calculate_stats([{"score": "1e308"}, {"score": "1e308"}], "score")
        self.assertEqual(result["average"], 10 ** 308)
        self.assertIsInstance(result["average"], int)
        self.assertEqual(result["count"], 2)

    def test_statistics_preserve_large_integral_outputs_exactly(self):
        result = calculate_stats([{"score": "9007199254740992"}, {"score": "9007199254740994"}], "score")
        self.assertEqual(result, {"count": 2, "average": 9007199254740993,
                                  "minimum": 9007199254740992, "maximum": 9007199254740994})
        self.assertTrue(all(isinstance(value, int) for value in result.values()))

    def test_fractional_statistics_remain_finite_json_numbers(self):
        result = calculate_stats([{"score": "1.25"}, {"score": "2.5"}], "score")
        self.assertEqual(result, {"count": 2, "average": 1.88, "minimum": 1.25, "maximum": 2.5})

    def test_statistics_reject_extreme_exponents_and_float_underflow(self):
        for token in ("1e1000000", "1e-1000000", "1e-324", "9e308", "0e999999", "1" * 1025):
            with self.subTest(token=token[:30]), self.assertRaises(WorkflowValidationError):
                calculate_stats([{"score": token}], "score")

    def test_empty_filter_results_can_be_filtered_again(self):
        self.assertEqual(filter_rows([], "score", "lt", 40), [])
        result = execute_workflow({"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "filter_rows", "params": {
                "source_step": "step-1", "column": "score", "operator": "lt", "value": 0}},
            {"id": "step-3", "action": "filter_rows", "params": {
                "source_step": "step-2", "column": "score", "operator": "gt", "value": 0}},
        ]})
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["results"]["step-3"], [])

    def test_sort_rejects_nonfinite_tokens_regardless_of_row_order(self):
        for token in ("NaN", "Infinity", "-Infinity"):
            for values in (("Alice", token), (token, "Alice")):
                with self.subTest(values=values), self.assertRaises(WorkflowValidationError):
                    sort_rows([{"name": value} for value in values], "name", "asc")

    def test_filter_threshold_requires_a_finite_json_number(self):
        for value in (None, "garbage", "40", "NaN", True, float("nan"), float("inf")):
            workflow = {"approved": True, "steps": [
                {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
                {"id": "step-2", "action": "filter_rows", "params": {
                    "source_step": "step-1", "column": "score", "operator": "lt", "value": value}},
            ]}
            with self.subTest(value=value), self.assertRaisesRegex(WorkflowValidationError, "finite number"):
                validate_workflow(workflow)

    def test_branch_can_consume_its_condition_result(self):
        workflow = {"approved": True, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score"}},
            {"id": "step-3", "action": "if_else", "params": {
                "condition": {"source_step": "step-2", "field": "average", "operator": "lt", "value": 60},
                "true_branch": ["step-4"], "false_branch": []}},
            {"id": "step-4", "action": "generate_report", "params": {"source_step": "step-3"}},
        ]}
        # A report can consume any supported output, including the condition's
        # matched flag. Only validate here to avoid creating report artifacts.
        self.assertIs(validate_workflow(workflow), workflow)

    def test_actual_backward_dependency_remains_rejected(self):
        with self.assertRaisesRegex(WorkflowValidationError, "earlier step"):
            validate_workflow({"approved": True, "steps": [
                {"id": "step-1", "action": "calculate_stats", "params": {
                    "source_step": "step-2", "column": "score"}},
                {"id": "step-2", "action": "load_csv", "params": {"filename": "students.csv"}},
            ]})
