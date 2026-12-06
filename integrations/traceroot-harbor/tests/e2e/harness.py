"""E2E harness: real Harbor jobs, real local stack, independent oracles (Postgres, ClickHouse, manifests)."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .tasks import make_task

WORK = Path(os.environ.get("HBR_E2E_WORK", str(Path.home() / ".cache" / "traceroot-harbor-e2e")))
HARBOR = os.environ.get("HBR_HARBOR_BIN", "harbor")
# The local-stack seed script (creates an isolated project and API key per prefix).
SEED = Path(os.environ.get("HBR_E2E_SEED", "seed.py"))
HERE = Path(__file__).parent
BIT_UNIT = 3e-6


def sh(cmd: list[str], **kw: Any) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, check=False, capture_output=True, text=True, **kw)


# ---------------------------------------------------------------- fixtures (real Harbor)
@dataclass
class Fixture:
    name: str
    job_dir: Path
    manifest: dict[str, dict[str, Any]]  # trial uuid -> scripted truth


def read_manifest(job_dir: Path) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for d in sorted(job_dir.iterdir()):
        r = d / "result.json"
        if d.is_dir() and r.is_file():
            res = json.loads(r.read_text())
            sj = d / "agent" / "scripted.json"
            truth = json.loads(sj.read_text()) if sj.is_file() else {}
            out[res["id"]] = {"dir": d.name, "task": res.get("task_name"), **truth}
    return out


def make_job(
    name: str,
    tasks: list[tuple[str, ...]],  # (task name, word, verifier[, agent class])
    *,
    shape: str = "B",
    k: int = 1,
    retries: int = 0,
    retry_tasks: str = "",
    subagent: bool = False,
    start_index: int = 0,
    fail_cost: float = 0.0,
    model: str = "",
) -> Fixture:
    root = WORK / "fixtures" / name
    job = root / "jobs" / name
    if not job.exists():
        shutil.rmtree(root, ignore_errors=True)
        (root / "tasks").mkdir(parents=True)
        state = root / "state"
        state.mkdir()
        (state / "counter").write_text(str(start_index))
        env = {**os.environ, "PYTHONPATH": str(HERE.parent)}
        for spec in tasks:
            tname, word, ver = spec[:3]
            agent_cls = spec[3] if len(spec) > 3 else "ScriptedAgent"
            make_task(root / "tasks", tname, word, ver)
            cmd = [
                HARBOR, "run", "-p", str(root / "tasks" / tname),
                "--agent-import-path", f"e2e.scripted_agent:{agent_cls}",
                "--ak", f"shape={shape}", "--ak", f"state_dir={state}",
                "-o", str(root / "jobs"), "--job-name", f"{name}-{tname}",
                "-k", str(k), "-n", "4", "-r", str(retries), "-y", "-q",
                "--cpus", "ignore", "--memory", "ignore",
            ]  # fmt: skip
            if retry_tasks:
                cmd += ["--ak", f"retry_tasks={retry_tasks}"]
            if fail_cost:
                cmd += ["--ak", f"fail_cost={fail_cost}"]
            if model:
                cmd += ["--ak", f"model={model}"]
            if subagent:
                cmd += ["--ak", "subagent=1"]
            p = sh(cmd, env=env)
            if p.returncode != 0:
                raise RuntimeError(
                    f"harbor run failed for {name}/{tname}: {p.stdout[-800:]} {p.stderr[-800:]}"
                )
        merge_jobs(root, name, [str(t[0]) for t in tasks])
    return Fixture(name, job, read_manifest(job))


def merge_jobs(root: Path, name: str, tasks: list[str]) -> None:
    """One Harbor job per task is run (tasks differ in verifier); merge them into one job dir by
    moving trial dirs under the first job. The first job's config/lock/result are kept and the
    stats are re-summed from the trial results (benign bookkeeping, labelled in the evidence)."""
    first = root / "jobs" / f"{name}-{tasks[0]}"
    stats = json.loads((first / "result.json").read_text())
    total = stats["stats"]
    for t in tasks[1:]:
        j = root / "jobs" / f"{name}-{t}"
        for d in j.iterdir():
            if d.is_dir():
                shutil.move(str(d), str(first / d.name))
        lock = json.loads((j / "lock.json").read_text())
        flock = json.loads((first / "lock.json").read_text())
        flock.setdefault("trials", []).extend(lock.get("trials", []))
        (first / "lock.json").write_text(json.dumps(flock))
        other = json.loads((j / "result.json").read_text())
        for key in ("n_retries", "n_input_tokens", "n_cache_tokens", "n_output_tokens", "cost_usd",
                    "n_completed_trials", "n_errored_trials"):  # fmt: skip
            if other["stats"].get(key) is not None:
                total[key] = (total.get(key) or 0) + other["stats"][key]
        stats["n_total_trials"] = stats.get("n_total_trials", 0) + other.get("n_total_trials", 0)
        shutil.rmtree(j)
    (first / "result.json").write_text(json.dumps(stats))
    first.rename(root / "jobs" / name)


# ---------------------------------------------------------------- stack / project
@dataclass
class Project:
    prefix: str
    host: str
    project_id: str
    api_key: str
    state_dir: Path

    @property
    def env(self) -> dict[str, str]:
        return {**os.environ, "TRACEROOT_HOST_URL": self.host, "TRACEROOT_API_KEY": self.api_key}


def new_project(label: str) -> Project:
    prefix = f"hbr{label}{uuid.uuid4().hex[:6]}"
    p = sh([sys.executable, str(SEED), "setup", "--prefix", prefix, "--no-model-keys"])
    if p.returncode != 0:
        raise RuntimeError(f"seed setup failed: {p.stderr[-500:]}")
    env: dict[str, str] = {}
    for line in (Path.home() / ".traceroot-seed" / prefix / "env").read_text().splitlines():
        if line.startswith("export "):
            k, _, v = line[7:].partition("=")
            env[k] = v
    state = WORK / "state" / prefix
    state.mkdir(parents=True, exist_ok=True)
    return Project(
        prefix,
        env["TRACEROOT_HOST_URL"],
        env["TRACEROOT_PROJECT_ID"],
        env["TRACEROOT_API_KEY"],
        state,
    )


def cli(
    proj: Project,
    *args: str,
    mutant: str | None = None,
    mutant_out: Path | None = None,
    extra_env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    py = sys.executable
    base = [py, str(HERE / "mutants.py"), mutant] if mutant else [py, "-m", "traceroot_harbor.cli"]
    env = {**proj.env, **(extra_env or {})}
    if mutant_out:
        env["HBR_MUTANT_OUT"] = str(mutant_out)
    cmd = [*base, *args]
    if args[0] in ("import", "verify") and "--state-dir" not in args:
        cmd += ["--state-dir", str(proj.state_dir)]
    return sh(cmd, env=env)


# ---------------------------------------------------------------- oracles
def psql(sql: str) -> list[list[str]]:
    p = sh(
        [
            "docker",
            "exec",
            "traceroot-postgres-1",
            "psql",
            "-U",
            "postgres",
            "-At",
            "-F",
            "\x1f",
            "-c",
            sql,
        ]
    )
    if p.returncode != 0:
        raise RuntimeError(p.stderr)
    return [ln.split("\x1f") for ln in p.stdout.splitlines() if ln]


def chq(sql: str) -> str:
    p = sh(["docker", "exec", "traceroot-clickhouse-1", "clickhouse-client", "-q", sql])
    if p.returncode != 0:
        raise RuntimeError(p.stderr)
    return p.stdout.strip()


def db_results(proj: Project) -> list[dict[str, Any]]:
    """Result rows with their scores, straight from Postgres (test-only oracle, not a product read)."""
    rows = psql(
        "select r.id, r.test_case_id, coalesce(r.trace_id,''), coalesce(r.candidate_output,''), "
        "coalesce(r.cost::text,''), r.status, coalesce(r.task_error,''), r.run_id "
        f"from evaluation_results r where r.project_id='{proj.project_id}' order by r.test_case_id"
    )
    out = []
    for rid, tc, trace, cand, cost, status, err, run in rows:
        sc = psql(
            "select scorer_name, coalesce(numeric_value::text,''), coalesce(error,'') "
            f"from scores where result_id='{rid}' order by scorer_name"
        )
        out.append({
            "id": rid, "test_case_id": tc, "trace_id": trace, "candidate": json.loads(cand) if cand else {},
            "cost": float(cost) if cost else None, "status": status, "task_error": err, "run_id": run,
            "scores": {n: (float(v) if v else None) for n, v, _e in sc},
            "score_errors": {n: e for n, _v, e in sc if e},
        })  # fmt: skip
    return out


def expected_trace_id(trial_uuid: str) -> str:
    return hashlib.sha256(trial_uuid.encode()).hexdigest()[:32]


def ch_span_count(proj: Project, trace_ids: list[str] | None = None, final: bool = True) -> int:
    ids = (
        ""
        if trace_ids is None
        else " and trace_id in (" + ",".join(f"'{t}'" for t in trace_ids) + ")"
    )
    return int(
        chq(
            f"select count() from spans {'FINAL' if final else ''} where project_id='{proj.project_id}'{ids}"
        )
    )


def per_trial_check(
    proj: Project, manifest: dict[str, dict[str, Any]], scorer: str = "bit"
) -> dict[str, Any]:
    """Per-trial attribution check: manifest (truth from the scripted agent's own files) vs Postgres, per trial UUID."""
    rows = db_results(proj)
    by_uuid = {r["candidate"].get("trial_uuid"): r for r in rows}
    missing = [u for u in manifest if u not in by_uuid]
    wrong, ident_bad = [], []
    for u, truth in manifest.items():
        r = by_uuid.get(u)
        if not r:
            continue
        got = r["scores"].get(scorer)
        if got is None or abs(got - truth["bit"]) > 1e-12:
            wrong.append({"trial": u, "expected": truth["bit"], "stored": got})
        if r["trace_id"] != expected_trace_id(u) or not r["test_case_id"].startswith("c_"):
            ident_bad.append(u)
    return {"missing": missing, "wrong_score": wrong, "identity_mismatch": ident_bad,
            "distinct_uuids": len(by_uuid), "results": len(rows)}  # fmt: skip


def read_run(proj: Project, run_id: str) -> dict[str, Any]:
    """Public API read (the only read a cloud verifier has)."""
    import httpx

    r = httpx.get(
        f"{proj.host}/api/v1/public/evaluation-runs/{run_id}",
        headers={"Authorization": f"Bearer {proj.api_key}"},
        timeout=30,
    )
    r.raise_for_status()
    out: dict[str, Any] = r.json()
    return out


def _stat(rows: list[dict[str, Any]], name: str) -> tuple[float, int]:
    for s in rows:
        if s["name"] == name:
            return float(s["value"] or 0.0), int(s["observed_count"])
    return 0.0, 0


def decode(summary: dict[str, Any], n: int) -> dict[str, Any]:
    """Set-level decode: bit mask from the score mean x observed, cost mask from cost mean x observed."""
    mean, obs = _stat(summary["scores"], "bit")
    cmean, cobs = _stat(summary["metrics"], "cost")
    return {
        "result_count": summary["result_count"],
        "status": summary["status"],
        "bit_observed": obs,
        "bit_mask": round(mean * obs * 2**n),
        "cost_observed": cobs,
        "cost_mask": round(cmean * cobs / BIT_UNIT),
    }


def full_masks(n: int) -> tuple[int, int]:
    return 2**n - 1, 2**n - 1
