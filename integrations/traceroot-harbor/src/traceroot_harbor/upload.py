"""Ordered, idempotent delivery: dataset -> run -> results -> traces -> readback -> complete."""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .client import ApiError, Client, trace_summary
from .jobdir import Job
from .plan import JobPlan, PartitionPlan
from .spans import BuiltTrace, build_trace
from .state import State

STAGES = ("dataset", "run", "results", "traces")


@dataclass
class PartitionReport:
    key: str
    run_id: str | None = None
    dataset_version_id: str | None = None
    stage_reached: str = "none"
    missing_traces: list[str] = field(default_factory=list)
    completed: bool = False
    evaluation_status: str | None = None
    cost_cases: dict[str, int] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)


@dataclass
class ImportReport:
    partitions: list[PartitionReport]
    stopped_after: str | None = None

    @property
    def sync_ok(self) -> bool:
        return self.stopped_after is None and all(
            p.completed and not p.missing_traces for p in self.partitions
        )


MAX_VERSION_CHANGES = 1000  # the public dataset-version endpoint rejects longer change lists


class ImportLimitError(Exception):
    """The job cannot be imported as one dataset version."""


def _ensure_version(client: Client, part: PartitionPlan) -> str:
    client.upsert_dataset(
        part.dataset_id, part.dataset_name, f"Harbor dataset {part.dataset_name}", part.dataset_name
    )
    desired = [
        {"op": "upsert", "test_case_id": cid, "input": c["input"], "metadata": c["metadata"]}
        for cid, c in sorted(part.cases.items())
    ]
    for _ in range(4):
        dataset = client.get_dataset(part.dataset_id)
        current = dataset.get("current_dataset_version_id")
        stale: list[str] = []
        if current:
            stale = [
                i["test_case_id"]
                for i in client.get_version_cases(current)
                if i["test_case_id"] not in part.cases
            ]
        changes = desired + [{"op": "delete", "test_case_id": s} for s in sorted(stale)]
        if len(changes) > MAX_VERSION_CHANGES:
            raise ImportLimitError(
                f"{len(changes)} dataset changes exceed the public limit of {MAX_VERSION_CHANGES}; "
                "import a smaller job"
            )
        try:
            res = client.publish_version(
                part.dataset_id,
                base_version_id=current,
                label=part.dataset_version_label,
                changes=changes,
                idempotency_key=part.version_idempotency_key,
            )
            return str(res["dataset_version_id"])
        except ApiError as exc:
            if exc.status != 409:
                raise
    raise ApiError(409, "dataset version kept changing while publishing")


def _register(client: Client, part: PartitionPlan, version_id: str) -> str:
    body = {
        "evaluation_name": part.evaluation_name,
        "evaluation_key": part.evaluation_key,
        "dataset_id": part.dataset_id,
        "dataset_version_id": version_id,
        "candidate_version": part.candidate_version,
        "environment": "harbor",
        "scorers": [
            {
                "name": n,
                "version": "1",
                "key": n,
                "value_type": "numeric",
                "direction": "higher_is_better",
            }
            for n in part.scorer_names
        ],
        "client_run_id": part.client_run_id,
        "case_count": len(part.trials),
        "metadata": part.metadata,
    }
    return str(client.register_run(body)["evaluation_run_id"])


def _result_body(part: PartitionPlan, tp: Any, with_trace: bool) -> dict[str, Any]:
    t = tp.trial
    candidate = {
        "trial_uuid": t.uuid,
        "trial_name": t.name,
        "rep_ordinal": tp.rep_ordinal,
        "reward_state": tp.state,
        "rewards": t.rewards,
        "exceptions": t.exception_types,
        "attempt_history": part.metadata["attempt_history"],
        "warnings": tp.warnings,
        "tokens": {
            "input": t.n_input_tokens,
            "cache": t.n_cache_tokens,
            "output": t.n_output_tokens,
        },
    }
    body: dict[str, Any] = {
        "test_case_id": tp.result_key,
        "input": part.cases[tp.case_id]["input"],
        "candidate_output": json.dumps(candidate, sort_keys=True),
        "status": tp.status,
        "scores": tp.scores,
    }
    if with_trace:
        body["trace_id"] = tp.trace_id
    if tp.task_error:
        body["task_error"] = tp.task_error[:9000]
    if t.duration_ms is not None:
        body["duration_ms"] = t.duration_ms
    if t.cost_usd is not None:
        body["cost"] = t.cost_usd
    return body


def wait_for_traces(
    client: Client,
    built: dict[str, BuiltTrace],
    timeout: float,
    sleep: Callable[[float], None] = time.sleep,
) -> list[str]:
    """Poll until each expected trace is readable with its span count. Returns the missing ids."""
    deadline = time.monotonic() + timeout
    pending = dict(built)
    while pending:
        for tid, b in list(pending.items()):
            trace = client.get_trace(tid)
            if trace is not None and trace_summary(trace)["span_count"] >= b.span_count:
                del pending[tid]
        if not pending or time.monotonic() >= deadline:
            break
        sleep(2.0)
    return sorted(pending)


def _already_visible(client: Client, built: BuiltTrace) -> bool:
    """A trace that is readable with at least the planned span count is not posted again: a
    repeat post would add duplicate rows to the raw span table until a background merge runs."""
    trace = client.get_trace(built.trace_id)
    return trace is not None and trace_summary(trace)["span_count"] >= built.span_count


def _wait_visible(
    client: Client,
    built: BuiltTrace,
    deadline: float,
    sleep: Callable[[float], None] = time.sleep,
) -> bool:
    """Poll until the trace is readable or the deadline passes."""
    while True:
        if _already_visible(client, built):
            return True
        if time.monotonic() >= deadline:
            return False
        sleep(1.0)


def import_job(
    job: Job,
    plan: JobPlan,
    client: Client,
    state: State,
    *,
    stop_after: str | None = None,
    no_traces: bool = False,
    wait_seconds: float = 120.0,
    log: Callable[[str], None] = lambda _m: None,
) -> ImportReport:
    """Import a planned job: dataset version, run, results, traces, then complete the run.

    Args:
        job: the parsed job.
        plan: the plan built from the job.
        client: API client.
        state: resume hint file.
        stop_after: stop after this stage (dataset, run, results, traces).
        no_traces: skip trace upload.
        wait_seconds: how long to wait for traces to become readable.
        log: progress callback.

    Returns:
        A report; the run is completed only when every expected trace is readable.
    """
    for part in plan.partitions:
        if len(part.cases) > MAX_VERSION_CHANGES:
            raise ImportLimitError(
                f"Partition {part.key} has {len(part.cases)} cases, exceeding the public "
                f"limit of {MAX_VERSION_CHANGES} changes per dataset version; import a smaller job"
            )

    report = ImportReport([])
    for part in plan.partitions:
        pr = PartitionReport(part.key)
        report.partitions.append(pr)
        st = state.partition(part.key)
        pr.dataset_version_id = st["dataset_version_id"] = _ensure_version(client, part)
        state.save()
        pr.stage_reached = "dataset"
        log(f"dataset {part.dataset_id} version {pr.dataset_version_id}")
        if stop_after == "dataset":
            report.stopped_after = "dataset"
            continue
        pr.run_id = st["run_id"] = _register(client, part, pr.dataset_version_id)
        state.save()
        pr.stage_reached = "run"
        log(f"run {pr.run_id}")
        if stop_after == "run":
            report.stopped_after = "run"
            continue
        for (
            tp
        ) in part.trials:  # results first, carrying the trace id (cost settles at trace ingest)
            res = client.upsert_result(pr.run_id, _result_body(part, tp, not no_traces))
            st["trials"].setdefault(tp.trial.uuid, {})["result_id"] = res["evaluation_result_id"]
        state.save()
        pr.stage_reached = "results"
        if stop_after == "results":
            report.stopped_after = "results"
            continue
        built: dict[str, BuiltTrace] = {}
        if not no_traces:
            deadline = time.monotonic() + wait_seconds
            for tp in part.trials:
                b = build_trace(tp.trial)
                pr.warnings += [f"{tp.trial.name}: {w}" for w in b.warnings]
                pr.cost_cases[b.cost_case] = pr.cost_cases.get(b.cost_case, 0) + 1
                trial_state = st["trials"][tp.trial.uuid]
                # Readback decides, never the state file. A trace accepted earlier but not yet
                # readable is given time to appear before it is sent again.
                seen = _already_visible(client, b) or (
                    bool(trial_state.get("trace_posted")) and _wait_visible(client, b, deadline)
                )
                if not seen:
                    # Marked before sending: if the reply is lost the server may still have
                    # accepted it, and the next run must wait for it instead of sending again.
                    trial_state["trace_posted"] = True
                    state.save()
                    try:
                        client.post_traces(b.request.SerializeToString())
                    except ApiError as exc:
                        if 400 <= exc.status < 500:  # refused outright: nothing was accepted
                            trial_state.pop("trace_posted", None)
                            state.save()
                        raise
                built[b.trace_id] = b
            state.save()
        pr.stage_reached = "traces"
        if stop_after == "traces":
            report.stopped_after = "traces"
            continue
        pr.missing_traces = wait_for_traces(client, built, wait_seconds) if built else []
        if pr.missing_traces:
            log(f"{len(pr.missing_traces)} trace(s) not visible yet; run left running")
            continue
        valid = sum(1 for t in part.trials if t.state == "valid")
        errored = sum(1 for t in part.trials if t.status == "errored")
        invalid = sum(1 for t in part.trials if t.state == "invalid")
        body = {
            "status": "completed_with_errors" if errored else "completed",
            "case_count": len(part.trials),
            "scored_count": valid,
            "task_error_count": errored - invalid,
            "scorer_error_count": invalid,
        }
        pr.evaluation_status = str(client.complete_run(pr.run_id, body)["status"])
        pr.completed = True
        st["completed"] = True
        state.save()
    return report
