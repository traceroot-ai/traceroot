"""Check the two retained SDK artifacts against independent synthetic expectations."""

import json
import sys
from pathlib import Path


def check(python_dir: Path, typescript_dir: Path) -> None:
    root = Path(__file__).resolve().parents[1]
    expected = json.loads(
        (root / "examples/detector-eval-fixtures/expected-summary.json").read_text()
    )
    expected_cells = {"tp": True, "fp": False, "fn": False, "tn": True}
    projections = []
    for directory in (python_dir, typescript_dir):
        benchmark = json.loads((directory / "benchmark.json").read_text())
        assert benchmark["summary"] == expected, (
            "Benchmark arithmetic differs from reviewed expectations"
        )
        run = json.loads((directory / "eval-run.json").read_text())
        assert run["candidate_version"] == "fixture_configuration_v1"
        for key in (
            "replay_id",
            "configuration_hash",
            "source_dataset_version_id",
            "grader_version",
        ):
            assert run["metadata"][key] == benchmark[key], f"Lost provenance: {key}"
        assert run["emitted_metrics"] == {
            "detector_agreement": ["detector_agreement"],
            "detector_outcome": ["detector_outcome"],
        }, "Scorer definition-to-metric ownership changed"
        specs = {spec["name"]: spec for spec in run["scorer_specs"]}
        assert set(specs) == {"detector_agreement", "detector_outcome"}
        for spec in specs.values():
            assert spec["version"] == "1" and spec["scorer_type"] == "code"
            assert spec["required_inputs"] == ["output", "expected"]
        assert specs["detector_agreement"]["value_type"] == "boolean"
        assert specs["detector_outcome"]["value_type"] == "categorical"
        projected = {}
        for case in run["item_results"]:
            key = case["case_id"]
            assert key not in projected, "Duplicate SDK case identity"
            assert case["input"] == {"test_case_id": key}, (
                "Grading task received extra evidence/labels"
            )
            scores = {score["name"]: (score["value"], score["version"]) for score in case["scores"]}
            projected[key] = {
                "scores": scores,
                "task_error": case["error"] is not None,
                "scorer_errors": sorted(case["scorer_errors"]),
            }
        assert len(projected) == 7
        for cell, agreement in expected_cells.items():
            assert projected["reviewed_" + cell] == {
                "scores": {"detector_agreement": (agreement, "1"), "detector_outcome": (cell, "1")},
                "task_error": False,
                "scorer_errors": [],
            }
        for state in ("unavailable", "errored"):
            assert projected["reviewed_" + state] == {
                "scores": {},
                "task_error": True,
                "scorer_errors": [],
            }
        assert projected["reviewed_unlabeled"] == {
            "scores": {},
            "task_error": False,
            "scorer_errors": ["detector_agreement", "detector_outcome"],
        }
        projections.append(projected)
    assert projections[0] == projections[1], "Cross-language score/error behavior differs"
    print(
        "Detector grading parity passed: seven cases, score ownership, provenance and reviewed metrics"
    )


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(
            "Usage: compare_detector_eval_examples.py PYTHON_ARTIFACT_DIR TYPESCRIPT_ARTIFACT_DIR"
        )
    check(Path(sys.argv[1]), Path(sys.argv[2]))
