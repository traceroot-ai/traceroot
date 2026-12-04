"""Pure planner: Harbor facts -> every TraceRoot id and expected count. No network."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from . import __version__
from .ids import canonical, digest, short, trace_id_hex
from .jobdir import Job, Trial
from .rewards import classify, map_trial

COST_TOLERANCE = 1e-7
_SECRET = ("key", "token", "secret", "password", "credential", "authorization", "cookie")
_COUNTERS = ("max", "min", "limit", "budget", "count", "num", "total", "size", "window", "usage")


def redact(value: Any) -> Any:
    """Drop credential-looking values from agent config before it feeds an id or metadata."""
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            low = str(k).lower()
            if (
                isinstance(v, str)
                and any(s in low for s in _SECRET)
                and not any(c in low for c in _COUNTERS)
            ):
                out[k] = "[redacted]"
            else:
                out[k] = redact(v)
        return out
    if isinstance(value, list):
        return [redact(v) for v in value]
    return value


@dataclass
class TrialPlan:
    trial: Trial
    task_key: str
    case_id: str
    result_key: str
    rep_ordinal: int
    trace_id: str
    state: str
    status: str
    task_error: str | None
    scores: list[dict[str, Any]]
    warnings: list[str] = field(default_factory=list)


@dataclass
class PartitionPlan:
    key: str
    dataset_id: str
    dataset_name: str
    dataset_version_label: str
    evaluation_key: str
    evaluation_name: str
    candidate_version: str
    client_run_id: str
    scorer_names: list[str]
    version_idempotency_key: str
    cases: dict[str, dict[str, Any]]  # case_id -> case content
    trials: list[TrialPlan]
    n_samples: int
    metadata: dict[str, Any]
    expected: dict[str, Any]


@dataclass
class JobPlan:
    job_id: str
    job_name: str
    partitions: list[PartitionPlan]
    warnings: list[str]

    def to_json(self) -> str:
        return json.dumps(describe(self), sort_keys=True, indent=2)


def _split_source(source: str | None, task_lock: dict[str, Any] | None) -> tuple[str, str]:
    name = source or "adhoc"
    version = None
    if "@" in name:
        name, version = name.split("@", 1)
    if version is None and task_lock:
        version = task_lock.get("version")
    return name or "adhoc", version or "unversioned"


def task_key(trial: Trial) -> tuple[str, str]:
    """(stable task identity, content digest). Never the trial directory name."""
    lock = trial.task_lock
    if lock:
        ident = {
            "name": lock.get("name"),
            "type": lock.get("type"),
            "git_url": lock.get("git_url"),
            "git_commit_id": lock.get("git_commit_id"),
            "source": lock.get("source"),
        }
        return digest("task", ident), str(lock.get("digest") or trial.task_checksum)
    return digest("task", {"name": trial.task_name}), trial.task_checksum


def _instruction(trial: Trial) -> str:
    lock = trial.task_lock or {}
    path = lock.get("path")
    if path:
        from pathlib import Path

        candidate = Path(str(path)) / "instruction.md"
        try:
            if candidate.is_file():
                return candidate.read_text(encoding="utf-8")[:20000]
        except OSError:
            pass
    return trial.task_name


def build_plan(job: Job) -> JobPlan:
    """Compute every deterministic id and expected number for a job, offline.

    Args:
        job: the parsed job.

    Returns:
        The plan, one partition per (dataset, agent, agent version, model).
    """
    warnings = list(job.warnings)
    groups: dict[tuple[str, str, str, str], list[Trial]] = {}
    for t in job.trials:
        ds_name, _ = _split_source(t.source, t.task_lock)
        groups.setdefault((ds_name, t.agent_name, t.agent_version or "", t.model or ""), []).append(
            t
        )
    partitions: list[PartitionPlan] = []
    for (ds_name, agent, agent_version, model), trials in sorted(groups.items()):
        _, ds_version = _split_source(trials[0].source, trials[0].task_lock)
        dataset_id = "hbr_" + digest("dataset", ds_name, ds_version)[:40]
        cfg = redact(trials[0].agent_config)
        evaluation_key = (
            "hbr_ev_" + digest("eval", dataset_id, agent, agent_version, model, cfg)[:48]
        )
        part_key = digest("partition", ds_name, agent, agent_version, model)
        client_run_id = "hbrj_" + digest("run", job.id, part_key)[:48]
        n_samples = job.n_samples or max(
            (
                sum(1 for x in trials if task_key(x)[0] == k)
                for k in {task_key(y)[0] for y in trials}
            ),
            default=1,
        )
        scorer_names = sorted({k for t in trials if t.rewards for k in t.rewards})
        cases: dict[str, dict[str, Any]] = {}
        tplans: list[TrialPlan] = []
        by_task: dict[str, list[Trial]] = {}
        for t in trials:
            by_task.setdefault(task_key(t)[0], []).append(t)
        for tk, group in by_task.items():
            case_id = "c_" + digest("case", tk)[:32]
            cases[case_id] = {
                "test_case_id": case_id,
                "input": _instruction(group[0]),
                "metadata": {
                    "harbor_task": group[0].task_name,
                    "task_digest": task_key(group[0])[1],
                    "source": ds_name,
                },
            }
            ordered = sorted(
                group, key=lambda x: (x.started_at.isoformat() if x.started_at else "", x.uuid)
            )
            for ordinal, t in enumerate(ordered, start=1):
                mapped = map_trial(t, scorer_names)
                key = case_id if n_samples == 1 else f"{case_id}~{short(t.uuid)}"
                tplans.append(
                    TrialPlan(
                        trial=t,
                        task_key=tk,
                        case_id=case_id,
                        result_key=key,
                        rep_ordinal=ordinal,
                        trace_id=trace_id_hex(t.uuid),
                        state=classify(t),
                        status=mapped.status,
                        task_error=mapped.task_error,
                        scores=mapped.scores,
                        warnings=list(t.warnings),
                    )
                )
        keys = [p.result_key for p in tplans]
        if len(set(keys)) != len(keys):
            raise ValueError("result key collision inside a partition; increase suffix length")
        tplans.sort(key=lambda p: (p.case_id, p.result_key))
        version_key = (
            "hbrv_"
            + digest(
                "version", dataset_id, sorted([k, task_key(by_task[k][0])[1]] for k in by_task)
            )[:60]
        )
        costs = [p.trial.cost_usd for p in tplans if p.trial.cost_usd is not None]
        valid = [p for p in tplans if p.state == "valid"]
        expected = {
            "result_count": len(tplans),
            "trial_count": len(tplans),
            "cost_total": sum(costs) if costs else None,
            "cost_observed": len(costs),
            "errored": sum(1 for p in tplans if p.status == "errored"),
            "valid_count": len(valid),
            "reward_valid_mean": {
                k: (
                    sum(
                        p.trial.rewards[k]
                        for p in valid
                        if p.trial.rewards and k in p.trial.rewards
                    )
                    / max(1, sum(1 for p in valid if p.trial.rewards and k in p.trial.rewards))
                )
                for k in scorer_names
            },
            "reward_valid_count": {
                k: sum(1 for p in valid if p.trial.rewards and k in p.trial.rewards)
                for k in scorer_names
            },
        }
        total_trial_cost = float(sum(costs)) if costs else None
        retired = None
        if job.cost_usd is not None and total_trial_cost is not None:
            retired = max(0.0, job.cost_usd - total_trial_cost)
        meta = {
            "harbor_job_id": job.id,
            "harbor_job_name": job.name,
            "importer": __version__,
            "n_samples": n_samples,
            "n_retries": job.n_retries,
            "retired_attempt_spend": retired,
            "job_cost_usd": job.cost_usd,
            "retry_policy": (job.lock or {}).get("retry") or job.config.get("retry"),
            "agent_config": cfg,
            "trial_count": len(tplans),
            "attempt_history": "unrecoverable" if job.n_retries else "none",
        }
        partitions.append(
            PartitionPlan(
                key=part_key,
                dataset_id=dataset_id,
                dataset_name=f"harbor/{ds_name}",
                dataset_version_label=ds_version[:64],
                evaluation_key=evaluation_key,
                evaluation_name=f"harbor {ds_name} · {agent}",
                candidate_version=f"{agent}@{agent_version or '?'}/{model or 'no-model'}"[:200],
                client_run_id=client_run_id,
                scorer_names=scorer_names,
                version_idempotency_key=version_key,
                cases=cases,
                trials=tplans,
                n_samples=n_samples,
                metadata=meta,
                expected=expected,
            )
        )
    return JobPlan(job.id, job.name, partitions, warnings)


def describe(plan: JobPlan) -> dict[str, Any]:
    """Stable, secret-free description of the plan (what `plan --out` writes)."""
    return {
        "job_id": plan.job_id,
        "job_name": plan.job_name,
        "warnings": plan.warnings,
        "partitions": [
            {
                "dataset_id": p.dataset_id,
                "evaluation_key": p.evaluation_key,
                "client_run_id": p.client_run_id,
                "version_idempotency_key": p.version_idempotency_key,
                "expected": p.expected,
                "n_samples": p.n_samples,
                "trials": [
                    {
                        "trial_uuid": t.trial.uuid,
                        "case_id": t.case_id,
                        "result_key": t.result_key,
                        "trace_id": t.trace_id,
                        "state": t.state,
                        "status": t.status,
                    }
                    for t in p.trials
                ],
            }
            for p in plan.partitions
        ],
    }


__all__ = ["JobPlan", "PartitionPlan", "TrialPlan", "build_plan", "canonical", "describe"]
