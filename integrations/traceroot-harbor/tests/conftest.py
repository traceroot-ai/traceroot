"""Unit-test helpers. The job directories built here are SYNTHETIC (inner-loop fakes); the real
Harbor-produced jobs live in tests/e2e and are the acceptance evidence."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from uuid import uuid4


def traj(costs: list[float | None], total: float | None, tokens: bool = True) -> dict[str, Any]:
    steps: list[dict[str, Any]] = [
        {"step_id": 1, "timestamp": "2026-01-01T00:00:00Z", "source": "user", "message": "do it"}
    ]
    for i, c in enumerate(costs):
        m: dict[str, Any] = {}
        if tokens:
            m.update(prompt_tokens=100, completion_tokens=10)
        if c is not None:
            m["cost_usd"] = c
        steps.append(
            {
                "step_id": 2 + i,
                "timestamp": f"2026-01-01T00:00:{i + 1:02d}Z",
                "source": "agent",
                "model_name": "m",
                "message": f"s{i}",
                "metrics": m,
            }
        )
    fm: dict[str, Any] = {
        "total_prompt_tokens": 100 * len(costs),
        "total_completion_tokens": 10 * len(costs),
    }
    if total is not None:
        fm["total_cost_usd"] = total
    return {
        "schema_version": "ATIF-v1.6",
        "session_id": "s",
        "agent": {"name": "a", "version": "1", "model_name": "m"},
        "steps": steps,
        "final_metrics": fm,
    }


def write_job(
    root: Path,
    trials: list[dict[str, Any]],
    *,
    n_samples: int = 1,
    n_retries: int = 0,
    job_cost: float | None = None,
    job_id: str = "job-fixed-id",
    dir_prefix: str = "",
) -> Path:
    job = root / "job"
    job.mkdir(parents=True)
    (job / "config.json").write_text(json.dumps({"job_name": "job", "n_samples": n_samples}))
    locks = [
        {"task": {"name": t["task"], "type": "local", "digest": "sha256:" + t["task"] * 8}}
        for t in trials
    ]
    (job / "lock.json").write_text(json.dumps({"trials": locks, "retry": {"max_retries": 0}}))
    (job / "result.json").write_text(
        json.dumps(
            {
                "id": job_id,
                "stats": {
                    "n_completed_trials": len(trials),
                    "n_retries": n_retries,
                    "cost_usd": job_cost,
                },
            }
        )
    )
    for i, t in enumerate(trials):
        d = job / (dir_prefix + (t.get("dirname") or f"{t['task']}__{i}"))
        (d / "agent").mkdir(parents=True)
        cost = t.get("cost")
        raw: dict[str, Any] = {
            "id": t.get("uuid") or str(uuid4()),
            "task_name": "x/" + t["task"],
            "trial_name": d.name,
            "source": t.get("source"),
            "task_checksum": "chk" + t["task"],
            "agent_info": {
                "name": t.get("agent", "a"),
                "version": "1",
                "model_info": {"name": "m"},
            },
            "verifier_result": {"rewards": t["rewards"]} if "rewards" in t else None,
            "exception_info": (
                {"exception_type": t["exc"], "exception_message": "boom"} if t.get("exc") else None
            ),
            "started_at": f"2026-01-01T00:{i:02d}:00Z",
            "finished_at": f"2026-01-01T00:{i:02d}:30Z",
            "agent_result": (
                {
                    "cost_usd": cost,
                    "n_input_tokens": 100,
                    "n_cache_tokens": 20,
                    "n_output_tokens": 10,
                }
                if cost is not None
                else None
            ),
            "reward_valid": t.get("valid", bool(t.get("rewards")) and not t.get("exc")),
            "config": {"agent": {"name": "a"}},
        }
        (d / "result.json").write_text(json.dumps(raw))
        if t.get("traj"):
            (d / "agent" / "trajectory.json").write_text(json.dumps(t["traj"]))
    return job
