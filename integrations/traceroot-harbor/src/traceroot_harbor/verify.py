"""Read-only reconciliation of Harbor's own numbers against TraceRoot readback."""

from __future__ import annotations

import math
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .client import Client, trace_summary
from .jobdir import Job
from .plan import JobPlan, PartitionPlan
from .spans import BuiltTrace, build_trace
from .state import State

COST_ABS_TOLERANCE = 1e-9
SYNC = "sync"  # something is missing or late: resume safe
DATA = "data"  # numbers disagree with Harbor


@dataclass
class Check:
    name: str
    ok: bool
    kind: str = DATA
    detail: str = ""


@dataclass
class VerifyReport:
    checks: list[Check] = field(default_factory=list)
    evaluation: dict[str, Any] = field(default_factory=dict)

    def add(self, name: str, ok: bool, kind: str = DATA, detail: str = "") -> None:
        self.checks.append(Check(name, ok, kind, detail))

    @property
    def exit_code(self) -> int:
        failed = [c for c in self.checks if not c.ok]
        if any(c.kind == DATA for c in failed):
            return 2
        return 1 if failed else 0


def _close(a: float, b: float, rel: float = 1e-6, abs_: float = 1e-9) -> bool:
    return math.isclose(a, b, rel_tol=rel, abs_tol=abs_)


def _scores(run: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {s["name"]: s for s in run.get("scores", [])}


def _metrics(run: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {m["name"]: m for m in run.get("metrics", [])}


FINAL_STATUS = ("completed", "completed_with_errors")


def verify_partition(
    client: Client,
    part: PartitionPlan,
    run_id: str,
    rep: VerifyReport,
    built: dict[str, BuiltTrace],
    wait_seconds: float,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    """Compare one run with its plan, polling until the readback converges or time runs out.

    Args:
        client: API client.
        part: the partition's plan.
        run_id: the run to read.
        rep: report that receives the checks.
        built: expected traces by trace id (empty to skip trace checks).
        wait_seconds: how long to wait for eventual consistency.
        sleep: injectable for tests.
    """
    tag = part.client_run_id[-8:]
    exp = part.expected
    want_status = "completed_with_errors" if exp["errored"] else "completed"
    deadline = time.monotonic() + wait_seconds
    summaries: dict[str, dict[str, Any]] = {}
    while True:  # cost, counts and traces settle after ingest; poll until they match
        run = client.read_run(run_id)
        cost_ok = _cost_matches(run, exp)
        for tid, planned in built.items():
            if tid not in summaries or summaries[tid]["span_count"] < planned.span_count:
                trace = client.get_trace(tid)
                if trace is not None:
                    summaries[tid] = trace_summary(trace)
        settled = (
            run["result_count"] == exp["result_count"]
            and cost_ok
            and run["status"] in FINAL_STATUS
            and all(
                tid in summaries and summaries[tid]["span_count"] >= b.span_count
                for tid, b in built.items()
            )
        )
        if settled or time.monotonic() >= deadline:
            break
        sleep(2.0)
    rep.evaluation[part.client_run_id] = {
        "run_id": run_id,
        "status": run["status"],
        "result_count": run["result_count"],
        "scored_count": run.get("scored_count"),
        "errored_count": run["errored_count"],
    }
    counted = run["result_count"] == exp["result_count"]
    # Numbers computed from results are only comparable once every result is readable.
    extra = run["result_count"] > exp["result_count"]  # more than planned is wrong data
    dep = DATA if counted or extra else SYNC
    rep.add(
        f"{tag} result_count",
        counted,
        DATA if extra else SYNC,
        f"expected {exp['result_count']}, got {run['result_count']}",
    )
    if run["status"] not in FINAL_STATUS:
        rep.add(f"{tag} run completed", False, SYNC, f"status is {run['status']}")
    else:
        rep.add(
            f"{tag} run status",
            run["status"] == want_status,
            dep,
            f"expected {want_status}, got {run['status']}",
        )
    rep.add(
        f"{tag} errored_count",
        run["errored_count"] == exp["errored"],
        dep,
        f"expected {exp['errored']}, got {run['errored_count']}",
    )
    scores = _scores(run)
    for name in part.scorer_names:
        want_n, want_mean = exp["reward_valid_count"][name], exp["reward_valid_mean"][name]
        got = scores.get(name)
        if want_n == 0 or want_mean is None:
            rep.add(
                f"{tag} score {name}",
                got is None or got["observed_count"] == 0,
                dep,
                "no valid reward exists, so none should be observed",
            )
            continue
        ok = bool(
            got
            and got["observed_count"] == want_n
            and got["value"] is not None
            and _close(got["value"], want_mean)
        )
        rep.add(
            f"{tag} score {name} (valid-only denominator)",
            ok,
            dep,
            f"expected mean {want_mean} over {want_n}; got "
            f"{None if not got else (got['value'], got['observed_count'])}",
        )
    if exp["cost_total"] is not None:
        m = _metrics(run).get("cost")
        got_total = None if not m or m.get("value") is None else m["value"] * m["observed_count"]
        rep.add(
            f"{tag} cost total",
            cost_ok,
            dep,
            f"expected {exp['cost_total']} over {exp['cost_observed']}; got {got_total}",
        )
    for b in built.values():
        if b.cost_case == "B-conflict":
            rep.add(f"{tag} cost_conflict {b.trace_id[:8]}", False, DATA, "; ".join(b.warnings))
    for tp in part.trials:
        bt = built.get(tp.trace_id)
        if bt is None:
            continue
        got_trace = summaries.get(tp.trace_id)
        if got_trace is None:
            rep.add(f"{tag} trace {tp.trace_id[:8]} visible", False, SYNC, "not readable")
            continue
        n = got_trace["span_count"]
        rep.add(
            f"{tag} trace {tp.trace_id[:8]} span count",
            n == bt.span_count,
            SYNC if n < bt.span_count else DATA,  # fewer: still arriving; more: extra data
            f"expected {bt.span_count}, got {n}",
        )
        if bt.cost_total is not None:
            rep.add(
                f"{tag} trace {tp.trace_id[:8]} cost",
                got_trace["cost"] is not None and _close(got_trace["cost"], bt.cost_total),
                DATA if n >= bt.span_count else SYNC,
                f"expected {bt.cost_total}, got {got_trace['cost']}",
            )


def _cost_matches(run: dict[str, Any], exp: dict[str, Any]) -> bool:
    if exp["cost_total"] is None:
        return True
    m = _metrics(run).get("cost")
    return bool(
        m
        and m.get("value") is not None
        and m["observed_count"] == exp["cost_observed"]
        and _close(m["value"] * m["observed_count"], exp["cost_total"])
    )


def verify_job(
    job: Job,
    plan: JobPlan,
    client: Client,
    state: State,
    *,
    wait_seconds: float = 30.0,
    check_traces: bool = True,
) -> VerifyReport:
    """Reconcile a job against what TraceRoot returns (read-only).

    Args:
        job: the parsed job.
        plan: its plan.
        client: API client.
        state: resume hint file.
        wait_seconds: how long to wait for eventual consistency.
        check_traces: also read every trace back.

    Returns:
        A report with sync and data-mismatch checks and the exit code.
    """
    rep = VerifyReport()
    trial_costs = [t.cost_usd for t in job.trials if t.cost_usd is not None]
    if job.cost_usd is not None and trial_costs:
        rep.add(
            "job cost covers every trial cost",
            job.cost_usd - sum(trial_costs) >= -COST_ABS_TOLERANCE,
            DATA,
            f"Harbor job cost {job.cost_usd} is below the trials' {sum(trial_costs)}",
        )
    for part in plan.partitions:
        run_id = state.partition(part.key).get("run_id")
        if not run_id:
            rep.add(
                f"{part.client_run_id[-8:]} run known",
                False,
                SYNC,
                "no run recorded; run import first",
            )
            continue
        built = {tp.trace_id: build_trace(tp.trial) for tp in part.trials} if check_traces else {}
        verify_partition(client, part, run_id, rep, built, wait_seconds)
    return rep
