"""Replay an existing detector, then grade its decision with ordinary SDK scorers."""

import argparse
import json
import os
from pathlib import Path
from typing import Any

from grading import (
    GRADER_VERSION,
    classify,
    replay_cases,
    require_decision,
    reviewed_cases,
    summarize,
)
from replay_client import ReplayClient, member_session, normalize_host

FIXTURES = Path(__file__).resolve().parents[2] / "detector-eval-fixtures"


def read_json(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError("Input file must contain an object")
    return value


def run_sdk(dataset: dict[str, Any], replay: dict[str, Any], report: bool, output: Path) -> None:
    from traceroot import Dataset, Scorer, evaluate

    labels = reviewed_cases(dataset)
    decisions = replay_cases(replay)
    grading = Dataset("Detector decision grading", key="detector-decision-grading-v1")
    for key, label in labels.items():
        grading.add(
            input={"test_case_id": key},
            expected=label.get("expected"),
            id=key,
            source_trace_id=decisions[key].get("source_trace_id"),
        )

    @Scorer.code(
        name="detector_agreement",
        key="detector_agreement",
        version=GRADER_VERSION,
        value_type="boolean",
        threshold=1,
        required_inputs=["output", "expected"],
    )
    def agreement(ctx):
        return classify(ctx.output, ctx.expected) in ("tp", "tn")

    @Scorer.code(
        name="detector_outcome",
        key="detector_outcome",
        version=GRADER_VERSION,
        value_type="categorical",
        required_inputs=["output", "expected"],
    )
    def outcome(ctx):
        return classify(ctx.output, ctx.expected)

    def task(value):
        case = decisions[value["test_case_id"]]
        require_decision(case)  # Errors/unavailable are task errors, never clean negatives.
        return case

    result = evaluate(
        name="Detector decision grading",
        evaluation_key="detector-decision-grading-v1",
        dataset=grading,
        task=task,
        scorers=[agreement, outcome],
        candidate_version=replay["configuration_hash"],
        local=not report,
        progress=False,
        metadata={
            "replay_id": replay["replay_id"],
            "detector_id": replay["detector_id"],
            "source_dataset_version_id": replay["dataset_version_id"],
            "configuration_hash": replay["configuration_hash"],
            "grader_version": GRADER_VERSION,
            "usage_note": "Remote replay usage is on the replay record, not local task spans.",
        },
    )
    result.save(str(output / "eval-run.json"))


def publish_source(dataset: dict[str, Any]) -> None:
    from traceroot import Dataset

    source = Dataset(dataset["name"], key=dataset["key"])
    for key, case in reviewed_cases(dataset).items():
        source.add(
            input=case["input"],
            expected=case.get("expected"),
            id=key,
            source_trace_id=case["input"].get("trace_id"),
        )
    published = source.push()
    version = getattr(published, "dataset_version_id", None)
    print(json.dumps({"dataset_version_id": version or source.dataset_version_id}))


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, default=FIXTURES / "reviewed-dataset.json")
    parser.add_argument("--replay-file", type=Path, default=FIXTURES / "retained-replay.json")
    parser.add_argument("--out-dir", type=Path, default=Path(".artifacts"))
    parser.add_argument("--publish-dataset", action="store_true")
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--report", action="store_true")
    parser.add_argument("--use-cli-session", action="store_true")
    parser.add_argument(
        "--host", default=os.environ.get("TRACEROOT_HOST_URL", "https://app.traceroot.ai")
    )
    parser.add_argument("--auth-host", default=os.environ.get("TRACEROOT_AUTH_URL"))
    parser.add_argument("--project")
    parser.add_argument("--detector")
    parser.add_argument("--dataset-version")
    parser.add_argument("--idempotency-key")
    parser.add_argument("--replay-id")
    parser.add_argument("--timeout", type=float, default=120)
    args = parser.parse_args(argv)
    # The explicit replay host also owns source publication and SDK reporting.
    os.environ["TRACEROOT_HOST_URL"] = normalize_host(args.host)
    dataset = read_json(args.dataset)
    reviewed_cases(dataset)
    if args.publish_dataset:
        if args.live or args.report:
            parser.error("Publish the source dataset separately from replay/report")
        publish_source(dataset)
        return
    if args.report and not os.environ.get("TRACEROOT_API_KEY", "").strip():
        parser.error("--report requires a separate project TRACEROOT_API_KEY")
    if args.live:
        if not args.project or not args.dataset_version:
            parser.error("--live requires --project and --dataset-version")
        if not args.replay_id and not (args.detector and args.idempotency_key):
            parser.error("New live replay requires --detector and --idempotency-key")
        session, auth_host = member_session(args.host, args.auth_host, args.use_cli_session)
        client = ReplayClient(args.host, auth_host, session)
        replay_id = args.replay_id or client.submit(
            args.project,
            args.detector,
            args.dataset_version,
            args.idempotency_key,
        )
        # Retain the id before polling so a login/timeout recovery never needs a new execution.
        args.out_dir.mkdir(parents=True, exist_ok=True)
        (args.out_dir / "replay-id.json").write_text(json.dumps({"replay_id": replay_id}) + "\n")
        replay = client.poll(replay_id, args.project, args.timeout)
        if replay.get("dataset_version_id") != args.dataset_version:
            raise ValueError("Replay uses a different source dataset version")
        if args.detector and replay.get("detector_id") != args.detector:
            raise ValueError("Replay uses a different detector")
    else:
        replay = read_json(args.replay_file)
    summary = summarize(dataset, replay)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    (args.out_dir / "retained-replay.json").write_text(json.dumps(replay, indent=2) + "\n")
    run_sdk(dataset, replay, args.report, args.out_dir)
    evidence = {
        "replay_id": replay["replay_id"],
        "configuration_hash": replay["configuration_hash"],
        "source_dataset_version_id": replay["dataset_version_id"],
        "grader_version": GRADER_VERSION,
        "summary": summary,
    }
    (args.out_dir / "benchmark.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print(json.dumps(evidence, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as exc:
        raise SystemExit(str(exc)) from None
