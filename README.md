# SPRINIX — Describe. Automate. Achieve.

A local prototype for planning, validating, and running small data workflows. The backend uses a fixed allowlist of Python actions; it never runs model-generated Python, shell commands, or arbitrary expressions.

## Current status

The backend supports CSV loading from `data/`, numeric filtering and sorting, summary statistics, JSON report generation, `if_else` branches, saved workflows, run history, and approved recovery from a failed step. Drafts can be validated without execution. Execution approval must be the literal JSON boolean `true`; strings such as `"true"` and numbers such as `1` are rejected.

The Gemini planner route is implemented, but live Gemini access has not been verified. It stays disabled unless both `GEMINI_API_KEY` is present and `GEMINI_FREE_TIER_CONFIRMED=true`. No key is configured in this checkout. Do not set that flag until you have checked the key's billing plan. Planning sends the written instruction to Google; do not include private data.

Protected API routes require a signed-in Supabase user access token. The backend verifies asymmetric tokens against the project's JWKS and scopes saved workflows, runs, and reports to the verified `sub` user ID. Health is the only unauthenticated API route. For legacy HS256 Supabase projects, the backend validates tokens through Supabase Auth's `/user` endpoint and requires the publishable API key. Never use a service-role key in the frontend or as a JWT signing secret.

The React/Vite frontend implements the SPRINIX homepage, Supabase sign-in, workflow prompt/review/run/results, fixing and resuming a failed run, saved workflows with their past runs, and settings. It uses the supplied dark palette and typefaces. `npm run build` runs the TypeScript check and production bundle, and `npm test` runs the approval, resume, and session tests.

## Run the backend

Python 3.9 or newer is required. From the project root:

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
uvicorn backend.main:app --host 127.0.0.1 --port 8000 --workers 1
```

The API will be available at `http://127.0.0.1:8000`. Every route except health returns `503` until `SUPABASE_URL` is set. To use sign-in locally, copy `.env.example` to `.env`, fill in `SUPABASE_URL`, and load it before starting Uvicorn (`set -a; . ./.env; set +a`). The database defaults to `backend/workflow_builder.sqlite3`; set `WORKFLOW_DB_PATH` to choose another file location. Use one Uvicorn worker and one server process per database. Startup recovery assumes other runs marked `running` were interrupted; multiple workers or servers sharing a database are unsupported.

## Run the frontend

Node.js 20.19+ or 22.12+ is required. Start the API first, then in another terminal run:

```sh
cd frontend
npm ci
cp .env.example .env.local
npm run dev
```

Set the three public frontend values in `frontend/.env.local`: Supabase project URL, Supabase publishable key, and the local API URL (or leave the API URL empty to use the Vite proxy). Never place Gemini, Supabase secret, or service-role keys in a `VITE_*` variable.

## Render backend deployment

`render.yaml` provisions a zero-cost demo service with one worker and no secret prompts. SQLite and reports are written under `/tmp/sprinix`; Render may clear this temporary storage on restart, sleep, or redeploy, so saved workflows and history are demo-only. Before enabling sign-in, add `SUPABASE_URL` in Render. Set `SUPABASE_PUBLISHABLE_KEY` only for projects using legacy HS256 keys. Set `FRONTEND_ORIGINS` to the exact deployed Vercel origin (no path or trailing slash). For local browser development, add `http://localhost:5173` as a comma-separated origin. Add `GEMINI_API_KEY` in Render's environment settings only when you are ready, and keep `GEMINI_FREE_TIER_CONFIRMED=false` until the key's billing terms are checked. Never put the Gemini key in the frontend.

The frontend signs users in through Supabase Auth and sends the session access token as `Authorization: Bearer <access_token>` on every `/api/*` request except `/api/health`. For Vercel, set `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, and `VITE_API_BASE_URL`. The frontend Supabase publishable key is public; never expose a service-role key.

Deploy the `frontend/` directory as the Vercel project root. The backend is deployed from the repository root using `render.yaml`. Set frontend variables in Vercel Project Settings → Environment Variables and backend variables in Render → Environment. Secret values stay server-side in Render; `VITE_*` values are included in the browser build and must never contain secrets. Configure Google OAuth credentials in the Supabase Auth provider settings.

Render's free instance is intentionally temporary for the requested zero-cost demo. Saved workflows, run history, and generated reports can disappear on restart, sleep, or redeploy. Use one worker; SQLite is local to a single instance.

Saved runs persist a checkpoint after each completed or skipped step. On startup, an interrupted run becomes a visible failure at its next unfinished step, preserving the completed prefix. It requires review and approval before resume. If every step was checkpointed, startup records the run as succeeded. Startup does not execute actions automatically.

In a second terminal, run the backend tests:

```sh
source .venv/bin/activate
python -m unittest discover -s backend/tests -v
```

The project tests cover the local engine, validation, API routes, authentication, report downloads, branching, and failed-run recovery. Planner unit tests use mocked provider responses; they do not prove that a live Gemini request works.

## Optional Gemini planner setup

The planner uses a model response only to propose a JSON draft. The backend validates it against the local action registry, and the returned plan is always unapproved. The model cannot execute actions.

1. Check in Google AI Studio that your key is on an eligible free tier.
2. Copy `.env.example` to `.env`, add the key locally, and set `GEMINI_FREE_TIER_CONFIRMED=true` only after that check.
3. Load the variables in the shell before starting Uvicorn:

   ```sh
   set -a
   . ./.env
   set +a
   uvicorn backend.main:app --host 127.0.0.1 --port 8000 --workers 1
   ```

`.env` is excluded from Git. Never put the key in frontend code or share it in chat. If the guard is not satisfied, `POST /api/workflows/plan` returns `503` without making a provider request.

Unsupported requests return `422` with a refusal rather than a substitute workflow. Malformed, blocked, or incomplete provider responses are rejected. These behaviors are covered by mocked tests; live Gemini remains unverified.

## Workflow actions

- `load_csv`: read a CSV file from the bundled `data/` folder.
- `filter_rows`: filter numeric values with `lt`, `lte`, `eq`, `gte`, or `gt`.
- `sort_rows`: sort rows by a numeric or text column; `direction` must be exactly `asc` or `desc`.
- `calculate_stats`: count, average, minimum, and maximum for a numeric column.
- `generate_report`: save one or more previous outputs as a downloadable JSON report.
- `if_else`: branch on a prior result using a fixed comparison operator.

Step IDs must be ordered (`step-1`, `step-2`, …); references must point to earlier steps. Branch targets point to later steps. Unsupported actions, path traversal, malformed references, and unapproved execution are rejected.

Request bodies are limited to 1 MiB. The server keeps the 100 newest report files across all users; downloading an older one returns `404`.

## API routes

- `GET /api/health` — local service status.
- `GET /api/workflows?limit=50` — newest workflow metadata for the signed-in user.
- `POST /api/workflows/plan` — propose a draft from `{ "instruction": "..." }` (requires the Gemini guard above).
- `POST /api/workflows/validate` — validate `{ "approved": false, "steps": [...] }` without approving it or running actions; success returns `{ "valid": true }`.
- `POST /api/workflows/execute` — validate and run an approved workflow directly.
- `POST /api/workflows` — save a draft with `{ "name": "...", "workflow": { "approved": false, "steps": [...] } }`.
- `GET /api/workflows/{workflow_id}` — retrieve a saved workflow.
- `GET /api/workflows/{workflow_id}/runs?limit=50` — list newest-first metadata; `limit` is 1–100. Entries contain IDs, status, failed step, revision, timestamps, and `log_count`, without definitions, results, or full logs.
- `POST /api/workflows/{workflow_id}/runs` — start a saved run with `{ "approved": true }`.
- `GET /api/runs/{run_id}` — inspect run status, workflow definition, results, and logs.
- `POST /api/runs/{run_id}/resume` — submit an approved edited workflow after a failure. Steps before the failed step must remain unchanged.
- `GET /api/reports/{report_id}` — download a report using the path returned by a successful run.

All API routes except `/api/health` require `Authorization: Bearer <Supabase access token>`. A workflow, run, or report owned by another user is returned as `404`.

For the website: plan → let the user edit → call `/validate` → request explicit approval → call `/execute`, or save the draft and start a saved run. Use the history list for a lightweight overview and `GET /api/runs/{run_id}` for full results and logs. The direct `/execute` route does not provide durable saved-run history or restart recovery.

See [DEMO_SCRIPT.md](DEMO_SCRIPT.md) for complete request examples, branching, and recovery.
