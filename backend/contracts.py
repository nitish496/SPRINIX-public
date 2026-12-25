"""Strict, dependency-free workflow contract validation."""
from __future__ import annotations

import json
import math
from typing import Any


class WorkflowValidationError(ValueError):
    """Raised before execution when a workflow violates the safe contract."""


ACTION_PARAMS = {
    "load_csv": ({"filename"}, set()),
    "filter_rows": ({"source_step", "column", "operator", "value"}, set()),
    "calculate_stats": ({"source_step", "column"}, set()),
    "sort_rows": ({"source_step", "column", "direction"}, set()),
    "generate_report": (set(), {"source_step", "source_steps", "title"}),
    "if_else": ({"condition", "true_branch", "false_branch"}, set()),
}
FILTER_OPERATORS = {"lt", "lte", "eq", "gte", "gt"}
CONDITION_OPERATORS = {"eq", "ne", "lt", "lte", "gt", "gte", "contains"}
ROW_PRODUCING_ACTIONS = {"load_csv", "filter_rows", "sort_rows"}
OUTPUT_FIELDS = {
    "calculate_stats": {"count": "number", "average": "number", "minimum": "number", "maximum": "number"},
    "generate_report": {"report_id": "string", "download_path": "string"},
    "if_else": {"matched": "boolean"},
}


def _object(value: Any, where: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise WorkflowValidationError(f"{where} must be an object.")
    return value


def _text(value: Any, where: str, max_length: int = 200) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > max_length:
        raise WorkflowValidationError(f"{where} must be a non-empty string up to {max_length} characters.")
    return value


def _step_reference(value: Any, where: str, positions: dict[str, int], current: int) -> str:
    if not isinstance(value, str) or value not in positions:
        raise WorkflowValidationError(f"{where} references an unknown step.")
    if positions[value] >= current:
        raise WorkflowValidationError(f"{where} must reference an earlier step.")
    return value


def _condition_scalar(value: Any) -> bool:
    if isinstance(value, str):
        return len(value) <= 4096
    if value is None or isinstance(value, bool):
        return True
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(float(value))
    except (OverflowError, ValueError):
        return False


def _params(action: str, params: Any, positions: dict[str, int], current: int) -> list[str]:
    """Validate parameters and return data-step dependencies."""
    params = _object(params, f"{action} params")
    required, optional = ACTION_PARAMS[action]
    missing = required - params.keys()
    extra = params.keys() - required - optional
    if missing:
        raise WorkflowValidationError(f"{action} is missing params: {', '.join(sorted(missing))}.")
    if extra:
        raise WorkflowValidationError(f"{action} has unsupported params: {', '.join(sorted(extra))}.")

    if action == "load_csv":
        filename = _text(params["filename"], "filename", 128)
        if filename != filename.rsplit("/", 1)[-1] or "\\" in filename or not filename.endswith(".csv"):
            raise WorkflowValidationError("filename must name a bundled .csv file, without a path.")
        return []
    if action == "generate_report":
        has_single = "source_step" in params
        has_multiple = "source_steps" in params
        if has_single == has_multiple:
            raise WorkflowValidationError("generate_report requires exactly one of source_step or source_steps.")
        if has_single:
            sources = [_step_reference(params["source_step"], "source_step", positions, current)]
        else:
            raw_sources = params["source_steps"]
            if (not isinstance(raw_sources, list) or not 1 <= len(raw_sources) <= 20
                    or any(not isinstance(source, str) for source in raw_sources)):
                raise WorkflowValidationError("source_steps must contain between 1 and 20 step IDs.")
            if len(set(raw_sources)) != len(raw_sources):
                raise WorkflowValidationError("source_steps cannot contain duplicate step IDs.")
            sources = [_step_reference(source, "source_steps", positions, current) for source in raw_sources]
        if "title" in params:
            _text(params["title"], "title", 120)
        return sources
    if action in {"filter_rows", "calculate_stats", "sort_rows"}:
        source = _step_reference(params["source_step"], "source_step", positions, current)
        _text(params["column"], "column")
        if action == "filter_rows":
            if not isinstance(params["operator"], str) or params["operator"] not in FILTER_OPERATORS:
                raise WorkflowValidationError("Filter operator is not allowed.")
            value = params["value"]
            if (not isinstance(value, (int, float)) or isinstance(value, bool)
                    or not _condition_scalar(value)):
                raise WorkflowValidationError("Filter value must be a finite number.")
        if action == "sort_rows" and (
            not isinstance(params["direction"], str) or params["direction"] not in {"asc", "desc"}
        ):
            raise WorkflowValidationError("Sort direction must be asc or desc.")
        return [source]

    condition = _object(params["condition"], "if_else condition")
    expected = {"source_step", "field", "operator", "value"}
    if condition.keys() != expected:
        raise WorkflowValidationError("if_else condition requires source_step, field, operator, and value only.")
    source = _step_reference(condition["source_step"], "condition source_step", positions, current)
    _text(condition["field"], "condition field")
    if not isinstance(condition["operator"], str) or condition["operator"] not in CONDITION_OPERATORS:
        raise WorkflowValidationError("Condition operator is not allowed.")
    if not _condition_scalar(condition["value"]):
        raise WorkflowValidationError("Condition value must be a finite scalar.")
    for branch in ("true_branch", "false_branch"):
        targets = params[branch]
        if (not isinstance(targets, list) or len(targets) > 20
                or any(not isinstance(target, str) for target in targets)):
            raise WorkflowValidationError(f"{branch} must contain at most 20 step IDs.")
        if len(set(targets)) != len(targets):
            raise WorkflowValidationError(f"{branch} contains duplicate step IDs.")
        if any(target not in positions for target in targets):
            raise WorkflowValidationError(f"{branch} references an unknown step.")
        if any(positions[target] <= current for target in targets):
            raise WorkflowValidationError(f"{branch} targets must be later than the if_else step.")
    if set(params["true_branch"]) & set(params["false_branch"]):
        raise WorkflowValidationError("A step cannot belong to both if_else branches.")
    return [source]


def validate_workflow(workflow: Any, require_approval: bool = True) -> dict[str, Any]:
    """Validate IDs, registered actions, parameter schemas, dependencies, and branches."""
    workflow = _object(workflow, "workflow")
    try:
        # Lone surrogates parse as JSON strings but cannot be stored or returned.
        json.dumps(workflow, ensure_ascii=False).encode("utf-8")
    except (TypeError, ValueError, RecursionError):
        raise WorkflowValidationError("Workflow must contain only JSON values with valid Unicode text.") from None
    if workflow.keys() - {"approved", "steps"}:
        raise WorkflowValidationError("Workflow contains unsupported fields.")
    if "approved" in workflow and not isinstance(workflow["approved"], bool):
        raise WorkflowValidationError("approved must be a boolean.")
    if require_approval and workflow.get("approved") is not True:
        raise WorkflowValidationError("User approval is required before execution.")
    steps = workflow.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= 20:
        raise WorkflowValidationError("Workflow must contain between 1 and 20 steps.")

    positions: dict[str, int] = {}
    for i, raw_step in enumerate(steps):
        step = _object(raw_step, f"step {i + 1}")
        if step.keys() - {"id", "action", "params"} or not {"id", "action"} <= step.keys():
            raise WorkflowValidationError(f"step {i + 1} must contain id, action, and optional params only.")
        step_id = step["id"]
        if step_id != f"step-{i + 1}" or step_id in positions:
            raise WorkflowValidationError("Step IDs must be unique and ordered as step-1, step-2, and so on.")
        positions[step_id] = i

    dependencies: dict[str, list[str]] = {}
    memberships: dict[str, tuple[str, str]] = {}
    for i, step in enumerate(steps):
        action = step["action"]
        if not isinstance(action, str) or action not in ACTION_PARAMS:
            raise WorkflowValidationError(f"Unsupported action: {action}")
        dependencies[step["id"]] = _params(action, step.get("params", {}), positions, i)
        if action == "if_else":
            params = step["params"]
            for branch in ("true_branch", "false_branch"):
                for target in params[branch]:
                    if steps[positions[target]]["action"] == "if_else":
                        raise WorkflowValidationError("Nested if_else branches are not supported.")
                    if target in memberships:
                        raise WorkflowValidationError("A step can belong to only one conditional branch.")
                    memberships[target] = (step["id"], branch)

    actions_by_id = {step["id"]: step["action"] for step in steps}
    for step in steps:
        if step["action"] in {"filter_rows", "sort_rows", "calculate_stats"}:
            source = step["params"]["source_step"]
            if actions_by_id[source] not in ROW_PRODUCING_ACTIONS:
                raise WorkflowValidationError(f"{step['id']} requires a source step that produces rows.")
        elif step["action"] == "if_else":
            condition = step["params"]["condition"]
            fields = OUTPUT_FIELDS.get(actions_by_id[condition["source_step"]], {})
            kind = fields.get(condition["field"])
            if kind is None:
                raise WorkflowValidationError("Condition must reference a declared field of a dictionary-producing step.")
            value, operator = condition["value"], condition["operator"]
            matching = ((kind == "number" and isinstance(value, (int, float)) and not isinstance(value, bool))
                        or (kind == "string" and isinstance(value, str))
                        or (kind == "boolean" and isinstance(value, bool)))
            if not matching:
                raise WorkflowValidationError("Condition value type must match its source field.")
            if operator in {"lt", "lte", "gt", "gte"} and kind != "number":
                raise WorkflowValidationError("Ordered conditions require numeric fields.")
            if operator == "contains" and kind != "string":
                raise WorkflowValidationError("contains requires a string field.")

    # A branch cannot consume output that may be skipped on the other branch,
    # and unbranched steps cannot depend on conditional-only output.
    for step in steps:
        step_id = step["id"]
        own_branch = memberships.get(step_id)
        for source in dependencies[step_id]:
            source_branch = memberships.get(source)
            if source_branch is not None and source_branch != own_branch:
                raise WorkflowValidationError(f"{step_id} depends on a step that may be skipped: {source}.")

    # Both data and control edges point from their producer to their consumer.
    # Reversing only data edges would falsely report a cycle when a branch
    # consumes its condition step's output.
    graph: dict[str, set[str]] = {step["id"]: set() for step in steps}
    for target, sources in dependencies.items():
        for source in sources:
            graph[source].add(target)
    for step in steps:
        if step["action"] == "if_else":
            params = step["params"]
            graph[step["id"]].update(params["true_branch"])
            graph[step["id"]].update(params["false_branch"])
    visiting: set[str] = set()
    visited: set[str] = set()

    def visit(node: str) -> None:
        if node in visiting:
            raise WorkflowValidationError("Workflow dependencies contain a cycle.")
        if node in visited:
            return
        visiting.add(node)
        for child in graph[node]:
            visit(child)
        visiting.remove(node)
        visited.add(node)

    for node in graph:
        visit(node)
    return workflow
