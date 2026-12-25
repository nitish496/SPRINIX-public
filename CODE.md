# Code Map

## Layout
- `backend/contracts.py` — allowlisted action/parameter schemas and full dependency/branch validation.
- `backend/engine.py` — bounded CSV load, filter, sort, stats, JSON report, condition evaluation, execution, checkpoint validation/resume, interruption finalization, and locked bounded report reads.
- `backend/planner.py` — cost-guarded Gemini structured-output call; response normalization and contract validation.
- `backend/auth.py` — Supabase JWT validation via asymmetric JWKS or legacy HS256 Auth-server verification.
- `backend/storage.py` — owner-scoped SQLite workflow/run/report schema, migrations, snapshots, revision CAS, and bounded JSON persistence.
- `backend/main.py` — FastAPI route models, Supabase bearer dependency, CORS, request size limit, health, planner, execute, owner-scoped workflow/history, run recovery, and report routes.
- `backend/tests/test_api.py` — HTTP route/report/planner-disabled tests.
- `backend/tests/test_auth.py` — Supabase auth config/claims, legacy token validation, and real RSA/JWKS verification when PyJWT crypto is installed.
- `backend/tests/test_engine.py` — action, conditional, and workflow validation tests.
- `backend/tests/test_planner.py` — mocked provider, cost gate, malformed response, and sanitization tests.
- `backend/tests/test_recovery.py` — SQLite persistence, run history, controlled recovery, exception-finalization tests.
- `backend/tests/test_engine_regressions.py`, `test_contract_types.py` — numerical, typed-dataflow, conditional and checkpoint regressions.
- `backend/tests/test_interruption.py`, `test_interruption_storage.py` — real process exits, restart recovery, checkpoint migrations/fallbacks.
- `backend/tests/test_report_concurrency.py` — concurrent report writes, bounded snapshots, retention.
- `backend/tests/test_safety_limits.py` — CSV/report/storage limits, nonfinite values, in-memory DB rejection, revision CAS.
- `backend/tests/test_api.py` also covers missing/invalid bearer rejection, CORS auth headers, and cross-user workflow/run/report isolation.
- `frontend/src/App.test.tsx` — approval boundary, resume, expired-session, and list-error tests (Vitest, mocked Supabase and API).
- `backend/reports/` — generated JSON reports; ignored except `.gitkeep`.
- `backend/workflow_builder.sqlite3` — default local SQLite database (ignored).
- `data/students.csv` — bundled synthetic demo dataset with numbered student labels.
- `frontend/src/` — SPRINIX frontend screens and connected Supabase/backend flows.
- `requirements.txt`, `.env.example`, `.gitignore`, `README.md`, `DEMO_SCRIPT.md` — dependencies, config template, exclusions, setup and demo.

## Workflow contract
- Request: `{ approved: boolean, steps: [{ id, action, params }] }`; 1–20 ordered IDs `step-1`…`step-20`.
- Data references point to earlier steps. Branch targets point to later steps. Branch operators are fixed allowlisted comparators.
- `generate_report` takes exactly one of `source_step` or `source_steps` (1–20 unique prior steps).
- Planner output is always `approved:false`; execution requires explicit approval. In the website, any change to the steps clears validation and approval.

## API routes
- `GET /api/health`
- `GET /api/workflows?limit=50` — owner-scoped workflow metadata list.
- `POST /api/workflows/plan`
- `POST /api/workflows/validate` — draft-only validation without actions.
- `POST /api/workflows/execute`
- `POST /api/workflows`; `GET /api/workflows/{workflow_id}`
- `GET /api/workflows/{workflow_id}/runs?limit=50` — newest-first metadata/log_count only (limit 1–100); use GET run for full results/logs.
- `POST /api/workflows/{workflow_id}/runs`; `GET /api/runs/{run_id}`
- `POST /api/runs/{run_id}/resume`
- `GET /api/reports/{report_id}`

All API routes except health require a Supabase bearer token. Set `SUPABASE_URL`; set `SUPABASE_PUBLISHABLE_KEY` for legacy HS256 projects. The free Render demo uses ephemeral `/tmp/sprinix` paths and can lose records after restart.

## Commands (project root)
- `python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt`
- `.venv/bin/uvicorn backend.main:app --host 127.0.0.1 --port 8000 --workers 1`
- `.venv/bin/python -m unittest discover -s backend/tests -v`
- `PYTHONPYCACHEPREFIX=/tmp/workflow-builder-pycache .venv/bin/python -m py_compile backend/*.py backend/tests/*.py`
- Frontend: `cd frontend && npm ci && npm test && npm run build`; use the Vercel project root `frontend/`.
