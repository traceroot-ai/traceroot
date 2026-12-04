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


def verify_partition(
    client: Client,
    part: PartitionPlan,
    run_id: str,
    rep: VerifyReport,
    built: dict[str, BuiltTrace],
    wait_seconds: float,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    tag = part.client_run_id[-8:]
    exp = part.expected
    deadline = time.monotonic() + wait_seconds
    while True:  # cost settles at ingest; poll until the readback matches or time runs out
        run = client.read_run(run_id)
        cost_ok = True
        if exp["cost_total"] is not None:
            m = _metrics(run).get("cost")
            cost_ok = bool(
                m
                and m.get("value") is not None
                and m["observed_count"] == exp["cost_observed"]
                and _close(m["value"] * m["observed_count"], exp["cost_total"])
            )
        if (cost_ok and run["result_count"] == exp["result_count"]) or time.monotonic() >= deadline:
            break
        sleep(2.0)
    rep.evaluation[part.client_run_id] = {
        "run_id": run_id,
        "status": run["status"],
        "result_count": run["result_count"],
        "scored_count": run.get("scored_count"),
        "errored_count": run["errored_count"],
    }
    rep.add(
        f"{tag} result_count",
        run["result_count"] == exp["result_count"],
        SYNC,
        f"expected {exp['result_count']}, got {run['result_count']}",
    )
    scores = _scores(run)
    for name in part.scorer_names:
        want_n, want_mean = exp["reward_valid_count"][name], exp["reward_valid_mean"][name]
        got = scores.get(name)
        if want_n == 0:
            rep.add(
                f"{tag} score {name}",
                got is None or got["observed_count"] == 0,
                DATA,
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
            DATA,
            f"expected mean {want_mean} over {want_n}; got "
            f"{None if not got else (got['value'], got['observed_count'])}",
        )
    if exp["cost_total"] is not None:
        m = _metrics(run).get("cost")
        got_total = None if not m or m.get("value") is None else m["value"] * m["observed_count"]
        rep.add(
            f"{tag} cost total",
            cost_ok,
            DATA,
            f"expected {exp['cost_total']} over {exp['cost_observed']}; got {got_total}",
        )
    retired = part.metadata.get("retired_attempt_spend")
    if retired is not None:
        rep.add(
            f"{tag} retired-attempt spend is not negative",
            retired >= 0.0,
            DATA,
            f"job cost {part.metadata['job_cost_usd']}, trials {exp['cost_total']}",
        )
    for b in built.values():
        if b.cost_case == "B-conflict":
            rep.add(f"{tag} cost_conflict {b.trace_id[:8]}", False, DATA, "; ".join(b.warnings))
    for tp in part.trials:
        bt = built.get(tp.trace_id)
        if bt is None:
            continue
        trace = client.get_trace(tp.trace_id)
        if trace is None:
            rep.add(f"{tag} trace {tp.trace_id[:8]} visible", False, SYNC, "not readable")
            continue
        got = trace_summary(trace)
        rep.add(
            f"{tag} trace {tp.trace_id[:8]} span count",
            got["span_count"] == bt.span_count,
            SYNC,
            f"expected {bt.span_count}, got {got['span_count']}",
        )
        if bt.cost_total is not None:
            rep.add(
                f"{tag} trace {tp.trace_id[:8]} cost",
                got["cost"] is not None and _close(got["cost"], bt.cost_total),
                DATA,
                f"expected {bt.cost_total}, got {got['cost']}",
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
