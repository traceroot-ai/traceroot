"""The 12 acceptance tests. Real Harbor jobs, real local stack.

Run: pytest -m e2e tests/e2e   (the default `pytest` run skips them)
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

import pytest

from traceroot_harbor.client import Client, trace_summary
from traceroot_harbor.jobdir import read_job
from traceroot_harbor.spans import build_trace

from . import fixtures as F
from . import harness as H

pytestmark = pytest.mark.e2e


# ------------------------------------------------------------------ helpers
def first_json(text: str) -> dict[str, Any]:
    obj, _ = json.JSONDecoder().raw_decode(text[text.index("{") :])
    return obj  # type: ignore[no-any-return]


def planned_spans(job_dir: Path) -> int:
    return sum(build_trace(t).span_count for t in read_job(job_dir).trials)


def client(p: H.Project) -> Client:
    return Client(p.host, p.api_key)


def normalized(p: H.Project, n: int) -> dict[str, Any]:
    rows = H.db_results(p)
    run_id = rows[0]["run_id"] if rows else None
    summ = H.decode(H.read_run(p, run_id), n) if run_id else {}
    return {
        "results": sorted(
            (
                r["test_case_id"],
                r["trace_id"],
                r["status"],
                tuple(sorted(r["scores"].items())),
                round(r["cost"] or 0, 12),
            )
            for r in rows
        ),
        "summary": summ,
    }


def import_ok(p: H.Project, job: Path, *extra: str) -> subprocess.CompletedProcess[str]:
    r = H.cli(p, "import", str(job), "--json", *extra)
    assert r.returncode == 0, f"import rc={r.returncode}\n{r.stdout[-1500:]}\n{r.stderr[-1500:]}"
    return r


def verify_ok(p: H.Project, job: Path, ev: dict, tag: str = "verify") -> None:
    """Rerun the read-only CLI verify after a sync; it must reconcile and exit 0."""
    v = H.cli(p, "verify", str(job), "--json")
    ev[tag] = {"rc": v.returncode, "out_tail": v.stdout[-300:]}
    assert v.returncode == 0, v.stdout[-800:] + v.stderr[-400:]


def settle(p: H.Project, expect_spans: int, timeout: float = 90.0) -> None:
    end = time.time() + timeout
    while time.time() < end:
        if H.ch_span_count(p, final=True) >= expect_spans:
            return
        time.sleep(1)


# ------------------------------------------------------------------ R1
def test_R1_idempotent_reimport(ev: dict) -> None:
    fx = F.j1()
    p = H.new_project("r1")
    plan_a = H.cli(p, "plan", str(fx.job_dir)).stdout
    plan_b = H.cli(p, "plan", str(fx.job_dir)).stdout
    assert plan_a == plan_b and plan_a, "plan must be byte-identical"
    import_ok(p, fx.job_dir)
    verify_ok(p, fx.job_dir, ev, "verify_after_first")
    rows1 = H.db_results(p)
    run1 = H.read_run(p, rows1[0]["run_id"])
    n_spans = planned_spans(fx.job_dir)
    settle(p, n_spans)
    ch1 = (H.ch_span_count(p, final=True), H.ch_span_count(p, final=False))
    import_ok(p, fx.job_dir)
    rows2 = H.db_results(p)
    run2 = H.read_run(p, rows2[0]["run_id"])
    ch2 = (H.ch_span_count(p, final=True), H.ch_span_count(p, final=False))
    verify_ok(p, fx.job_dir, ev, "verify_after_second")
    ev.update(results=len(rows1), ch_first=ch1, ch_second=ch2, planned_spans=n_spans,
              run_id=run1["evaluation_run_id"], version_id=run1["dataset_version_id"])  # fmt: skip
    assert [r["id"] for r in rows1] == [r["id"] for r in rows2]
    assert run1["evaluation_run_id"] == run2["evaluation_run_id"]
    assert run1["dataset_version_id"] == run2["dataset_version_id"]
    assert len(rows1) == len(rows2) == 3 and run2["result_count"] == 3
    assert ch1 == ch2 == (n_spans, n_spans), "span count must match with and without FINAL"
    assert [(r["test_case_id"], r["scores"]) for r in rows1] == [
        (r["test_case_id"], r["scores"]) for r in rows2
    ]


# ------------------------------------------------------------------ R2
def test_R2_interrupt_and_resume(ev: dict) -> None:
    fx = F.j3()
    n = len(fx.manifest)
    spans = planned_spans(fx.job_dir)
    p1, p2 = H.new_project("r2a"), H.new_project("r2b")
    codes = {}
    for stage in ("dataset", "run", "results"):
        r = H.cli(p1, "import", str(fx.job_dir), "--stop-after", stage)
        codes[stage] = r.returncode
        assert r.returncode == 1, f"{stage}: {r.stdout[-500:]} {r.stderr[-500:]}"
    # SIGKILL after some traces are visible
    env = {**p1.env}
    proc = subprocess.Popen(
        [sys.executable, "-m", "traceroot_harbor.cli", "import", str(fx.job_dir), "--state-dir", str(p1.state_dir)],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )  # fmt: skip
    killed_at = None
    deadline = time.time() + 120
    while time.time() < deadline and proc.poll() is None:
        seen = int(
            H.chq(f"select uniqExact(trace_id) from spans where project_id='{p1.project_id}'")
        )
        if seen >= 3:
            proc.send_signal(signal.SIGKILL)
            killed_at = seen
            break
        time.sleep(0.2)
    proc.wait()
    assert killed_at is not None, (
        "importer finished before the kill: harness could not interrupt it"
    )
    assert proc.returncode == -signal.SIGKILL
    mid = H.read_run(p1, H.db_results(p1)[0]["run_id"])
    assert mid["status"] == "running", "run must stay running until every trace is visible"
    final = H.cli(p1, "import", str(fx.job_dir), "--json")
    codes["final"] = final.returncode
    assert final.returncode == 0, final.stdout[-800:] + final.stderr[-800:]
    ref = H.cli(p2, "import", str(fx.job_dir), "--json")
    assert ref.returncode == 0
    verify_ok(p1, fx.job_dir, ev, "verify_resumed")
    settle(p1, spans), settle(p2, spans)
    a, b = normalized(p1, n), normalized(p2, n)
    ev.update(exit_codes=codes, killed_after_visible_traces=killed_at, p1=a["summary"], p2=b["summary"],
              results=len(a["results"]), run_status_mid=mid["status"])  # fmt: skip
    assert a == b, "resumed import must equal the uninterrupted twin"
    assert a["summary"]["result_count"] == n and a["summary"]["bit_mask"] == 2**n - 1
    assert a["summary"]["cost_mask"] == 2**n - 1
    assert a["summary"]["status"] == "completed"


# ------------------------------------------------------------------ R3
def combined_plus(fx3: F.Fixture, fx3b: F.Fixture) -> tuple[Path, dict[str, Any]]:
    dest = H.WORK / "fixtures" / "J3plus" / "J3plus"
    if not dest.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(fx3.job_dir, dest)
        # DERIVED: the added trials come from a second real run whose agent kwargs name another
        # state dir; a resumed job has one config, so record the first job's config on them.
        ref = next(
            json.loads((d / "result.json").read_text())["config"]["agent"]
            for d in fx3.job_dir.iterdir()
            if d.is_dir() and (d / "result.json").exists()
        )
        for d in fx3b.job_dir.iterdir():
            if d.is_dir() and (d / "result.json").exists():
                shutil.copytree(d, dest / d.name)
                f = dest / d.name / "result.json"
                raw = json.loads(f.read_text())
                raw["config"]["agent"] = ref
                f.write_text(json.dumps(raw))
        res = json.loads((dest / "result.json").read_text())
        add = json.loads((fx3b.job_dir / "result.json").read_text())["stats"]
        res["stats"]["cost_usd"] = (res["stats"].get("cost_usd") or 0) + (add.get("cost_usd") or 0)
        (dest / "result.json").write_text(json.dumps(res))
    return dest, {**fx3.manifest, **fx3b.manifest}


def test_R3_repeated_trials_attribution(ev: dict) -> None:
    fx, fxb = F.j3(), F.j3b()
    n = 12
    p = H.new_project("r3")
    import_ok(p, fx.job_dir)
    settle(p, planned_spans(fx.job_dir))
    rows = H.db_results(p)
    summ = H.decode(H.read_run(p, rows[0]["run_id"]), n)
    chk = H.per_trial_check(p, fx.manifest)
    ev["original"] = {"summary": summ, "per_trial": chk}
    assert summ["result_count"] == 12 and summ["bit_observed"] == 12 and summ["bit_mask"] == 0xFFF
    assert summ["cost_mask"] == 0xFFF
    assert (
        chk["distinct_uuids"] == 12
        and not chk["missing"]
        and not chk["wrong_score"]
        and not chk["identity_mismatch"]
    )
    n_scores = sum(len(r["scores"]) for r in rows)
    assert n_scores == 12 * 2  # reward + bit
    ids_before = {r["candidate"]["trial_uuid"]: (r["test_case_id"], r["id"]) for r in rows}
    # resume with two more trials
    plus, manifest = combined_plus(fx, fxb)
    r = H.cli(p, "import", str(plus), "--json")
    settle(p, planned_spans(plus))
    rows2 = H.db_results(p)
    summ2 = H.decode(H.read_run(p, rows2[0]["run_id"]), 14)
    chk2 = H.per_trial_check(p, manifest)
    ids_after = {r["candidate"]["trial_uuid"]: (r["test_case_id"], r["id"]) for r in rows2}
    verify_ok(p, plus, ev, "verify_after_resume")
    ev["resume"] = {
        "rc": r.returncode,
        "summary": summ2,
        "per_trial": chk2,
        "stderr": r.stderr[-400:],
    }
    assert len(rows2) == 14 and summ2["result_count"] == 14 and summ2["bit_mask"] == 2**14 - 1
    assert all(ids_after[u] == v for u, v in ids_before.items()), (
        "existing result keys/ids must not move"
    )
    assert not chk2["missing"] and not chk2["wrong_score"] and not chk2["identity_mismatch"]
    assert r.returncode == 0


def run_mutant(
    label: str, mutant: str, job: Path, *extra: str
) -> tuple[H.Project, subprocess.CompletedProcess[str], list[dict[str, Any]]]:
    p = H.new_project(label)
    out = H.WORK / "evidence" / f"{label}-mutation.jsonl"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.unlink(missing_ok=True)
    r = H.cli(p, "import", str(job), "--json", *extra, mutant=mutant, mutant_out=out)
    recs = [json.loads(line) for line in out.read_text().splitlines()] if out.exists() else []
    return p, r, recs


def test_R3_mutant_M1_dropped_suffix(ev: dict) -> None:
    fx = F.j3()
    p, r, _ = run_mutant("m1", "M1", fx.job_dir)
    rows = H.db_results(p)
    chk = H.per_trial_check(p, fx.manifest)
    summ = H.decode(H.read_run(p, rows[0]["run_id"]), 12) if rows else {}
    ev.update(rc=r.returncode, results=len(rows), summary=summ, per_trial_lost=len(chk["missing"]))
    assert len(rows) < 12, "M1 must lose results"
    assert summ["bit_mask"] != 0xFFF
    assert len(chk["missing"]) == 12 - len(rows)
    assert r.returncode != 0, "the importer's own verify must also flag it"


def test_R3_mutant_M5_swapped_scores(ev: dict) -> None:
    fx = F.j3()
    p, r, recs = run_mutant("m5", "M5", fx.job_dir)
    swapped = {u for rec in recs for u in rec["swapped"]}
    assert len(swapped) == 2
    settle(p, planned_spans(fx.job_dir))
    rows = H.db_results(p)
    summ = H.decode(H.read_run(p, rows[0]["run_id"]), 12)
    chk = H.per_trial_check(p, fx.manifest)
    bad = {w["trial"] for w in chk["wrong_score"]}
    ev.update(rc=r.returncode, summary=summ, swapped=sorted(swapped), failing=sorted(bad),
              identity_mismatch=chk["identity_mismatch"])  # fmt: skip
    # set-level checks are blind to a swap: all must still pass (else the mutant is invalid)
    assert summ["result_count"] == 12 and summ["bit_observed"] == 12 and summ["bit_mask"] == 0xFFF
    assert summ["cost_mask"] == 0xFFF
    # per-trial check fails for exactly A and B
    assert bad == swapped
    assert not chk["identity_mismatch"], (
        "identity join must still agree: failure is score attribution"
    )


# ------------------------------------------------------------------ R4 / R9c
def test_R4_retry_and_job_cost(ev: dict) -> None:
    fx = F.j4()
    p = H.new_project("r4")
    import_ok(p, fx.job_dir)
    verify_ok(p, fx.job_dir, ev)
    rows = H.db_results(p)
    job_res = json.loads((fx.job_dir / "result.json").read_text())["stats"]
    trial_dirs = [d for d in fx.job_dir.iterdir() if (d / "result.json").exists()]
    run = H.read_run(p, rows[0]["run_id"])
    meta = psql_meta(p)
    trial_cost = sum(
        (json.loads((d / "result.json").read_text()).get("agent_result") or {}).get("cost_usd") or 0
        for d in trial_dirs
    )
    retired = meta.get("retired_attempt_spend")
    ev.update(harbor_n_retries=job_res["n_retries"], harbor_cost=job_res.get("cost_usd"), trial_cost=trial_cost,
              retired=retired, meta=meta, results=len(rows), trial_dirs=len(trial_dirs), run_count=run["result_count"])  # fmt: skip
    assert len(rows) == len(trial_dirs) == 2, "final attempt present once"
    assert meta["n_retries"] == job_res["n_retries"] >= 1
    assert meta["attempt_history"] == "unrecoverable"
    assert retired is not None and retired >= 0
    assert abs(trial_cost + retired - job_res["cost_usd"]) < 1e-9  # R9c
    assert abs(sum(r["cost"] or 0 for r in rows) - trial_cost) < 1e-9


def psql_meta(p: H.Project) -> dict[str, Any]:
    rows = H.psql(f"select metadata::text from evaluation_runs where project_id='{p.project_id}'")
    return json.loads(rows[0][0]) if rows and rows[0][0] else {}


# ------------------------------------------------------------------ R5
def derive_invalid(fx: F.Fixture) -> Path:
    """DERIVED fixture: Harbor cannot be made to emit an invalid-reward trial on demand. One real
    trial's result.json is edited to an exception class whose policy has_valid_reward=false."""
    dest = H.WORK / "fixtures" / "J5d" / "J5d"
    if dest.exists():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(fx.job_dir, dest)
    target = next(d for d in dest.iterdir() if d.name.startswith("t_inv"))
    r = json.loads((target / "result.json").read_text())
    r["exception_info"] = {"exception_type": "ApiError", "exception_message": "derived: invalid reward",
                           "exception_traceback": "", "occurred_at": r.get("finished_at")}  # fmt: skip
    r["reward_valid"] = False
    (target / "result.json").write_text(json.dumps(r))
    return dest


def test_R5_reward_states(ev: dict) -> None:
    fx = F.j5()
    dj = derive_invalid(fx)
    ev["fixture_provenance"] = {
        "J5": "real Harbor, scripted agent",
        "invalid_reward_trial": "DERIVED: real trial with edited exception_info",
    }
    p = H.new_project("r5")
    r = H.cli(p, "import", str(dj), "--json")
    rows = {x["candidate"]["trial_name"].split("__")[0]: x for x in H.db_results(p)}
    ev["rc"] = r.returncode
    ev["states"] = {
        k: {"status": v["status"], "scores": v["scores"], "errors": v["score_errors"]}
        for k, v in rows.items()
    }
    assert set(rows) == {"t_one", "t_zero", "t_miss", "t_err", "t_inv"}
    one, zero, miss, err, inv = (
        rows["t_one"],
        rows["t_zero"],
        rows["t_miss"],
        rows["t_err"],
        rows["t_inv"],
    )
    assert one["scores"].get("reward") == 1.0  # valid 1
    assert zero["scores"].get("reward") == 0.0  # observed zero
    assert miss["scores"] == {} and miss["status"] == "not_scored"  # missing is not zero
    assert err["status"] == "errored"
    assert inv["scores"].get("reward") is None and inv["score_errors"].get("reward", "").startswith(
        "invalid_reward"
    )
    # independent recomputation of the valid-only mean from Harbor's own trial files
    valid = []
    for d in dj.iterdir():
        f = d / "result.json"
        if d.is_dir() and f.exists():
            t = json.loads(f.read_text())
            vr = (t.get("verifier_result") or {}).get("rewards") or {}
            if t.get("reward_valid") and "reward" in vr:
                valid.append(vr["reward"])
    summ = H.read_run(p, next(iter(rows.values()))["run_id"])
    mean, obs = H._stat(summ["scores"], "reward")
    ev.update(valid_rewards=valid, run_mean=mean, run_observed=obs)
    assert obs == len(valid) and abs(mean - sum(valid) / len(valid)) < 1e-12
    assert r.returncode == 0, "evaluation failures do not make the sync fail"


# ------------------------------------------------------------------ R6
def test_R6_missing_trajectory_and_subagents(ev: dict) -> None:
    fx = F.j6()
    p = H.new_project("r6a")
    import_ok(p, fx.job_dir)
    rows = H.db_results(p)
    ev["no_trajectory"] = [
        {"cost": r["cost"], "scores": r["scores"], "trace": r["trace_id"]} for r in rows
    ]
    assert len(rows) == 2
    for r in rows:
        truth = fx.manifest[r["candidate"]["trial_uuid"]]
        assert r["scores"]["bit"] == truth["bit"], "score kept"
        assert r["cost"] is not None and abs(r["cost"] - truth["cost"]) < 1e-12, (
            "cost kept, not NULL"
        )
        assert r["trace_id"] == H.expected_trace_id(r["candidate"]["trial_uuid"])
        # No model name on the trial: ingest keeps no token columns for such a span, so the
        # recorded usage must still be on the result (documented limit).
        assert r["candidate"]["tokens"]["input"] == 3 * (1000 + truth["i"])
    fs = F.j6s()
    p2 = H.new_project("r6b")
    import_ok(p2, fs.job_dir)
    c = client(p2)
    nested = []
    for row in H.db_results(p2):
        trace = c.get_trace(row["trace_id"])
        spans = trace["spans"]
        ids = {s["span_id"] for s in spans}
        subs = [s for s in spans if "sub" in (s.get("span_name") or s.get("name") or "").lower()]
        nested.append(
            {
                "spans": len(spans),
                "sub_spans": len(subs),
                "parents_resolve": all(
                    (s.get("parent_span_id") in ids) or not s.get("parent_span_id") for s in spans
                ),
            }
        )
    ev["subagents"] = nested
    assert all(x["sub_spans"] >= 1 and x["parents_resolve"] for x in nested)


# ------------------------------------------------------------------ R7
def derive_edited_task(fx: F.Fixture) -> Path:
    """DERIVED fixture: J1 with one task's files changed. Copy of J1 with a new job id and a new
    digest recorded for one task (what Harbor would write after the task directory changed)."""
    dest = H.WORK / "fixtures" / "J7" / "J7"
    if dest.exists():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(fx.job_dir, dest)
    res = json.loads((dest / "result.json").read_text())
    res["id"] = str(uuid.uuid4())
    (dest / "result.json").write_text(json.dumps(res))
    for d in dest.iterdir():
        if d.is_dir() and d.name.startswith("t_hello"):
            for fn in ("result.json", "lock.json"):
                f = d / fn
                if f.exists():
                    f.write_text(
                        f.read_text().replace("sha256:", "sha256:edited", 1)
                        if fn == "lock.json"
                        else f.read_text()
                    )
            r = json.loads((d / "result.json").read_text())
            r["task_checksum"] = "edited-" + str(r.get("task_checksum"))
            (d / "result.json").write_text(json.dumps(r))
    lock = json.loads((dest / "lock.json").read_text())
    for t in lock.get("trials", []):
        if t.get("task", {}).get("name", "").endswith("t_hello"):
            t["task"]["digest"] = "sha256:edited" + str(t["task"].get("digest", ""))[7:]
    (dest / "lock.json").write_text(json.dumps(lock))
    return dest


def test_R7_dataset_versions(ev: dict) -> None:
    fx = F.j1()
    j7 = derive_edited_task(fx)
    ev["fixture_provenance"] = {"J7": "DERIVED: J1 copy with new job id and one edited task digest"}
    p = H.new_project("r7")
    import_ok(p, fx.job_dir)
    run1 = H.read_run(p, H.db_results(p)[0]["run_id"])
    c = client(p)
    ds = run1["dataset_id"]
    v1_cases = c.get_version_cases(run1["dataset_version_id"])
    import_ok(p, j7)
    runs = {
        r[0] for r in H.psql(f"select id from evaluation_runs where project_id='{p.project_id}'")
    }
    versions = c.list_dataset_versions(ds)
    run_ids = sorted(runs)
    pinned = {r[0]: H.read_run(p, r[0])["dataset_version_id"] for r in [(x,) for x in run_ids]}
    v1_after = c.get_version_cases(run1["dataset_version_id"])
    ev.update(
        versions=[v.get("id") or v.get("dataset_version_id") for v in versions],
        runs=run_ids,
        pinned=pinned,
    )
    assert len(runs) == 2 and len(set(pinned.values())) == 2
    assert len(versions) == 2
    assert v1_cases == v1_after, "the first version is never edited in place"


# ------------------------------------------------------------------ R8
def test_R8_traces_before_complete(ev: dict) -> None:
    fx = F.j1()
    p = H.new_project("r8")
    import_ok(p, fx.job_dir)
    c = client(p)
    rows = H.db_results(p)
    got = {r["trace_id"]: trace_summary(c.get_trace(r["trace_id"]))["span_count"] for r in rows}
    expected = {
        b.trace_id: b.span_count for b in (build_trace(t) for t in read_job(fx.job_dir).trials)
    }
    ev["ok_run"] = {"expected": expected, "got": got}
    assert got == expected
    # M2: one trace is never delivered although the ingest call "succeeds"
    p2 = H.new_project("r8m")
    r = H.cli(p2, "import", str(fx.job_dir), "--wait", "12", "--json", mutant="M2")
    run = H.read_run(p2, H.db_results(p2)[0]["run_id"])
    out = first_json(r.stdout)
    ev["M2"] = {"rc": r.returncode, "run_status": run["status"], "sync": out["sync"]}
    assert r.returncode == 1 and run["status"] == "running" and out["sync"]["missing_traces"]


# ------------------------------------------------------------------ R9a / R9b
def cost_readback(p: H.Project, fx: F.Fixture) -> list[dict[str, Any]]:
    c = client(p)
    out = []
    rows = H.db_results(p)
    for r in rows:
        u = r["candidate"]["trial_uuid"]
        truth = fx.manifest[u]
        tr = trace_summary(c.get_trace(r["trace_id"]))
        ch = H.chq(
            "select sum(cost), sum(input_tokens), sum(output_tokens), countIf(cost is not null) from spans FINAL "
            f"where project_id='{p.project_id}' and trace_id='{r['trace_id']}'"
        ).split("\t")
        out.append({"trial": u, "T": truth["cost"], "result_cost": r["cost"], "trace_cost": tr["cost"],
                    "ch_cost": float(ch[0]) if ch[0] not in ("", "\\N") else None,
                    "ch_in": ch[1], "ch_out": ch[2], "spans_with_cost": int(ch[3])})  # fmt: skip
    return out


def wait_costs(p: H.Project, n: int, timeout: float = 60.0) -> None:
    end = time.time() + timeout
    while time.time() < end:
        rows = H.db_results(p)
        if len(rows) == n and all(r["cost"] is not None for r in rows):
            return
        time.sleep(2)


def test_R9a_total_only(ev: dict) -> None:
    fx = F.j8()
    p = H.new_project("r9a")
    import_ok(p, fx.job_dir)
    verify_ok(p, fx.job_dir, ev)
    wait_costs(p, 4)
    rb = cost_readback(p, fx)
    summ = H.decode(H.read_run(p, H.db_results(p)[0]["run_id"]), 4)
    ev.update(readback=rb, summary=summ)
    for x in rb:
        assert abs(x["trace_cost"] - x["T"]) < 1e-9 and abs(x["ch_cost"] - x["T"]) < 1e-9
        assert abs(x["result_cost"] - x["T"]) < 1e-9
    assert summ["cost_mask"] == 0b1111
    for x in rb:  # tokens equal Harbor's trial totals, counted once
        t = fx.manifest[x["trial"]]
        assert int(x["ch_in"]) == 3 * (1000 + t["i"]) and int(x["ch_out"]) == 300


def test_R9b_breakdown_cases(ev: dict) -> None:
    fx = F.j9()
    p = H.new_project("r9b")
    import_ok(p, fx.job_dir)
    wait_costs(p, 4)
    rb = cost_readback(p, fx)
    summ = H.decode(H.read_run(p, H.db_results(p)[0]["run_id"]), 4)
    ev.update(B=rb, B_summary=summ)
    for x in rb:
        assert abs(x["trace_cost"] - x["T"]) < 1e-9 and abs(x["ch_cost"] - x["T"]) < 1e-9
        assert x["spans_with_cost"] == 3, "exactly the 3 LLM steps carry cost; root is an aggregate"
    assert summ["cost_mask"] == 0b1111
    # B': breakdown short of the total -> one residual span, trace cost = T
    fr = F.j9b()
    p2 = H.new_project("r9br")
    import_ok(p2, fr.job_dir)
    wait_costs(p2, 4)
    rb2 = cost_readback(p2, fr)
    ev["B_residual"] = rb2
    for x in rb2:
        assert abs(x["trace_cost"] - x["T"]) < 1e-9 and x["spans_with_cost"] == 4
    # B'': breakdown exceeds the total -> reported, verify exits 2, nothing silently clamped
    fc = F.j9c()
    p3 = H.new_project("r9bc")
    r = H.cli(p3, "import", str(fc.job_dir), "--json")
    v = H.cli(p3, "verify", str(fc.job_dir), "--json")
    wait_costs(p3, 4)
    rb3 = cost_readback(p3, fc)
    ev["B_conflict"] = {
        "import_rc": r.returncode,
        "verify_rc": v.returncode,
        "readback": rb3,
        "verify_out": v.stdout[-1500:],
    }
    assert v.returncode == 2 and "cost_conflict" in v.stdout
    for x in rb3:
        assert x["trace_cost"] > x["T"], "the larger breakdown is kept, not clamped"
    # M3: raw converter output double counts (proves the cost-bit decode can fail)
    p4 = H.new_project("r9bm")
    H.cli(p4, "import", str(fx.job_dir), "--json", mutant="M3")
    wait_costs(p4, 4)
    rb4 = cost_readback(p4, fx)
    ev["M3"] = rb4
    ratios = [x["trace_cost"] / x["T"] for x in rb4]
    assert all(1.9 < r < 2.1 for r in ratios), ratios


# ------------------------------------------------------------------ R10
def test_R10_reused_directory_names(ev: dict) -> None:
    a, b = F.j1(), F.j1p()
    dest = H.WORK / "fixtures" / "J10" / "J10b"
    if not dest.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(b.job_dir, dest)
        names_a = {t.name.split("__")[0]: t.name for t in read_job(a.job_dir).trials}
        for d in sorted(dest.iterdir()):
            if d.is_dir() and (d / "result.json").exists():
                key = d.name.split("__")[0]
                r = json.loads((d / "result.json").read_text())
                r["trial_name"] = names_a[key]
                (d / "result.json").write_text(json.dumps(r))
                d.rename(dest / names_a[key])
    ev["fixture_provenance"] = {
        "J10": "DERIVED: second real run with trial directory names renamed to equal J1's"
    }
    p = H.new_project("r10")
    import_ok(p, a.job_dir)
    import_ok(p, dest)
    rows = H.db_results(p)
    runs = {r["run_id"] for r in rows}
    uuids = {r["candidate"]["trial_uuid"] for r in rows}
    ev.update(results=len(rows), runs=len(runs), distinct_trials=len(uuids))
    assert len(rows) == 6 and len(runs) == 2 and len(uuids) == 6
    assert len({r["trace_id"] for r in rows}) == 6


# ------------------------------------------------------------------ R11
def test_R11_sync_vs_evaluation(ev: dict) -> None:
    fx = F.j1()
    p = H.new_project("r11a")
    r = H.cli(p, "import", str(fx.job_dir), "--stop-after", "results", "--json")
    out = first_json(r.stdout)
    ev["partial"] = {"rc": r.returncode, "sync": out["sync"]}
    assert r.returncode == 1 and out["sync"]["complete"] is False
    fj5 = F.j5()
    p2 = H.new_project("r11b")
    r2 = H.cli(p2, "import", str(derive_invalid(fj5)), "--json")
    o2 = first_json(r2.stdout)
    ev["failed_evaluation_sync_ok"] = {
        "rc": r2.returncode,
        "sync": o2["sync"],
        "evaluation": o2["evaluation"],
    }
    assert r2.returncode == 0 and o2["sync"]["complete"] is True
    assert any(e["status"] for e in o2["evaluation"].values())
    fc = F.j9c()
    p3 = H.new_project("r11c")
    r3 = H.cli(p3, "import", str(fc.job_dir), "--json")
    ev["data_mismatch"] = {"rc": r3.returncode}
    assert r3.returncode == 2 and first_json(r3.stdout)["sync"]["complete"] is True
    # distinct codes
    assert len({1, 0, 2}) == 3


# ------------------------------------------------------------------ R12
def test_R12_no_credentials_leaked(ev: dict) -> None:
    fx = F.j1()
    p = H.new_project("r12")
    r = import_ok(p, fx.job_dir)
    keys = {"traceroot_api_key": p.api_key}
    oa = os.environ.get("TRACEROOT_E2E_OPENAI_KEY")
    if oa:
        keys["openai_key"] = oa
    found: dict[str, list[str]] = {}

    def scan_text(where: str, text: str) -> None:
        for name, val in keys.items():
            if val and val in text:
                found.setdefault(name, []).append(where)

    scan_text("cli stdout", r.stdout), scan_text("cli stderr", r.stderr)
    for root in (p.state_dir, fx.job_dir):
        for f in Path(root).rglob("*"):
            if f.is_file():
                try:
                    scan_text(str(f), f.read_text(errors="ignore"))
                except OSError:
                    pass
    scan_text("postgres results", json.dumps(H.db_results(p), default=str))
    chrows = H.chq(
        f"select concat(coalesce(input,''),coalesce(output,''),coalesce(metadata,''),toString(metadata_map)) from spans where project_id='{p.project_id}'"
    )
    scan_text("clickhouse span payloads", chrows)
    for f in (fx.job_dir).rglob("config.json"):
        assert "TRACEROOT_API_KEY" not in f.read_text(), f"sandbox env names the credential: {f}"
    ev["fingerprint_key"] = H.sh(
        ["bash", "-c", f"printf %s '{p.api_key}' | shasum -a 256 | cut -c1-12"]
    ).stdout.strip()
    ev["scanned"] = [
        "cli output",
        "state dir",
        "job dir (sandbox logs and configs)",
        "postgres results",
        "clickhouse span payloads",
    ]
    ev["found"] = found
    assert not found, f"credential found in: {found}"


# ------------------------------------------------------------------ R9 (real provider)
def test_R9_real_codex_job(ev: dict) -> None:
    """J2: a real Harbor + Codex run (real provider usage and cost), not the scripted agent."""
    job = H.WORK / "fixtures" / "J2" / "jobs" / "J2"
    if not job.exists():
        pytest.skip(
            "J2 not generated. Follow 'Reproduce J2 with Harbor and Codex' in the integration README."
        )
    trial = read_job(job).trials[0]
    p = H.new_project("r9j2")
    r = H.cli(p, "import", str(job), "--json")
    wait_costs(p, 1)
    rows = H.db_results(p)
    row = rows[0]
    ch = H.chq(
        "select sum(cost), sum(input_tokens), sum(output_tokens), count(), toString(sumMap(usage_details)) "
        f"from spans FINAL where project_id='{p.project_id}' and trace_id='{row['trace_id']}'"
    ).split("\t")
    case = first_json(r.stdout)["evaluation"]
    ev.update(rc=r.returncode, harbor_cost=trial.cost_usd, harbor_tokens=[trial.n_input_tokens, trial.n_cache_tokens, trial.n_output_tokens],
              trace_cost=float(ch[0]), ch_in=ch[1], ch_out=ch[2], spans=ch[3], usage_details=ch[4], result_cost=row["cost"], cases=case)  # fmt: skip
    assert r.returncode == 0, r.stdout[-800:]
    # ClickHouse stores cost as Decimal(18,9): equality holds to one unit of the 9th decimal
    assert abs(float(ch[0]) - trial.cost_usd) <= 1.1e-9, "trace total equals Harbor's trial cost"
    assert abs(row["cost"] - trial.cost_usd) <= 1.1e-9
    assert "cache" in ch[4].lower(), "cached tokens are carried"


def test_R3_mutant_M4_skipped_result(ev: dict) -> None:
    fx = F.j3()
    p, r, recs = run_mutant("m4", "M4", fx.job_dir)
    rows = H.db_results(p)
    summ = H.decode(H.read_run(p, rows[0]["run_id"]), 12)
    chk = H.per_trial_check(p, fx.manifest)
    ev.update(
        rc=r.returncode,
        results=len(rows),
        summary=summ,
        skipped=recs,
        per_trial_missing=len(chk["missing"]),
    )
    assert len(rows) == 11 and summ["result_count"] == 11 and summ["bit_mask"] != 0xFFF
    assert len(chk["missing"]) == 1 and r.returncode != 0


# ------------------------------------------------------------------ retired spend: cross-agent and failed attempts
def _run_meta(p: H.Project) -> list[dict[str, Any]]:
    rows = H.psql(
        f"select metadata::text from evaluation_runs where project_id='{p.project_id}' order by create_time"
    )
    return [json.loads(r[0]) for r in rows]


def _trial_cost_sum(job_dir: Path) -> float:
    total = 0.0
    for d in job_dir.iterdir():
        f = d / "result.json"
        if d.is_dir() and f.exists():
            total += (json.loads(f.read_text()).get("agent_result") or {}).get("cost_usd") or 0.0
    return total


def test_R4_failed_attempt_with_measurable_cost(ev: dict) -> None:
    fx = F.j4c()
    stats = json.loads((fx.job_dir / "result.json").read_text())["stats"]
    trials = _trial_cost_sum(fx.job_dir)
    p = H.new_project("r4c")
    import_ok(p, fx.job_dir)
    verify_ok(p, fx.job_dir, ev)
    meta = _run_meta(p)[0]
    ev.update(harbor_job_cost=stats["cost_usd"], trial_costs=trials, metadata_retired=meta["retired_attempt_spend"], n_retries=stats["n_retries"])  # fmt: skip
    assert stats["n_retries"] == 1 and stats["cost_usd"] > trials + 1e-6, (
        "Harbor billed the failed attempt"
    )
    assert abs(meta["retired_attempt_spend"] - (stats["cost_usd"] - trials)) < 1e-12
    assert abs(meta["retired_attempt_spend"] - 0.00005) < 1e-12
    assert abs(trials + meta["retired_attempt_spend"] - stats["cost_usd"]) < 1e-12  # R9c, nonzero
    assert len(H.db_results(p)) == 2, "only final attempts are results"


def test_multi_agent_job_zero_retries_has_no_retired_spend(ev: dict) -> None:
    fx = F.jm()
    stats = json.loads((fx.job_dir / "result.json").read_text())["stats"]
    p = H.new_project("rma")
    import_ok(p, fx.job_dir)
    verify_ok(p, fx.job_dir, ev)
    metas = _run_meta(p)
    ev.update(job_cost=stats["cost_usd"], trial_costs=_trial_cost_sum(fx.job_dir), runs=[{k: m[k] for k in ("job_retired_attempt_spend", "retired_attempt_spend", "job_partition_count")} for m in metas])  # fmt: skip
    assert len(metas) == 2 and stats["n_retries"] == 0
    assert abs(stats["cost_usd"] - _trial_cost_sum(fx.job_dir)) < 1e-12
    for m in metas:
        assert m["job_retired_attempt_spend"] == 0.0, (
            "the other agent's trial cost is not retired spend"
        )
        assert m["retired_attempt_spend"] is None and m["job_partition_count"] == 2


def test_multi_agent_job_with_billed_failed_attempt(ev: dict) -> None:
    fx = F.jmr()
    stats = json.loads((fx.job_dir / "result.json").read_text())["stats"]
    trials = _trial_cost_sum(fx.job_dir)
    p = H.new_project("rmr")
    import_ok(p, fx.job_dir)
    verify_ok(p, fx.job_dir, ev)
    metas = _run_meta(p)
    ev.update(
        job_cost=stats["cost_usd"],
        trial_costs=trials,
        runs=[m["job_retired_attempt_spend"] for m in metas],
    )
    assert len(metas) == 2 and stats["n_retries"] == 1
    for m in metas:  # one job-level number, identical on both runs, never a per-agent guess
        assert abs(m["job_retired_attempt_spend"] - 0.00005) < 1e-12
        assert m["retired_attempt_spend"] is None
    assert abs(trials + metas[0]["job_retired_attempt_spend"] - stats["cost_usd"]) < 1e-12


def test_R9a_priced_model_total_only_counts_once(ev: dict) -> None:
    """A model with a list price must not add a derived price on top of the trial's total."""
    fx = F.j9p()
    p = H.new_project("r9p")
    import_ok(p, fx.job_dir)
    wait_costs(p, 2)
    rb = cost_readback(p, fx)
    ev["readback"] = rb
    for x in rb:
        assert abs(x["trace_cost"] - x["T"]) <= 1.1e-9 and abs(x["ch_cost"] - x["T"]) <= 1.1e-9
        assert abs(x["result_cost"] - x["T"]) <= 1.1e-9
    # M6: without the explicit zero on LLM spans a list price is added on top of the total
    p2 = H.new_project("r9pm")
    H.cli(p2, "import", str(fx.job_dir), "--json", mutant="M6")
    wait_costs(p2, 2)
    bad = cost_readback(p2, fx)
    ev["M6"] = bad
    assert all(x["trace_cost"] > x["T"] * 10 for x in bad), "the mutant must overcount"


# ------------------------------------------------------------------ documented limit: temporary raw duplicates
def test_duplicate_trace_post_only_adds_temporary_raw_rows(ev: dict) -> None:
    """If a trace is accepted twice (the one case the importer cannot rule out, e.g. state lost
    while ingest was pending), raw ClickHouse rows double until a background merge but every
    user-visible number reconciles: trace readback, result cost, run cost, verify."""
    fx = F.j9()
    p = H.new_project("rdup")
    import_ok(p, fx.job_dir)
    wait_costs(p, 4)
    before = cost_readback(p, fx)
    c = client(p)
    for t in read_job(fx.job_dir).trials:
        c.post_traces(build_trace(t).request.SerializeToString())  # a second accepted post
    raw, end = 0, time.time() + 90
    while time.time() < end and raw <= H.ch_span_count(p, final=True):
        time.sleep(2)  # ingest is asynchronous; watch for the duplicate rows to land
        raw = max(raw, H.ch_span_count(p, final=False))
    final = H.ch_span_count(p, final=True)
    after = cost_readback(p, fx)
    summ = H.decode(H.read_run(p, H.db_results(p)[0]["run_id"]), 4)
    ev.update(raw_rows=raw, final_rows=final, before=before, after=after, summary=summ)
    assert raw > final, "the harness really produced raw duplicates"
    assert [x["trace_cost"] for x in after] == [x["trace_cost"] for x in before]
    assert [x["result_cost"] for x in after] == [x["result_cost"] for x in before]
    assert summ["cost_mask"] == 0b1111 and summ["result_count"] == 4
    verify_ok(p, fx.job_dir, ev)
