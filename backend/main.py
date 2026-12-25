from __future__ import annotations

import os
from contextlib import asynccontextmanager
from functools import lru_cache
from urllib.parse import urlsplit
from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from typing import Any, Optional

from backend.engine import WorkflowError, execute_workflow, interrupted_result, read_report, validate_resume_checkpoint
from backend.contracts import validate_workflow
from backend.auth import AuthConfigurationError, AuthenticationError, AuthServiceUnavailable, verify_supabase_access_token
from backend.planner import PlannerError, plan_workflow
from backend.storage import DEFAULT_DATABASE, WorkflowStorage, canonical_json

MAX_REQUEST_BYTES = 1024 * 1024


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # This local prototype supports one server worker per database. A restart
    # exposes abandoned runs as recoverable failures without executing them.
    _storage().recover_interrupted_runs()
    yield


app = FastAPI(title="Workflow Builder API", version="0.1.0", lifespan=lifespan)


def _cors_origins() -> list[str]:
    """Return explicitly configured browser origins (never enable wildcard CORS)."""
    configured = os.environ.get("FRONTEND_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173")
    origins = [origin.strip().rstrip("/") for origin in configured.split(",") if origin.strip()]
    for origin in origins:
        try:
            parsed = urlsplit(origin)
            valid = (parsed.scheme in {"http", "https"} and parsed.hostname is not None
                     and parsed.path == "" and not parsed.query and not parsed.fragment
                     and parsed.username is None and parsed.password is None and origin != "*")
            # Accessing .port also validates malformed and out-of-range ports.
            _ = parsed.port
        except ValueError:
            valid = False
        if not valid:
            raise RuntimeError("FRONTEND_ORIGINS must contain exact http(s) origins without paths or wildcards.")
    return origins


class BodyLimitMiddleware:
    """Refuse oversized bodies up front; FastAPI reads them before checking sign-in."""

    def __init__(self, app: Any):
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        messages, size, more = [], 0, True
        while more:
            message = await receive()
            messages.append(message)
            size += len(message.get("body", b""))
            if size > MAX_REQUEST_BYTES:
                await JSONResponse({"detail": "Request body is too large."}, status_code=413)(scope, receive, send)
                return
            more = message["type"] == "http.request" and message.get("more_body", False)

        async def replay() -> Any:
            return messages.pop(0) if messages else await receive()

        await self.app(scope, replay, send)


# Added before CORS so that CORS headers also cover the 413 response.
app.add_middleware(BodyLimitMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)


@app.exception_handler(RequestValidationError)
async def invalid_request(_request: Any, exc: RequestValidationError) -> JSONResponse:
    # Never echo the input: NaN and lone surrogates cannot be encoded in the reply.
    return JSONResponse(status_code=422, content={"detail": [
        {"type": error["type"], "loc": [part if isinstance(part, int) else ascii(part)[1:-1] for part in error["loc"]],
         "msg": error["msg"]} for error in exc.errors()]})


_bearer = HTTPBearer(auto_error=False)


def current_user_id(credentials: Optional[HTTPAuthorizationCredentials] = Depends(_bearer)) -> str:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Sign in to continue.", headers={"WWW-Authenticate": "Bearer"})
    try:
        return verify_supabase_access_token(credentials.credentials)
    except AuthenticationError:
        raise HTTPException(status_code=401, detail="The sign-in session is invalid or expired.",
                            headers={"WWW-Authenticate": "Bearer"}) from None
    except (AuthConfigurationError, AuthServiceUnavailable):
        raise HTTPException(status_code=503, detail="Authentication service is not configured or unavailable.") from None


class Step(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=6, max_length=7)
    action: str = Field(min_length=1, max_length=32)
    params: dict[str, Any] = Field(default_factory=dict)


class Workflow(BaseModel):
    model_config = ConfigDict(extra="forbid")

    approved: StrictBool = False
    steps: list[Step] = Field(min_length=1, max_length=20)


class PlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    instruction: str = Field(min_length=1, max_length=2000)


class SaveWorkflowRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=120)
    workflow: Workflow


class RunApprovalRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    approved: StrictBool = False


class ResumeWorkflowRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    approved: StrictBool = False
    workflow: Workflow


@lru_cache(maxsize=8)
def _storage_for_path(path: str) -> WorkflowStorage:
    return WorkflowStorage(path)


def _storage() -> WorkflowStorage:
    return _storage_for_path(str(os.environ.get("WORKFLOW_DB_PATH") or DEFAULT_DATABASE))


def _public_run(run: dict[str, Any]) -> dict[str, Any]:
    return {key: run[key] for key in (
        "run_id", "workflow_id", "definition", "status", "failed_step_id", "revision", "results", "logs", "created_at", "updated_at"
    )}


def _execute_persisted_run(definition: dict[str, Any], *, store: WorkflowStorage, run_id: str,
                           owner_id: str,
                           start_index: int = 0,
                           initial_results: Any = None, initial_logs: Any = None) -> dict[str, Any]:
    """Convert unexpected engine exceptions into a persistable failed run."""
    try:
        return execute_workflow(definition, start_index=start_index,
                                initial_results=initial_results, initial_logs=initial_logs,
                                on_checkpoint=lambda results, logs, index: store.checkpoint_run(
                                    run_id, results, logs, index))
    except HTTPException:
        # Preserve deliberate API errors; only unexpected engine failures are
        # converted into persisted run outcomes.
        raise
    except Exception:
        checkpoint = store.get_run(run_id, owner_id=owner_id)
        return interrupted_result(definition, checkpoint["checkpoint_index"],
                                  checkpoint["results"], checkpoint["logs"],
                                  error="Execution failed due to an internal error.")


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/workflows/execute")
def run_workflow(workflow: Workflow, owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    try:
        result = execute_workflow(workflow.model_dump())
    except WorkflowError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    _storage().register_reports(owner_id, result.get("results", {}))
    return result


@app.post("/api/workflows/validate")
def validate_draft(workflow: Workflow, _owner_id: str = Depends(current_user_id)) -> dict[str, bool]:
    """Validate an edited draft without approving it or running any action."""
    try:
        validate_workflow(workflow.model_dump(), require_approval=False)
    except WorkflowError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    return {"valid": True}


@app.post("/api/workflows/plan")
def create_plan(request: PlanRequest, _owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    try:
        return plan_workflow(request.instruction)
    except PlannerError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


@app.post("/api/workflows")
def save_workflow(request: SaveWorkflowRequest, owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    definition = request.workflow.model_dump()
    definition["approved"] = False
    name = request.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Workflow name cannot be blank.")
    try:
        validate_workflow(definition, require_approval=False)
    except WorkflowError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _storage().save_workflow(name, definition, owner_id=owner_id)


@app.get("/api/workflows")
def list_workflows(limit: int = Query(default=50, ge=1, le=100),
                   owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    return {"workflows": _storage().list_workflows(owner_id=owner_id, limit=limit)}


@app.get("/api/workflows/{workflow_id}")
def read_workflow(workflow_id: str, owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    saved = _storage().get_workflow(workflow_id, owner_id=owner_id)
    if saved is None:
        raise HTTPException(status_code=404, detail="Workflow not found")
    return saved


@app.get("/api/workflows/{workflow_id}/runs")
def list_workflow_runs(workflow_id: str, limit: int = Query(default=50, ge=1, le=100),
                       owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    store = _storage()
    if store.get_workflow(workflow_id, owner_id=owner_id) is None:
        raise HTTPException(status_code=404, detail="Workflow not found")
    return {"workflow_id": workflow_id, "runs": store.list_runs(workflow_id, limit=limit, owner_id=owner_id)}


@app.post("/api/workflows/{workflow_id}/runs")
def start_saved_run(workflow_id: str, request: RunApprovalRequest,
                    owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    if request.approved is not True:
        raise HTTPException(status_code=400, detail="User approval is required before execution.")
    store = _storage()
    saved = store.get_workflow(workflow_id, owner_id=owner_id)
    if saved is None:
        raise HTTPException(status_code=404, detail="Workflow not found")
    definition = saved["definition"]
    definition["approved"] = True
    try:
        validate_workflow(definition)
    except WorkflowError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    run_id = store.create_run(workflow_id, definition, owner_id=owner_id)
    result = _execute_persisted_run(definition, store=store, run_id=run_id, owner_id=owner_id)
    store.finish_run(run_id, result)
    return _public_run(store.get_run(run_id, owner_id=owner_id))


@app.get("/api/runs/{run_id}")
def read_run(run_id: str, owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    run = _storage().get_run(run_id, owner_id=owner_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found")
    return _public_run(run)


@app.post("/api/runs/{run_id}/resume")
def resume_run(run_id: str, request: ResumeWorkflowRequest, owner_id: str = Depends(current_user_id)) -> dict[str, Any]:
    if request.approved is not True:
        raise HTTPException(status_code=400, detail="User approval is required before resuming.")
    store = _storage()
    run = store.get_run(run_id, owner_id=owner_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found")
    if run["status"] != "failed":
        raise HTTPException(status_code=409, detail="Only failed runs can be resumed.")

    failed_id = run.get("failed_step_id")
    stored_definition = run["definition"]
    stored_steps = stored_definition.get("steps", [])
    positions = {step.get("id"): index for index, step in enumerate(stored_steps)}
    if failed_id not in positions:
        raise HTTPException(status_code=409, detail="Saved run checkpoint is invalid.")
    start_index = positions[failed_id]
    edited = request.workflow.model_dump()
    edited["approved"] = True
    try:
        validate_workflow(edited)
        if len(edited["steps"]) <= start_index:
            raise WorkflowError("Edited workflow does not contain the failed step.")
        if any(canonical_json(before) != canonical_json(after)
               for before, after in zip(stored_steps[:start_index], edited["steps"][:start_index])):
            raise WorkflowError("Steps before the failed step must remain identical to the saved run.")
        validate_resume_checkpoint(edited, start_index, run["results"], run["logs"])
    except (WorkflowError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    if not store.prepare_resume(run_id, edited, run["revision"], owner_id=owner_id):
        raise HTTPException(status_code=409, detail="Run changed before resume could start; reload its latest checkpoint.")
    result = _execute_persisted_run(edited, store=store, run_id=run_id, start_index=start_index,
                                   owner_id=owner_id, initial_results=run["results"], initial_logs=run["logs"])
    store.finish_run(run_id, result)
    return _public_run(store.get_run(run_id, owner_id=owner_id))


@app.get("/api/reports/{report_id}")
def get_report(report_id: str, owner_id: str = Depends(current_user_id)) -> Response:
    if not _storage().owns_report(report_id, owner_id):
        raise HTTPException(status_code=404, detail="Report not found")
    try:
        content = read_report(report_id)
    except WorkflowError:
        raise HTTPException(status_code=404, detail="Report not found") from None
    return Response(content=content, media_type="application/json", headers={
        "Content-Disposition": f'attachment; filename="report-{report_id}.json"'})
