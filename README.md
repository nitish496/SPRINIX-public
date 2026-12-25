# SPRINIX

**Review the plan before running a CSV workflow.**

SPRINIX is a coursework prototype for small data tasks. Draft a workflow, review its steps, approve the run, and inspect the results. The homepage includes an interactive sample you can run without an account. The bundled [demo dataset](data/students.csv) uses numbered fictional student labels.

![The SPRINIX homepage and its interactive class score worksheet](docs/images/workflow-home.jpg)

`Python` · `FastAPI` · `React` · `TypeScript` · `SQLite` · `Supabase Auth`

## From CSV to report

| Stage | What you can do |
| --- | --- |
| **Draft** | Try the browser sample, import a JSON draft, or use the optional Gemini planner. |
| **Review** | Inspect the ordered steps, validate the plan, and save a draft without running it. |
| **Run** | Approve the workflow to run approved actions. Review interrupted runs before resuming. |
| **Export** | Search and export rows as CSV, download a JSON report, or revisit run history. |

The engine exposes six actions: load, filter, sort, summarize, generate a report, and branch. Its action registry controls execution. The optional Gemini planner returns unapproved drafts. Live Gemini access is unverified.

## Try it locally

Use Python 3.11 or newer and Node.js 20.19+ or 22.12+. Start the API from the repository root.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
uvicorn backend.main:app --host 127.0.0.1 --port 8000 --workers 1
```

Check [API health](http://127.0.0.1:8000/api/health). The browser interface runs in a second terminal.

```sh
cd frontend
npm ci
cp .env.example .env.local
npm run dev
```

Open the address Vite prints and try the sample worksheet. To sign in and run workflows, follow the [configuration guide](docs/configuration-and-api.md) to connect your own Supabase project to the frontend and backend. One API process should own the SQLite file.

## Explore

- [Demo walkthrough](DEMO_SCRIPT.md) with a sample workflow, branching, and recovery
- [Architecture and action contract](CODE.md)
- [Configuration, hosting, and API reference](docs/configuration-and-api.md)

```sh
python -m unittest discover -s backend/tests
cd frontend
npm test
npm run build
```

[MIT](LICENSE) covers the original application code. See the [license scope](LICENSE-SCOPE.md).
