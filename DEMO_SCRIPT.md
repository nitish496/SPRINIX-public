# Backend Demo Script

This demo uses the bundled `data/students.csv`. Start the backend using the README instructions, then send requests to `http://127.0.0.1:8000` from another terminal or an API client.

Except for the health check, every request requires `Authorization: Bearer <Supabase session access token>`. Sign in with the frontend's Supabase client and use its current `session.access_token`; do not use or expose the service-role key. For example, add `-H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"` to each API `curl` request.

## 1. Health check

```sh
curl http://127.0.0.1:8000/api/health
```

Expected: `{"status":"ok"}`.

## 2. Required student workflow

Send the plan request if the Gemini key and free-tier guard are configured:

```json
POST /api/workflows/plan
{"instruction":"Read students.csv, find students scoring below 40, calculate the class average, and generate a report."}
```

Planning returns a draft with `approved: false`. Inspect and edit the steps before approving. If Gemini is not configured, use the same example steps below as the local demo plan; this is a manually supplied plan, not an AI result.

Before execution, send the edited draft to `POST /api/workflows/validate` with `approved: false` and its `steps`. It returns `{ "valid": true }` when the structure is supported and performs no actions. Only after the user approves should the website send literal JSON `true` for execution approval. `"true"`, `1`, and other coerced values are rejected. A planner request requiring unsupported actions returns `422` without a replacement workflow.

```json
POST /api/workflows/execute
{
  "approved": true,
  "steps": [
    {"id":"step-1","action":"load_csv","params":{"filename":"students.csv"}},
    {"id":"step-2","action":"filter_rows","params":{"source_step":"step-1","column":"score","operator":"lt","value":40}},
    {"id":"step-3","action":"calculate_stats","params":{"source_step":"step-1","column":"score"}},
    {"id":"step-4","action":"generate_report","params":{"source_steps":["step-2","step-3"],"title":"Students below 40 and class average"}}
  ]
}
```

Expected results: three students score below 40 (37, 28, and 33); the class average is 57. The response includes step logs and a report download path. Open that path to see both outputs in the generated JSON report.

## 3. Conditional branch

Use the class average (57) from step 2. This workflow takes the true branch because 57 is below 60; the false-branch report is logged as skipped.

```json
{
  "approved": true,
  "steps": [
    {"id":"step-1","action":"load_csv","params":{"filename":"students.csv"}},
    {"id":"step-2","action":"calculate_stats","params":{"source_step":"step-1","column":"score"}},
    {"id":"step-3","action":"if_else","params":{"condition":{"source_step":"step-2","field":"average","operator":"lt","value":60},"true_branch":["step-4"],"false_branch":["step-5"]}},
    {"id":"step-4","action":"generate_report","params":{"source_step":"step-2","title":"Average below 60"}},
    {"id":"step-5","action":"generate_report","params":{"source_step":"step-2","title":"Average at least 60"}}
  ]
}
```

## 4. Save, fail, correct, and resume

Save a workflow whose filter uses a missing column:

```json
POST /api/workflows
{
  "name":"Recovery demo",
  "workflow":{"approved":false,"steps":[
    {"id":"step-1","action":"load_csv","params":{"filename":"students.csv"}},
    {"id":"step-2","action":"filter_rows","params":{"source_step":"step-1","column":"missing","operator":"lt","value":40}},
    {"id":"step-3","action":"generate_report","params":{"source_steps":["step-2"],"title":"Recovered results"}}
  ]}
}
```

Copy the returned `workflow_id`, then start it:

```json
POST /api/workflows/{workflow_id}/runs
{"approved":true}
```

The run should fail visibly at `step-2`. Copy its `run_id`. Correct only the failing step's column to `score`, preserve `step-1`, and approve the edited workflow:

```json
POST /api/runs/{run_id}/resume
{
  "approved":true,
  "workflow":{"approved":true,"steps":[
    {"id":"step-1","action":"load_csv","params":{"filename":"students.csv"}},
    {"id":"step-2","action":"filter_rows","params":{"source_step":"step-1","column":"score","operator":"lt","value":40}},
    {"id":"step-3","action":"generate_report","params":{"source_steps":["step-2"],"title":"Recovered results"}}
  ]}
}
```

The resumed run retains the original failure log, records the corrected step's success, and reuses the successful output from `step-1`. The API rejects resume if an earlier step changes or approval is missing.

Saved runs also persist completed-step checkpoints. Run only one Uvicorn worker and one server process per database. After an interrupted process restarts, startup marks unfinished runs as failed at the next unfinished step while preserving checkpointed results and logs. Review the run and approve a resume using the route above. A run with every step checkpointed is finalized as succeeded. Startup recovery does not execute actions; the direct `/execute` route has no durable restart recovery.

## Demo honesty

The local engine and route tests run without Gemini. A mocked planner test verifies parsing and validation logic only; it does not count as a live provider integration test. Do not describe Gemini planning as live unless a real, cost-guarded request has been verified with the configured account.

## Sort rows

`sort_rows` accepts a prior row-list in `source_step`, a `column`, and `direction` set to exactly `asc` or `desc`. Numeric-looking columns sort numerically; other text columns sort case-insensitively.

```json
{
  "approved": true,
  "steps": [
    {"id":"step-1","action":"load_csv","params":{"filename":"students.csv"}},
    {"id":"step-2","action":"sort_rows","params":{"source_step":"step-1","column":"score","direction":"desc"}}
  ]
}
```

For the sample data, descending scores start `91, 82, 76, 65` and ascending scores start `28, 33, 37, 44`. The SPRINIX website should call this route using its configured API base URL and the active Supabase bearer token.

## Run history

After saving and starting one or more runs, list their history with:

```text
GET /api/workflows/{workflow_id}/runs?limit=50
```

`limit` accepts 1–100. The response has the form `{ "workflow_id": "...", "runs": [...] }`; entries are newest first and contain lightweight metadata plus `log_count`. Definitions, results, and full logs are omitted. Load full results and logs with `GET /api/runs/{run_id}`. A known workflow with no runs returns an empty list; an unknown workflow returns 404.

## Sign-in scope

The backend does not implement password handling. Supabase Auth handles sign-up, sign-in, and session refresh. The API verifies each access token, then limits workflow, run, and report access to that user. The zero-cost Render demo stores SQLite data under `/tmp`; saved workflows and reports can reset after a restart or redeploy.
