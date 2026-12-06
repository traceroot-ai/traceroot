"""Read a finished Harbor job directory. JSON only: no Harbor import, so schema drift
becomes a recorded warning instead of a crash."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

# Exceptions after which Harbor has no reward at all (the verifier produced nothing).
MISSING_REWARD_EXCEPTIONS = frozenset({"RewardFileNotFoundError", "RewardFileEmptyError"})


class JobReadError(Exception):
    """The directory is not a readable Harbor job."""


@dataclass
class Trial:
    dir: Path
    raw: dict[str, Any]
    uuid: str
    name: str
    task_name: str
    task_lock: dict[str, Any] | None
    task_checksum: str
    source: str | None
    agent_name: str
    agent_version: str | None
    model: str | None
    agent_config: dict[str, Any]
    rewards: dict[str, float] | None
    reward_valid: bool
    exceptions: list[dict[str, Any]]
    started_at: datetime | None
    finished_at: datetime | None
    cost_usd: float | None
    n_input_tokens: int | None
    n_cache_tokens: int | None
    n_output_tokens: int | None
    trajectory: dict[str, Any] | None
    subagent_trajectories: list[dict[str, Any]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    # A reward map was recorded but none of its values is a number.
    rewards_unusable: bool = False
    reward_keys: tuple[str, ...] = ()  # every reward name Harbor wrote, numeric or not

    @property
    def exception_types(self) -> list[str]:
        return [str(e.get("exception_type")) for e in self.exceptions]

    @property
    def duration_ms(self) -> int | None:
        if self.started_at and self.finished_at:
            return max(0, int((self.finished_at - self.started_at).total_seconds() * 1000))
        return None


@dataclass
class Job:
    dir: Path
    id: str
    name: str
    config: dict[str, Any]
    lock: dict[str, Any] | None
    result: dict[str, Any]
    trials: list[Trial]
    warnings: list[str] = field(default_factory=list)

    @property
    def n_samples(self) -> int | None:
        for key in ("n_samples", "n_attempts"):  # n_attempts is the legacy spelling
            value = self.config.get(key)
            if isinstance(value, int) and value >= 1:
                return value
        return None

    @property
    def stats(self) -> dict[str, Any]:
        return _obj(self.result.get("stats"))

    @property
    def n_retries(self) -> int:
        return int(self.stats.get("n_retries") or 0)

    @property
    def cost_usd(self) -> float | None:
        value = self.stats.get("cost_usd")
        return float(value) if isinstance(value, (int, float)) else None


def _load(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError) as exc:
        raise JobReadError(f"cannot read {path}: {exc}") from exc


def parse_time(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _obj(value: Any) -> dict[str, Any]:
    """The value when it is a JSON object, else an empty dict (schema drift is tolerated)."""
    return value if isinstance(value, dict) else {}


def _int(value: Any) -> int | None:
    n = _number(value)
    return None if n is None else int(n)


def _agent_totals(raw: dict[str, Any]) -> tuple[float | None, int | None, int | None, int | None]:
    """Mirror Harbor's per-trial totals: the single agent result, else the sum over steps."""
    contexts: list[dict[str, Any]] = []
    if isinstance(raw.get("agent_result"), dict):
        contexts = [raw["agent_result"]]
    else:
        contexts = [
            s["agent_result"]
            for s in raw.get("step_results") or []
            if isinstance(s, dict) and isinstance(s.get("agent_result"), dict)
        ]
    if not contexts:
        return None, None, None, None
    cost: float | None = None
    n_in: int | None = None
    n_cache: int | None = None
    n_out: int | None = None
    for ctx in contexts:
        if (c := _number(ctx.get("cost_usd"))) is not None:
            cost = (cost or 0.0) + c
        if (i := _int(ctx.get("n_input_tokens"))) is not None:
            n_in = (n_in or 0) + i
        if (k := _int(ctx.get("n_cache_tokens"))) is not None:
            n_cache = (n_cache or 0) + k
        if (o := _int(ctx.get("n_output_tokens"))) is not None:
            n_out = (n_out or 0) + o
    return cost, n_in, n_cache, n_out


def _recorded_exceptions(raw: dict[str, Any]) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    if isinstance(raw.get("exception_info"), dict):
        found.append(raw["exception_info"])
    for step in raw.get("step_results") or []:
        if isinstance(step, dict) and isinstance(step.get("exception_info"), dict):
            found.append(step["exception_info"])
    return found


def _read_trajectories(
    trial_dir: Path, warnings: list[str]
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    main = trial_dir / "agent" / "trajectory.json"
    trajectory: dict[str, Any] | None = None
    if main.is_file():
        try:
            data = json.loads(main.read_text(encoding="utf-8"))
            trajectory = data if isinstance(data, dict) else None
        except (OSError, ValueError, RecursionError):
            warnings.append("trajectory.json is unreadable; importing without it")
    subs: list[dict[str, Any]] = []
    for path in (
        sorted((trial_dir / "agent").glob("trajectory.*.json")) if main.parent.is_dir() else []
    ):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError, RecursionError):
            warnings.append(f"{path.name} is unreadable and was skipped")
            continue
        if isinstance(data, dict):
            subs.append(data)
    return trajectory, subs


def _task_lock_for(
    trial_dir: Path, task_name: str, job_lock: dict[str, Any] | None, used: set[int]
) -> dict[str, Any] | None:
    own = trial_dir / "lock.json"
    if own.is_file():
        try:
            data = json.loads(own.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("task"), dict):
                return dict(data["task"])
        except (OSError, ValueError, RecursionError):
            pass
    entries = _obj(job_lock).get("trials")
    for idx, entry in enumerate(entries if isinstance(entries, list) else []):
        task = entry.get("task") if isinstance(entry, dict) else None
        if idx not in used and isinstance(task, dict) and task.get("name") == task_name:
            used.add(idx)
            return task
    return None


def _trial_from(
    trial_dir: Path, raw: dict[str, Any], job_lock: dict[str, Any] | None, used: set[int]
) -> Trial:
    warnings: list[str] = []
    uuid = str(raw.get("id") or "")
    if not uuid:
        raise JobReadError(f"{trial_dir}: trial result has no id")
    for key in ("agent_info", "verifier_result", "config"):
        if raw.get(key) is not None and not isinstance(raw[key], dict):
            warnings.append(f"{key} is not an object and was ignored")
    agent_info = _obj(raw.get("agent_info"))
    model_info = _obj(agent_info.get("model_info"))
    model = model_info.get("name")
    if model and model_info.get("provider"):
        model = f"{model_info['provider']}/{model}"
    verifier = _obj(raw.get("verifier_result"))
    rewards_raw = verifier.get("rewards")
    rewards: dict[str, float] | None = None
    rewards_unusable = False
    reward_keys: tuple[str, ...] = ()
    if isinstance(rewards_raw, dict) and rewards_raw:
        numeric = {k: n for k, v in rewards_raw.items() if (n := _number(v)) is not None}
        if len(numeric) != len(rewards_raw):
            warnings.append("some reward values are not finite numbers and were left out")
        rewards = numeric or None
        reward_keys = tuple(str(k) for k in rewards_raw)
        rewards_unusable = not numeric
    exceptions = _recorded_exceptions(raw)
    if "reward_valid" in raw:
        reward_valid = bool(raw["reward_valid"])
    else:  # older results: Harbor's own rule needs the policy table, so be conservative
        reward_valid = bool(rewards) and not exceptions
        warnings.append("result has no reward_valid; validity inferred from exceptions")
    cost, n_in, n_cache, n_out = _agent_totals(raw)
    trajectory, subs = _read_trajectories(trial_dir, warnings)
    agent_cfg = _obj(_obj(raw.get("config")).get("agent"))
    task_name = str(raw.get("task_name") or "")
    return Trial(
        dir=trial_dir,
        raw=raw,
        uuid=uuid,
        name=str(raw.get("trial_name") or trial_dir.name),
        task_name=task_name,
        task_lock=_task_lock_for(trial_dir, task_name, job_lock, used),
        task_checksum=str(raw.get("task_checksum") or ""),
        source=raw.get("source"),
        agent_name=str(agent_info.get("name") or "unknown"),
        agent_version=agent_info.get("version"),
        model=model,
        agent_config=agent_cfg,
        rewards=rewards,
        reward_valid=reward_valid,
        exceptions=exceptions,
        started_at=parse_time(raw.get("started_at")),
        finished_at=parse_time(raw.get("finished_at")),
        cost_usd=cost,
        n_input_tokens=n_in,
        n_cache_tokens=n_cache,
        n_output_tokens=n_out,
        trajectory=trajectory,
        subagent_trajectories=subs,
        warnings=warnings,
        rewards_unusable=rewards_unusable,
        reward_keys=reward_keys,
    )


def read_job(job_dir: str | Path) -> Job:
    """Read a finished Harbor job directory (JSON files only, no Harbor import).

    Args:
        job_dir: path to the job directory.

    Returns:
        The parsed job and its trials.
    """
    root = Path(job_dir).expanduser().resolve()
    if not root.is_dir():
        raise JobReadError(f"{root} is not a directory")
    result = _load(root / "result.json")
    if not isinstance(result, dict):
        raise JobReadError(f"{root / 'result.json'} is not a JSON object")
    warnings: list[str] = []
    config = _load(root / "config.json") if (root / "config.json").is_file() else {}
    if not isinstance(config, dict):
        warnings.append("config.json is not an object and was ignored")
        config = {}
    lock = _load(root / "lock.json") if (root / "lock.json").is_file() else None
    if lock is not None and not isinstance(lock, dict):
        warnings.append("lock.json is not an object and was ignored")
        lock = None
    if lock is None:
        warnings.append("no lock.json: task identity falls back to name and checksum")
    trials: list[Trial] = []
    used: set[int] = set()
    for sub in sorted(p for p in root.iterdir() if p.is_dir()):
        path = sub / "result.json"
        if not path.is_file():
            warnings.append(f"{sub.name}: no result.json, skipped")
            continue
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError, RecursionError):
            warnings.append(f"{sub.name}: unreadable result.json, skipped")
            continue
        if isinstance(raw, dict) and raw.get("id") and raw.get("task_name"):
            trials.append(_trial_from(sub, raw, lock, used))
        else:
            warnings.append(f"{sub.name}: result.json has no id or task_name, skipped")
    if not trials:
        raise JobReadError(f"{root} has no trial results")
    seen: dict[str, str] = {}
    for t in trials:
        if t.uuid in seen:
            raise JobReadError(f"trial id {t.uuid} appears in {seen[t.uuid]} and {t.dir.name}")
        seen[t.uuid] = t.dir.name
    job_id = str(result.get("id") or config.get("job_name") or root.name)
    return Job(
        dir=root,
        id=job_id,
        name=str(config.get("job_name") or root.name),
        config=config,
        lock=lock,
        result=result,
        trials=trials,
        warnings=warnings,
    )
