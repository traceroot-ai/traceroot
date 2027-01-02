"""Independent decision grading. This module never calls the detector or a model."""

from typing import Any

GRADER_VERSION = "1"


def reviewed_cases(dataset: dict[str, Any]) -> dict[str, dict[str, Any]]:
    cases = dataset.get("cases")
    if not isinstance(cases, list) or not cases:
        raise ValueError("Reviewed dataset must contain cases")
    result = {}
    for case in cases:
        if not isinstance(case, dict) or not isinstance(case.get("id"), str):
            raise ValueError("Reviewed case needs a stable string id")
        if not case["id"] or case["id"] in result:
            raise ValueError("Reviewed case ids must be nonempty and unique")
        if case.get("expected") is not None and type(case["expected"]) is not bool:
            raise ValueError("Reviewed expected labels must be boolean or null")
        result[case["id"]] = case
    return result


def replay_cases(replay: dict[str, Any]) -> dict[str, dict[str, Any]]:
    if not isinstance(replay.get("cases"), list):
        raise ValueError("Replay needs a cases array")
    result = {}
    for case in replay["cases"]:
        if not isinstance(case, dict) or not isinstance(case.get("test_case_id"), str):
            raise ValueError("Replay case needs a stable test_case_id")
        key = case["test_case_id"]
        if not key or key in result:
            raise ValueError("Duplicate or empty replay test_case_id")
        result[key] = case
    return result


def require_decision(case: dict[str, Any]) -> dict[str, Any]:
    if case.get("status") != "completed" or case.get("error") is not None:
        raise ValueError("Replay case is unavailable or errored; no decision can be graded")
    decision = case.get("decision")
    if not isinstance(decision, dict) or type(decision.get("identified")) is not bool:
        raise ValueError("Replay decision must contain a boolean identified value")
    return decision


def classify(case: dict[str, Any], expected: Any) -> str:
    decision = require_decision(case)
    if type(expected) is not bool:
        raise ValueError("An independent reviewed boolean label is required")
    predicted = decision["identified"]
    if expected:
        return "tp" if predicted else "fn"
    return "fp" if predicted else "tn"


def summarize(dataset: dict[str, Any], replay: dict[str, Any]) -> dict[str, Any]:
    labels = reviewed_cases(dataset)
    decisions = replay_cases(replay)
    if set(labels) != set(decisions):
        raise ValueError("Replay and reviewed dataset must contain exactly the same case ids")
    counts = dict.fromkeys(
        (
            "total_cases",
            "labeled_cases",
            "judged_labeled_cases",
            "unlabeled_cases",
            "unavailable_cases",
            "errored_cases",
            "invalid_cases",
            "tp",
            "fp",
            "fn",
            "tn",
        ),
        0,
    )
    counts["total_cases"] = len(labels)
    for key, label in labels.items():
        case = decisions[key]
        if type(label.get("expected")) is bool:
            counts["labeled_cases"] += 1
        else:
            counts["unlabeled_cases"] += 1
        status = case.get("status")
        if status == "unavailable":
            counts["unavailable_cases"] += 1
            continue
        if status == "errored":
            counts["errored_cases"] += 1
            continue
        try:
            require_decision(case)
        except ValueError:
            counts["invalid_cases"] += 1
            continue
        if type(label.get("expected")) is not bool:
            continue
        outcome = classify(case, label["expected"])
        counts[outcome] += 1
        counts["judged_labeled_cases"] += 1

    def ratio(numerator: int, denominator: int) -> float | None:
        return numerator / denominator if denominator else None

    return {
        **counts,
        "precision": ratio(counts["tp"], counts["tp"] + counts["fp"]),
        "recall": ratio(counts["tp"], counts["tp"] + counts["fn"]),
        "agreement": ratio(counts["tp"] + counts["tn"], counts["judged_labeled_cases"]),
        "coverage": ratio(counts["judged_labeled_cases"], counts["labeled_cases"]),
    }
