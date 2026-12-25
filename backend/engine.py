"""A small allowlisted workflow engine. It never evaluates generated code."""
from __future__ import annotations

import csv
import copy
import io
import json
import math
import os
import re
import sys
import tempfile
import threading
import uuid
from pathlib import Path
from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN, localcontext
from typing import Any, Callable, Optional, Union
from backend.contracts import WorkflowValidationError, validate_workflow

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
REPORT_DIR = Path(os.environ.get("WORKFLOW_REPORT_DIR") or (ROOT / "backend" / "reports")).resolve()
MAX_ROWS = 20_000
MAX_CSV_BYTES = 5 * 1024 * 1024
MAX_CSV_FIELD_CHARS = 64 * 1024
MAX_CSV_COLUMNS = 128
MAX_REPORT_BYTES = 2 * 1024 * 1024
MAX_REPORT_FILES = 100
MAX_RUN_RESULT_BYTES = 4 * 1024 * 1024
MAX_RUN_LOG_ENTRIES = 500
MAX_STATS_INPUT_CHARS = 1024
MAX_STATS_DIGITS = 640
MIN_STATS_EXPONENT = -324
MAX_STATS_ADJUSTED_EXPONENT = 308
MAX_STATS_ABSOLUTE = Decimal(str(sys.float_info.max))
REPORT_NAME = re.compile(r"^[0-9a-f]{32}\.json$")
_REPORT_LOCK = threading.Lock()


WorkflowError = WorkflowValidationError


def load_csv(filename: str) -> list[dict[str, str]]:
    # Only files under the bundled data directory are accessible.
    if not filename or Path(filename).name != filename or not filename.endswith(".csv"):
        raise WorkflowError("Choose a CSV file from the bundled data folder.")
    path = (DATA_DIR / filename).resolve()
    if path.parent != DATA_DIR.resolve() or not path.is_file():
        raise WorkflowError("CSV file was not found in the bundled data folder.")
    try:
        if path.stat().st_size > MAX_CSV_BYTES:
            raise WorkflowError(f"CSV exceeds the {MAX_CSV_BYTES} byte limit.")
        with path.open("rb") as handle:
            payload = handle.read(MAX_CSV_BYTES + 1)
        if len(payload) > MAX_CSV_BYTES:
            raise WorkflowError(f"CSV exceeds the {MAX_CSV_BYTES} byte limit.")
        text = payload.decode("utf-8-sig")
        csv.field_size_limit(MAX_CSV_FIELD_CHARS)
        reader = csv.DictReader(io.StringIO(text, newline=""))
        fieldnames = reader.fieldnames or []
        if not fieldnames or len(fieldnames) > MAX_CSV_COLUMNS or len(set(fieldnames)) != len(fieldnames):
            raise WorkflowError(f"CSV must have 1 to {MAX_CSV_COLUMNS} unique columns.")
        rows = []
        for row in reader:
            if len(rows) >= MAX_ROWS:
                raise WorkflowError(f"CSV exceeds the {MAX_ROWS} row limit.")
            if None in row or any(value is not None and len(value) > MAX_CSV_FIELD_CHARS for value in row.values()):
                raise WorkflowError("CSV contains an oversized field or row.")
            rows.append(row)
    except WorkflowError:
        raise
    except (OSError, UnicodeDecodeError, csv.Error) as exc:
        raise WorkflowError("CSV could not be read as a valid bounded UTF-8 file.") from exc
    if not rows:
        raise WorkflowError("CSV has no data rows.")
    return rows


def filter_rows(rows: list[dict[str, Any]], column: str, operator: str, value: Any) -> list[dict[str, Any]]:
    if operator not in {"lt", "lte", "eq", "gte", "gt"}:
        raise WorkflowError("Filter operator must be lt, lte, eq, gte, or gt.")
    try:
        target = Decimal(str(value))
        if not target.is_finite():
            raise WorkflowError("Filter inputs must be finite numbers.")
        if not rows:
            return []
        if column not in rows[0]:
            raise WorkflowError(f"Unknown column: {column}")
        def number(row: dict[str, Any]) -> Decimal:
            value = Decimal(str(row[column]))
            if not value.is_finite():
                raise WorkflowError("Filter inputs must be finite numbers.")
            return value
        tests = {"lt": lambda n: n < target, "lte": lambda n: n <= target,
                 "eq": lambda n: n == target, "gte": lambda n: n >= target,
                 "gt": lambda n: n > target}
        return [row for row in rows if tests[operator](number(row))]
    except (TypeError, ValueError, OverflowError, InvalidOperation) as exc:
        if isinstance(exc, WorkflowError):
            raise
        raise WorkflowError("Filter column and value must contain numbers.") from exc


def calculate_stats(rows: list[dict[str, Any]], column: str) -> dict[str, Union[float, int]]:
    if not rows:
        raise WorkflowError("Statistics need at least one row, but the source step returned none.")
    if column not in rows[0]:
        raise WorkflowError(f"Unknown column: {column}")
    if len(rows) > MAX_ROWS:
        raise WorkflowError(f"Statistics source exceeds the {MAX_ROWS} row limit.")
    try:
        values = []
        for row in rows:
            token = str(row[column])
            if len(token) > MAX_STATS_INPUT_CHARS:
                raise WorkflowError("Statistics value exceeds its supported numeric range.")
            value = Decimal(token)
            if not value.is_finite():
                raise WorkflowError("Statistics values must be finite numbers.")
            digits = value.as_tuple()
            if (len(digits.digits) > MAX_STATS_DIGITS or digits.exponent < MIN_STATS_EXPONENT
                    or digits.exponent > MAX_STATS_ADJUSTED_EXPONENT
                    or value.adjusted() > MAX_STATS_ADJUSTED_EXPONENT
                    or value.copy_abs() > MAX_STATS_ABSOLUTE):
                raise WorkflowError("Statistics value exceeds its supported numeric range.")
            values.append(value)
    except WorkflowError:
        raise
    except (TypeError, ValueError, OverflowError, InvalidOperation, KeyError) as exc:
        raise WorkflowError("Statistics column must contain numbers.") from exc

    def json_number(value: Decimal) -> Union[int, float]:
        if value == value.to_integral_value():
            return int(value)
        number = float(value)
        if not math.isfinite(number) or (number == 0 and value != 0):
            raise WorkflowError("Statistics value cannot be represented as a finite JSON number.")
        return number

    # Input bounds keep exact sums within 640 significant digits, including
    # the row-count growth. Division/rounding use a fixed bounded context.
    with localcontext() as context:
        context.prec = 700
        context.Emax = 1000
        context.Emin = -1000
        average = (sum(values, Decimal(0)) / len(values)).quantize(Decimal("0.01"), rounding=ROUND_HALF_EVEN)
        return {"count": len(values), "average": json_number(average),
                "minimum": json_number(min(values)), "maximum": json_number(max(values))}


def sort_rows(rows: list[dict[str, Any]], column: str, direction: str) -> list[dict[str, Any]]:
    """Return a stable sorted copy, preferring numeric ordering for numeric columns."""
    if not isinstance(direction, str) or direction not in {"asc", "desc"}:
        raise WorkflowError("Sort direction must be asc or desc.")
    if not isinstance(column, str) or not column.strip() or len(column) > 200:
        raise WorkflowError("Sort column must be a bounded non-empty string.")
    if not isinstance(rows, list):
        raise WorkflowError("Sort source must be a list of rows.")
    if len(rows) > MAX_ROWS:
        raise WorkflowError(f"Sort source exceeds the {MAX_ROWS} row limit.")
    if not rows:
        return []
    if any(not isinstance(row, dict) or column not in row for row in rows):
        raise WorkflowError(f"Unknown column: {column}")

    values = [row[column] for row in rows]
    if any(not isinstance(value, str) or len(value) > MAX_CSV_FIELD_CHARS for value in values):
        raise WorkflowError("Sort values must be bounded strings.")
    numeric_values: list[Decimal] = []
    all_numeric = True
    for value in values:
        try:
            number = Decimal(value)
        except (TypeError, ValueError, OverflowError, InvalidOperation):
            all_numeric = False
            continue
        if not number.is_finite():
            raise WorkflowError("Sort values must be finite numbers or bounded strings.")
        numeric_values.append(number)

    reverse = direction == "desc"
    if all_numeric:
        return [row for _, row in sorted(zip(numeric_values, rows), key=lambda pair: pair[0], reverse=reverse)]
    return sorted(rows, key=lambda row: row[column].casefold(), reverse=reverse)


def _prune_reports_before_write() -> None:
    reports = [path for path in REPORT_DIR.iterdir()
               if REPORT_NAME.fullmatch(path.name) and path.is_file() and not path.is_symlink()]
    reports.sort(key=lambda path: path.stat().st_mtime_ns, reverse=True)
    for path in reports[max(0, MAX_REPORT_FILES - 1):]:
        try:
            path.unlink()
        except OSError as exc:
            raise WorkflowError("Could not retire an older report; no new report was written.") from exc


def _bounded_json_bytes(document: Any, limit: int) -> bytes:
    encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    chunks = []
    size = 0
    for chunk in encoder.iterencode(document):
        encoded = chunk.encode("utf-8")
        size += len(encoded)
        if size > limit:
            raise WorkflowError(f"Report exceeds the {limit} byte limit.")
        chunks.append(encoded)
    return b"".join(chunks)


def generate_report(title: str, sections: list[dict[str, Any]]) -> dict[str, str]:
    report_id = uuid.uuid4().hex
    document = {"title": title[:120], "sections": sections}
    try:
        payload = _bounded_json_bytes(document, MAX_REPORT_BYTES)
    except WorkflowError:
        raise
    except (TypeError, ValueError, OverflowError) as exc:
        raise WorkflowError("Report contains values that cannot be safely encoded as JSON.") from exc
    # Retention and publication form one transaction within this process.
    # Concurrent writers must not prune or stat files another writer removes.
    with _REPORT_LOCK:
        temporary_path = None
        try:
            REPORT_DIR.mkdir(parents=True, exist_ok=True)
            path = REPORT_DIR / f"{report_id}.json"
            _prune_reports_before_write()
            with tempfile.NamedTemporaryFile(dir=str(REPORT_DIR), prefix=".report-", suffix=".tmp", delete=False) as handle:
                temporary_path = Path(handle.name)
                handle.write(payload)
            os.replace(str(temporary_path), str(path))
        except OSError as exc:
            if temporary_path is not None:
                try:
                    temporary_path.unlink(missing_ok=True)
                except OSError:
                    pass
            raise WorkflowError("Report could not be written safely.") from exc
    return {"report_id": report_id, "download_path": f"/api/reports/{report_id}"}


def read_report(report_id: str) -> bytes:
    """Read a bounded report snapshot while retention cannot remove its file."""
    if not isinstance(report_id, str) or not re.fullmatch(r"[0-9a-f]{32}", report_id):
        raise WorkflowError("Report not found.")
    with _REPORT_LOCK:
        try:
            candidate = REPORT_DIR / f"{report_id}.json"
            path = candidate.resolve()
            if (candidate.is_symlink() or path.parent != REPORT_DIR.resolve()
                    or not path.is_file()):
                raise WorkflowError("Report not found.")
            if path.stat().st_size > MAX_REPORT_BYTES:
                raise WorkflowError("Report exceeds its safe size limit.")
            with path.open("rb") as handle:
                payload = handle.read(MAX_REPORT_BYTES + 1)
            if len(payload) > MAX_REPORT_BYTES:
                raise WorkflowError("Report exceeds its safe size limit.")
            return payload
        except OSError as exc:
            raise WorkflowError("Report not found.") from exc


def _matches_condition(source: Any, condition: dict[str, Any]) -> bool:
    if not isinstance(source, dict) or condition["field"] not in source:
        raise WorkflowError("Condition source does not contain the requested field.")
    actual, expected, operator = source[condition["field"]], condition["value"], condition["operator"]
    if any(isinstance(value, float) and not math.isfinite(value) for value in (actual, expected)):
        raise WorkflowError("Condition values must be finite.")
    if operator in {"lt", "lte", "gt", "gte"}:
        if (isinstance(actual, bool) or not isinstance(actual, (int, float)) or
                isinstance(expected, bool) or not isinstance(expected, (int, float))):
            raise WorkflowError("Ordered condition comparisons require numeric values.")
        return {"lt": lambda: actual < expected, "lte": lambda: actual <= expected,
                "gt": lambda: actual > expected, "gte": lambda: actual >= expected}[operator]()
    if operator == "contains":
        if isinstance(actual, str) and isinstance(expected, str):
            return expected in actual
        if isinstance(actual, list):
            return expected in actual
        raise WorkflowError("contains requires a string or list source and a compatible value.")
    return actual == expected if operator == "eq" else actual != expected


def _completed_checkpoint_state(workflow: dict[str, Any], start_index: int,
                                results: Any, logs: Any) -> set[str]:
    """Validate a durable completed prefix and reconstruct branch decisions."""
    steps = workflow["steps"]
    if isinstance(start_index, bool) or not isinstance(start_index, int) or not 0 <= start_index <= len(steps):
        raise WorkflowError("Checkpoint index is invalid.")
    if (not isinstance(results, dict) or not isinstance(logs, list)
            or len(logs) + len(steps) - start_index > MAX_RUN_LOG_ENTRIES):
        raise WorkflowError("Checkpoint is incomplete or exceeds the execution history limit.")
    positions = {step["id"]: index for index, step in enumerate(steps)}
    latest: dict[str, str] = {}
    for entry in logs:
        if (not isinstance(entry, dict) or not isinstance(entry.get("step_id"), str)
                or entry["step_id"] not in positions or not isinstance(entry.get("status"), str)
                or entry["status"] not in {"succeeded", "failed", "skipped"}):
            raise WorkflowError("Checkpoint logs are invalid.")
        if positions[entry["step_id"]] >= start_index and entry["status"] != "failed":
            raise WorkflowError("Checkpoint logs contain completed steps beyond the checkpoint.")
        latest[entry["step_id"]] = entry["status"]
    if set(results) - {step["id"] for step in steps[:start_index]}:
        raise WorkflowError("Checkpoint contains results beyond the completed prefix.")
    try:
        _bounded_json_bytes(results, MAX_RUN_RESULT_BYTES)
    except (TypeError, ValueError, OverflowError) as exc:
        raise WorkflowError("Checkpoint results must contain bounded finite JSON values.") from exc

    skipped: set[str] = set()
    for step in steps[:start_index]:
        if step["action"] == "if_else":
            branch_result = results.get(step["id"])
            if not isinstance(branch_result, dict) or not isinstance(branch_result.get("matched"), bool):
                raise WorkflowError("Checkpoint is missing a prior branch decision.")
            unchosen = "false_branch" if branch_result["matched"] else "true_branch"
            skipped.update(step["params"][unchosen])
    for step in steps[:start_index]:
        step_id = step["id"]
        expected = "skipped" if step_id in skipped else "succeeded"
        if latest.get(step_id) != expected:
            raise WorkflowError("Checkpoint does not contain a complete step prefix.")
        if (expected == "succeeded") != (step_id in results):
            raise WorkflowError("Checkpoint results do not match its step logs.")
    return skipped


def interrupted_result(workflow: dict[str, Any], checkpoint_index: int,
                       results: Any, logs: Any,
                       error: str = "Execution was interrupted before this step completed.") -> dict[str, Any]:
    """Finalize an interruption without treating unselected branch steps as failures."""
    workflow = validate_workflow(workflow)
    if not isinstance(error, str) or not error.strip() or len(error) > 500:
        raise WorkflowError("Interruption error must be a non-empty bounded string.")
    skipped = _completed_checkpoint_state(workflow, checkpoint_index, results, logs)
    saved_results, saved_logs = copy.deepcopy(results), copy.deepcopy(logs)
    steps = workflow["steps"]
    for step in steps[checkpoint_index:]:
        if step["id"] in skipped:
            saved_logs.append({"step_id": step["id"], "action": step["action"], "status": "skipped"})
            continue
        saved_logs.append({"step_id": step["id"], "action": step["action"],
                           "status": "failed", "error": error})
        return {"status": "failed", "results": saved_results, "logs": saved_logs}
    return {"status": "succeeded", "results": saved_results, "logs": saved_logs}


def validate_resume_checkpoint(workflow: dict[str, Any], start_index: int,
                               results: Any, logs: Any) -> None:
    """Reject inconsistent or non-failed checkpoints before accepting a resume."""
    workflow = validate_workflow(workflow)
    steps = workflow["steps"]
    skipped = _completed_checkpoint_state(workflow, start_index, results, logs)
    if start_index == len(steps) or not logs:
        raise WorkflowError("Resume checkpoint does not identify a failed step.")
    failed_id = steps[start_index]["id"]
    if failed_id in skipped:
        raise WorkflowError("The failed step is marked as skipped in its checkpoint.")
    if logs[-1].get("step_id") != failed_id or logs[-1].get("status") != "failed":
        raise WorkflowError("Resume checkpoint does not identify the latest failed step.")
    latest = {entry["step_id"]: entry["status"] for entry in logs}
    if latest.get(failed_id) != "failed" or failed_id in results:
        raise WorkflowError("Resume checkpoint failed-step state is inconsistent.")


def execute_workflow(workflow: dict[str, Any], *, start_index: int = 0,
                     initial_results: Any = None, initial_logs: Any = None,
                     on_checkpoint: Optional[Callable[[dict[str, Any], list[dict[str, Any]], int], None]] = None,
                     ) -> dict[str, Any]:
    workflow = validate_workflow(workflow)
    steps = workflow["steps"]
    if isinstance(start_index, bool) or not isinstance(start_index, int) or not 0 <= start_index < len(steps):
        raise WorkflowError("Execution start index is invalid.")
    resuming = initial_results is not None or initial_logs is not None
    if start_index == 0 and not resuming:
        if initial_results not in (None, {}) or initial_logs not in (None, []):
            raise WorkflowError("Initial checkpoint data is allowed only when resuming.")
        results: dict[str, Any] = {}
        logs: list[dict[str, Any]] = []
        skipped: set[str] = set()
    else:
        validate_resume_checkpoint(workflow, start_index, initial_results, initial_logs)
        results = copy.deepcopy(initial_results)
        logs = copy.deepcopy(initial_logs)
        skipped = set()
        for step in steps[:start_index]:
            if step["action"] == "if_else":
                matched = results[step["id"]]["matched"]
                skipped.update(step["params"]["false_branch" if matched else "true_branch"])
    if len(logs) + len(steps) - start_index > MAX_RUN_LOG_ENTRIES:
        raise WorkflowError("Workflow execution history reached its safe size limit.")
    for step_index, step in enumerate(steps[start_index:], start=start_index):
        action, params = step.get("action"), step.get("params", {})
        if step["id"] in skipped:
            logs.append({"step_id": step["id"], "action": action, "status": "skipped"})
            if on_checkpoint is not None:
                on_checkpoint(copy.deepcopy(results), copy.deepcopy(logs), step_index + 1)
            continue
        try:
            if action == "load_csv":
                output = load_csv(params.get("filename", "students.csv"))
            elif action == "filter_rows":
                source = results.get(params.get("source_step"))
                if not isinstance(source, list): raise WorkflowError("Unknown source step.")
                output = filter_rows(source, params.get("column", ""), params.get("operator", ""), params.get("value"))
            elif action == "calculate_stats":
                source = results.get(params.get("source_step"))
                if not isinstance(source, list): raise WorkflowError("Unknown source step.")
                output = calculate_stats(source, params.get("column", ""))
            elif action == "sort_rows":
                source = results.get(params.get("source_step"))
                if not isinstance(source, list): raise WorkflowError("Unknown source step.")
                output = sort_rows(source, params.get("column", ""), params.get("direction", ""))
            elif action == "generate_report":
                source_ids = params.get("source_steps", [params.get("source_step")])
                sections = []
                for source_id in source_ids:
                    source = results.get(source_id)
                    if source is None:
                        raise WorkflowError("Unknown source step.")
                    sections.append({"step": source_id, "result": source})
                output = generate_report(str(params.get("title", "Workflow report")),
                                         sections)
            elif action == "if_else":
                source = results.get(params["condition"]["source_step"])
                matched = _matches_condition(source, params["condition"])
                output = {"matched": matched}
                unchosen = "false_branch" if matched else "true_branch"
                skipped.update(params[unchosen])
            else:
                # validate_workflow rejects unregistered actions before any
                # side effects can occur.
                raise WorkflowError(f"Unsupported action: {action}")
            candidate_results = dict(results)
            candidate_results[step["id"]] = output
            encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            size = 0
            for chunk in encoder.iterencode(candidate_results):
                size += len(chunk.encode("utf-8"))
                if size > MAX_RUN_RESULT_BYTES:
                    raise WorkflowError(f"Workflow results exceed the {MAX_RUN_RESULT_BYTES} byte limit.")
            results[step["id"]] = output
            logs.append({"step_id": step["id"], "action": action, "status": "succeeded"})
        except WorkflowError as exc:
            logs.append({"step_id": step["id"], "action": action, "status": "failed", "error": str(exc)})
            return {"status": "failed", "results": results, "logs": logs}
        except Exception:
            logs.append({"step_id": step["id"], "action": action, "status": "failed",
                         "error": "Action failed due to an internal error."})
            return {"status": "failed", "results": results, "logs": logs}
        # Persistence is outside the action error boundary: a failed durable
        # checkpoint must stop execution before any following action runs.
        if on_checkpoint is not None:
            on_checkpoint(copy.deepcopy(results), copy.deepcopy(logs), step_index + 1)
    return {"status": "succeeded", "results": results, "logs": logs}
