import json
import os
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.engine import REPORT_DIR
from backend.auth import AuthenticationError
from backend.main import MAX_REQUEST_BYTES, _cors_origins, app, current_user_id
from backend.storage import WorkflowStorage


class ApiRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.authenticated_user_id = "test-user"
        app.dependency_overrides[current_user_id] = lambda: cls.authenticated_user_id
        cls.client = TestClient(app)

    def setUp(self):
        self.reports_before = set(REPORT_DIR.glob("*.json"))

    def tearDown(self):
        for report in set(REPORT_DIR.glob("*.json")) - self.reports_before:
            report.unlink(missing_ok=True)

    @classmethod
    def tearDownClass(cls):
        cls.client.close()
        app.dependency_overrides.pop(current_user_id, None)

    def test_health_route(self):
        response = self.client.get("/api/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})

    def test_cors_allows_local_frontend_and_rejects_unlisted_origin(self):
        allowed = self.client.options("/api/health", headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,authorization",
        })
        self.assertEqual(allowed.status_code, 200)
        self.assertEqual(allowed.headers.get("access-control-allow-origin"), "http://localhost:5173")
        self.assertIn("authorization", allowed.headers.get("access-control-allow-headers", "").lower())

        denied = self.client.options("/api/health", headers={
            "Origin": "https://unlisted.example",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        })
        self.assertNotIn("access-control-allow-origin", denied.headers)

    def test_cors_configuration_rejects_wildcard_and_paths(self):
        for configured in ("*", "https://flowforge.example/app", "ftp://flowforge.example"):
            with self.subTest(configured=configured), patch.dict(os.environ, {"FRONTEND_ORIGINS": configured}):
                with self.assertRaises(RuntimeError):
                    _cors_origins()

    def test_protected_routes_reject_missing_bearer_token(self):
        override = app.dependency_overrides.pop(current_user_id)
        try:
            self.assertEqual(self.client.get("/api/workflows").status_code, 401)
            self.assertEqual(self.client.post("/api/workflows/validate", json={
                "approved": False, "steps": [{"id": "step-1", "action": "load_csv",
                                              "params": {"filename": "students.csv"}}]
            }).status_code, 401)
            self.assertEqual(self.client.get("/api/health").status_code, 200)
        finally:
            app.dependency_overrides[current_user_id] = override

    def test_every_api_route_except_health_requires_sign_in(self):
        override = app.dependency_overrides.pop(current_user_id)
        try:
            routes = [(method, route.path) for route in app.routes if route.path.startswith("/api/")
                      for method in route.methods if route.path != "/api/health"]
            self.assertGreaterEqual(len(routes), 11)
            for method, path in routes:
                with self.subTest(method=method, path=path):
                    body = {"instruction": "x"} if path.endswith("/plan") else {
                        "approved": True, "name": "x", "steps": [{"id": "step-1", "action": "load_csv"}]}
                    if path == "/api/workflows":
                        body = {"name": "x", "workflow": {"steps": body["steps"]}}
                    elif path.endswith("/runs"):
                        body = {"approved": True}
                    elif path.endswith("/resume"):
                        body = {"approved": True, "workflow": {"steps": body["steps"]}}
                    elif path.endswith(("/execute", "/validate")):
                        body.pop("name")
                    response = self.client.request(method, path, json=body if method == "POST" else None)
                    self.assertEqual(response.status_code, 401, response.text)
        finally:
            app.dependency_overrides[current_user_id] = override

    def test_invalid_token_and_missing_supabase_configuration_are_closed(self):
        override = app.dependency_overrides.pop(current_user_id)
        try:
            with patch("backend.main.verify_supabase_access_token", side_effect=AuthenticationError("bad")):
                response = self.client.get("/api/workflows", headers={"Authorization": "Bearer invalid"})
            self.assertEqual(response.status_code, 401)
            with patch.dict(os.environ, {"SUPABASE_URL": ""}):
                response = self.client.get("/api/workflows", headers={"Authorization": "Bearer token"})
            self.assertEqual(response.status_code, 503)
        finally:
            app.dependency_overrides[current_user_id] = override

    def test_draft_validation_has_no_execution_side_effect(self):
        draft = {"approved": False, "steps": [{"id": "step-1", "action": "load_csv",
                 "params": {"filename": "students.csv"}}]}
        with patch("backend.main.execute_workflow") as execute:
            response = self.client.post("/api/workflows/validate", json=draft)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"valid": True})
        execute.assert_not_called()
        draft["steps"][0]["action"] = "shell"
        self.assertEqual(self.client.post("/api/workflows/validate", json=draft).status_code, 400)

    def test_approval_requires_literal_json_boolean(self):
        for value in (1, "true", "yes"):
            with self.subTest(value=value):
                response = self.client.post("/api/workflows/execute", json={
                    "approved": value, "steps": [{"id": "step-1", "action": "load_csv",
                    "params": {"filename": "students.csv"}}]})
                self.assertEqual(response.status_code, 422)
                response = self.client.post("/api/workflows/unknown/runs", json={"approved": value})
                self.assertEqual(response.status_code, 422)

    def test_approved_sample_workflow_and_downloadable_report(self):
        response = self.client.post("/api/workflows/execute", json={
            "approved": True,
            "steps": [
                {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
                {"id": "step-2", "action": "filter_rows", "params": {
                    "source_step": "step-1", "column": "score", "operator": "lt", "value": 40
                }},
                {"id": "step-3", "action": "calculate_stats", "params": {
                    "source_step": "step-1", "column": "score"
                }},
                {"id": "step-4", "action": "generate_report", "params": {
                    "source_steps": ["step-2", "step-3"], "title": "API route report"
                }},
            ],
        })
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["status"], "succeeded")
        self.assertEqual(payload["results"]["step-3"]["average"], 57)
        download = self.client.get(payload["results"]["step-4"]["download_path"])
        self.assertEqual(download.status_code, 200)
        report = json.loads(download.text)
        self.assertEqual(report["title"], "API route report")
        self.assertEqual(report["sections"][0]["step"], "step-2")
        self.assertEqual(len(report["sections"][0]["result"]), 3)
        self.assertEqual(report["sections"][0]["result"][0]["score"], "37")
        self.assertEqual(report["sections"][1]["step"], "step-3")
        self.assertEqual(report["sections"][1]["result"]["average"], 57)

    def test_unencodable_input_is_rejected_without_a_server_error(self):
        client = TestClient(app, raise_server_exceptions=False)
        headers = {"Content-Type": "application/json"}
        step = {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}}
        report = {"id": "step-2", "action": "generate_report",
                  "params": {"source_step": "step-1", "title": "\ud800"}}
        cases = [
            ("/api/workflows/validate", '{"approved": NaN, "steps": []}', 422),
            ("/api/workflows/validate", json.dumps({"steps": [step], "\ud800": 1}), 422),
            ("/api/workflows/validate", json.dumps({"steps": [step, report]}), 400),
            ("/api/workflows", json.dumps({"name": "\ud800", "workflow": {"steps": [step]}}), 422),
            ("/api/workflows", json.dumps({"name": "Report", "workflow": {"steps": [step, report]}}), 400),
        ]
        for path, body, expected in cases:
            with self.subTest(path=path, body=body):
                response = client.post(path, content=body.encode("utf-8"), headers=headers)
                self.assertEqual(response.status_code, expected, response.text)

    def test_oversized_body_is_refused_before_sign_in_with_cors_headers(self):
        override = app.dependency_overrides.pop(current_user_id)
        try:
            def chunks():
                for _ in range(3):
                    yield b" " * (MAX_REQUEST_BYTES // 2)
            for content in (b" " * (MAX_REQUEST_BYTES + 1), chunks()):
                response = self.client.post("/api/workflows/plan", content=content,
                                            headers={"Origin": "http://localhost:5173"})
                self.assertEqual(response.status_code, 413)
                self.assertEqual(response.headers.get("access-control-allow-origin"), "http://localhost:5173")
        finally:
            app.dependency_overrides[current_user_id] = override

    def test_execution_route_rejects_unapproved_workflow(self):
        response = self.client.post("/api/workflows/execute", json={
            "approved": False,
            "steps": [{"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}}],
        })
        self.assertEqual(response.status_code, 400)
        self.assertIn("approval", response.json()["detail"].lower())

    def test_planner_route_stays_disabled_without_credentials_and_confirmation(self):
        with patch.dict(os.environ, {"GEMINI_API_KEY": "", "GEMINI_FREE_TIER_CONFIRMED": "false"}):
            response = self.client.post("/api/workflows/plan", json={"instruction": "Read students.csv"})
        self.assertEqual(response.status_code, 503)
        self.assertIn("disabled", response.json()["detail"].lower())


class OwnershipApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp_dir = tempfile.TemporaryDirectory()
        cls.storage = WorkflowStorage(os.path.join(cls.temp_dir.name, "ownership.sqlite3"))
        cls.owner_id = "user-a"
        cls.storage_patch = patch("backend.main._storage", return_value=cls.storage)
        cls.storage_patch.start()
        app.dependency_overrides[current_user_id] = lambda: cls.owner_id
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls):
        cls.client.close()
        cls.storage_patch.stop()
        app.dependency_overrides.pop(current_user_id, None)
        cls.temp_dir.cleanup()

    def setUp(self):
        type(self).owner_id = "user-a"
        self.reports_before = set(REPORT_DIR.glob("*.json"))

    def tearDown(self):
        for report in set(REPORT_DIR.glob("*.json")) - self.reports_before:
            report.unlink(missing_ok=True)

    def _save_report_workflow(self) -> str:
        response = self.client.post("/api/workflows", json={
            "name": "Private report",
            "workflow": {"approved": False, "steps": [
                {"id": "step-1", "action": "load_csv", "params": {"filename": "students.csv"}},
                {"id": "step-2", "action": "generate_report", "params": {"source_step": "step-1"}},
            ]},
        })
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["workflow_id"]

    def test_workflows_runs_and_reports_are_scoped_to_verified_owner(self):
        workflow_id = self._save_report_workflow()
        own_list = self.client.get("/api/workflows")
        self.assertEqual(len(own_list.json()["workflows"]), 1)
        self.assertNotIn("definition", own_list.json()["workflows"][0])

        run_response = self.client.post(f"/api/workflows/{workflow_id}/runs", json={"approved": True})
        self.assertEqual(run_response.status_code, 200, run_response.text)
        run = run_response.json()
        report_id = run["results"]["step-2"]["report_id"]
        self.assertEqual(self.client.get(f"/api/reports/{report_id}").status_code, 200)

        type(self).owner_id = "user-b"
        self.assertEqual(self.client.get("/api/workflows").json()["workflows"], [])
        self.assertEqual(self.client.get(f"/api/workflows/{workflow_id}").status_code, 404)
        self.assertEqual(self.client.get(f"/api/workflows/{workflow_id}/runs").status_code, 404)
        self.assertEqual(self.client.get(f"/api/runs/{run['run_id']}").status_code, 404)
        self.assertEqual(self.client.get(f"/api/reports/{report_id}").status_code, 404)
        self.assertEqual(self.client.post(f"/api/workflows/{workflow_id}/runs",
                                          json={"approved": True}).status_code, 404)


if __name__ == "__main__":
    unittest.main()
