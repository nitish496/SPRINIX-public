import unittest

from backend.contracts import WorkflowValidationError, validate_workflow


class ConditionTypeTests(unittest.TestCase):
    def workflow(self, source="step-2", field="average", operator="lt", value=60):
        return {"approved": False, "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
            {"id": "step-2", "action": "calculate_stats", "params": {
                "source_step": "step-1", "column": "score"}},
            {"id": "step-3", "action": "if_else", "params": {
                "condition": {"source_step": source, "field": field, "operator": operator, "value": value},
                "true_branch": [], "false_branch": []}},
        ]}

    def test_condition_requires_a_declared_dictionary_field(self):
        for workflow in (self.workflow(source="step-1"), self.workflow(field="missing")):
            with self.assertRaisesRegex(WorkflowValidationError, "declared field"):
                validate_workflow(workflow, require_approval=False)

    def test_numeric_conditions_reject_string_boolean_and_contains(self):
        for options in ({"value": "60"}, {"value": True}, {"operator": "contains", "value": 6}):
            with self.subTest(options=options), self.assertRaises(WorkflowValidationError):
                validate_workflow(self.workflow(**options), require_approval=False)
        validate_workflow(self.workflow(), require_approval=False)


if __name__ == "__main__":
    unittest.main()
