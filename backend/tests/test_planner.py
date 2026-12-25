import io
import json
import unittest
from urllib.request import Request

from backend.planner import PlannerError, plan_workflow


def provider_response(plan):
    payload = {"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": json.dumps(plan)}]}}]}
    return io.BytesIO(json.dumps(payload).encode("utf-8"))


def supported_plan(steps):
    return {"supported": True, "reason": "", "steps": steps}


class PlannerTests(unittest.TestCase):
    def test_missing_key_blocks_request(self):
        called = []
        with self.assertRaisesRegex(PlannerError, "disabled"):
            plan_workflow("Make a report", api_key="", free_tier_confirmed=True,
                          opener=lambda *_args, **_kwargs: called.append(True))
        self.assertEqual(called, [])

    def test_missing_free_tier_confirmation_blocks_request(self):
        called = []
        with self.assertRaisesRegex(PlannerError, "disabled"):
            plan_workflow("Make a report", api_key="test-secret", free_tier_confirmed=False,
                          opener=lambda *_args, **_kwargs: called.append(True))
        self.assertEqual(called, [])

    def test_non_boolean_free_tier_confirmation_blocks_request(self):
        called = []
        with self.assertRaisesRegex(PlannerError, "disabled"):
            plan_workflow("Make a report", api_key="test-secret", free_tier_confirmed="false",
                          opener=lambda *_args, **_kwargs: called.append(True))
        self.assertEqual(called, [])

    def test_valid_plan_is_contract_checked_and_unapproved(self):
        requests = []
        def fake_open(request, timeout):
            requests.append((request, timeout))
            return provider_response(supported_plan([{"id": "step-1", "action": "load_csv",
                                                  "params": {"filename": "students.csv"}}]))

        result = plan_workflow("Read students.csv", api_key="test-secret", free_tier_confirmed=True,
                               opener=fake_open)
        self.assertFalse(result["approved"])
        self.assertEqual(result["steps"][0]["action"], "load_csv")
        request, timeout = requests[0]
        self.assertIsInstance(request, Request)
        self.assertEqual(request.get_header("X-goog-api-key"), "test-secret")
        self.assertNotIn("test-secret", request.full_url)
        self.assertEqual(timeout, 12)
        # additionalProperties exists only in the JSON Schema field.
        config = json.loads(request.data)["generationConfig"]
        self.assertNotIn("responseSchema", config)
        self.assertEqual(config["responseJsonSchema"]["type"], "object")

    def test_unsupported_action_from_provider_is_rejected_safely(self):
        def fake_open(_request, timeout):
            self.assertEqual(timeout, 12)
            return provider_response(supported_plan([{"id": "step-1", "action": "shell",
                                                  "params": {"command": "do not run"}}]))

        with self.assertRaisesRegex(PlannerError, "outside the supported workflow actions") as caught:
            plan_workflow("Run a shell command", api_key="test-secret", free_tier_confirmed=True,
                          opener=fake_open)
        self.assertNotIn("do not run", str(caught.exception))

    def test_provider_error_is_not_exposed(self):
        def broken_open(_request, timeout):
            self.assertEqual(timeout, 12)
            raise OSError("provider included test-secret in details")

        with self.assertRaisesRegex(PlannerError, "temporarily unavailable") as caught:
            plan_workflow("Make a report", api_key="test-secret", free_tier_confirmed=True,
                          opener=broken_open)
        self.assertNotIn("test-secret", str(caught.exception))

    def _call(self, response):
        return plan_workflow("Read students.csv", api_key="test-secret", free_tier_confirmed=True,
                             opener=lambda *_args, **_kwargs: response)

    def test_unsupported_request_returns_explicit_sanitized_refusal(self):
        with self.assertRaises(PlannerError) as caught:
            self._call(provider_response({"supported": False, "reason": "private provider detail", "steps": []}))
        self.assertEqual(caught.exception.status_code, 422)
        self.assertNotIn("private provider detail", str(caught.exception))

    def test_refusal_cannot_include_substitute_steps(self):
        plan = {"supported": False, "reason": "Unsupported", "steps": [
            {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}}
        ]}
        with self.assertRaises(PlannerError) as caught:
            self._call(provider_response(plan))
        self.assertEqual(caught.exception.status_code, 502)

    def test_complete_plan_envelope_is_validated(self):
        for plan in ({"steps": []}, {"supported": "true", "reason": "", "steps": []},
                     {"supported": False, "reason": "Unsupported", "steps": [], "extra": "ignored"}):
            with self.subTest(plan=plan), self.assertRaises(PlannerError) as caught:
                self._call(provider_response(plan))
            self.assertEqual(caught.exception.status_code, 502)

    def test_split_text_parts_ignore_thought_content(self):
        plan = supported_plan([{"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}}])
        text = json.dumps(plan)
        payload = {"candidates": [{"finishReason": "STOP", "content": {"parts": [
            {"thought": True, "text": "private reasoning"},
            {"text": text[:20]}, {"text": text[20:]}
        ]}}]}
        draft = self._call(io.BytesIO(json.dumps(payload).encode()))
        self.assertFalse(draft["approved"])
        self.assertEqual(draft["steps"][0]["action"], "load_csv")

    def test_truncated_and_blocked_candidates_are_rejected(self):
        for reason in ("MAX_TOKENS", "SAFETY", None):
            payload = {"candidates": [{"finishReason": reason, "content": {"parts": [{"text": "{}"}]}}]}
            with self.subTest(reason=reason), self.assertRaises(PlannerError) as caught:
                self._call(io.BytesIO(json.dumps(payload).encode()))
            self.assertEqual(caught.exception.status_code, 502)
        with self.assertRaises(PlannerError):
            self._call(io.BytesIO(json.dumps({"promptFeedback": {"blockReason": "SAFETY"}}).encode()))

    def test_malformed_deep_duplicate_and_nonfinite_json_are_sanitized(self):
        for raw in (b"not json", b"[" * 2000 + b"]" * 2000,
                    b'{"candidates":[],"candidates":[]}', b'{"candidates":NaN}'):
            with self.subTest(raw=raw[:40]), self.assertRaises(PlannerError) as caught:
                self._call(io.BytesIO(raw))
            self.assertEqual(caught.exception.status_code, 502)


if __name__ == "__main__":
    unittest.main()
