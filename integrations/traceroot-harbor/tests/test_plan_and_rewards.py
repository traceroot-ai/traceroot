from __future__ import annotations

import json

import pytest

from traceroot_harbor.jobdir import read_job
from traceroot_harbor.plan import build_plan
from traceroot_harbor.rewards import ERRORED, INVALID, MISSING, VALID, classify

from .conftest import write_job


def _plan(tmp_path, trials, **kw):
    return build_plan(read_job(write_job(tmp_path, trials, **kw)))


def test_plan_ignores_job_and_trial_directory_names(tmp_path):
    trials = [{"task": "a", "rewards": {"reward": 1}, "uuid": "u1"},
              {"task": "b", "rewards": {"reward": 0}, "uuid": "u2"}]  # fmt: skip
    one = _plan(tmp_path / "x", trials).to_json()
    renamed = [{**t, "dirname": f"renamed_{i}"} for i, t in enumerate(trials)]
    root = write_job(tmp_path / "y", renamed, dir_prefix="z")
    assert {d.name for d in root.iterdir() if d.is_dir()} == {"zrenamed_0", "zrenamed_1"}
    assert build_plan(read_job(root)).to_json() == one


def test_repeated_samples_get_distinct_uuid_derived_keys_stable_under_resume(tmp_path):
    base = [{"task": "a", "rewards": {"reward": 1}, "uuid": f"u{i}"} for i in range(3)]
    keys3 = {
        t.trial.uuid: t.result_key
        for t in _plan(tmp_path / "p", base, n_samples=3).partitions[0].trials
    }
    assert len(set(keys3.values())) == 3 and all("~" in k for k in keys3.values())
    more = base + [{"task": "a", "rewards": {"reward": 1}, "uuid": "u9"}]
    keys4 = {
        t.trial.uuid: t.result_key
        for t in _plan(tmp_path / "q", more, n_samples=3).partitions[0].trials
    }
    assert all(keys4[u] == k for u, k in keys3.items())  # existing keys never shift


def test_single_sample_uses_plain_case_id(tmp_path):
    p = _plan(tmp_path, [{"task": "a", "rewards": {"reward": 1}}]).partitions[0]
    assert p.trials[0].result_key == p.trials[0].case_id and "~" not in p.trials[0].result_key


def test_reward_states_and_valid_only_denominator(tmp_path):
    trials = [
        {"task": "a", "rewards": {"reward": 0}},
        {"task": "b", "rewards": {"reward": 1}},
        {"task": "c", "rewards": {"reward": 1}, "valid": False, "exc": "ApiError"},
        {"task": "d"},
        {"task": "e", "exc": "VerifierTimeoutError"},
    ]
    part = _plan(tmp_path, trials).partitions[0]
    states = sorted(t.state for t in part.trials)
    assert states == sorted([VALID, VALID, INVALID, MISSING, ERRORED])
    assert part.expected["reward_valid_mean"]["reward"] == 0.5  # not 2/3
    assert part.expected["reward_valid_count"]["reward"] == 2


def test_missing_is_never_zero(tmp_path):
    part = _plan(tmp_path, [{"task": "a"}]).partitions[0]
    t = part.trials[0]
    assert t.state == MISSING and t.scores == [] and t.status == "not_scored"


def test_invalid_reward_has_no_numeric_value(tmp_path):
    part = _plan(
        tmp_path, [{"task": "c", "rewards": {"reward": 1}, "valid": False, "exc": "ApiError"}]
    ).partitions[0]
    score = part.trials[0].scores[0]
    assert "numeric_value" not in score and score["error"].startswith("invalid_reward")


def test_retired_spend_is_job_cost_minus_trial_costs(tmp_path):
    part = _plan(
        tmp_path, [{"task": "a", "rewards": {"reward": 1}, "cost": 0.25}], n_retries=2, job_cost=1.0
    ).partitions[0]
    assert part.metadata["job_retired_attempt_spend"] == 0.75
    assert part.metadata["retired_attempt_spend"] == 0.75
    assert part.metadata["attempt_history"] == "unrecoverable"


@pytest.mark.parametrize(
    ("count_field", "warning"),
    [
        ({}, "Missing n_completed_trials"),
        ({"n_completed_trials": None}, "Invalid n_completed_trials"),
        ({"n_completed_trials": "1"}, "Invalid n_completed_trials"),
        ({"n_completed_trials": 1.0}, "Invalid n_completed_trials"),
        ({"n_completed_trials": True}, "Invalid n_completed_trials"),
        ({"n_completed_trials": -1}, "Invalid n_completed_trials"),
        ({"n_completed_trials": 0}, "Trial count mismatch"),
    ],
)
def test_unverified_completed_count_leaves_retired_spend_unknown(tmp_path, count_field, warning):
    job = read_job(write_job(tmp_path, [{"task": "a", "cost": 0.25}], job_cost=1.0))
    job.stats.pop("n_completed_trials")
    job.stats.update(count_field)

    plan = build_plan(job)

    assert any(warning in item and "spend is unknown" in item for item in plan.warnings)
    assert plan.partitions[0].metadata["job_retired_attempt_spend"] is None
    assert plan.partitions[0].metadata["retired_attempt_spend"] is None


def test_missing_completed_trial_result_leaves_retired_spend_unknown(tmp_path):
    root = write_job(
        tmp_path, [{"task": "a", "cost": 1.0}, {"task": "b", "cost": 4.0}], job_cost=5.0
    )
    result_path = root / "result.json"
    result = json.loads(result_path.read_text())
    result["stats"]["n_completed_trials"] = 2
    result_path.write_text(json.dumps(result))
    (root / "b__1" / "result.json").unlink()

    plan = build_plan(read_job(root))

    assert any("1 readable trial results out of 2 completed trials" in w for w in plan.warnings)
    assert plan.partitions[0].metadata["job_retired_attempt_spend"] is None
    assert plan.partitions[0].metadata["retired_attempt_spend"] is None


def test_classify_uses_harbor_reward_valid(tmp_path):
    job = read_job(write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}, "valid": False}]))
    assert classify(job.trials[0]) == INVALID


# ---- review fixes: each test names the behaviour it protects ---------------------------------
def test_redact_masks_nested_values_under_credential_keys():
    from traceroot_harbor.plan import REDACTED, redact

    cfg = {
        "api_key": {"value": "PLACEHOLDER-1"},
        "auth_token": ["PLACEHOLDER-2"],
        "env": {"service_password": "PLACEHOLDER-3", "mode": "fast"},
        "headers": [{"Authorization": "PLACEHOLDER-4"}],
    }
    out = redact(cfg)
    assert out["api_key"] == REDACTED and out["auth_token"] == REDACTED
    assert out["env"] == {"service_password": REDACTED, "mode": "fast"}
    assert out["headers"] == [{"Authorization": REDACTED}]
    assert "PLACEHOLDER" not in json.dumps(out)


def test_redact_counter_exemption_is_by_whole_word_and_numeric_only():
    from traceroot_harbor.plan import REDACTED, redact

    out = redact(
        {
            "max_tokens": 4096,
            "account_api_key": "PLACEHOLDER",
            "admin_password": "PLACEHOLDER",
            "terminal_token": "PLACEHOLDER",
            "max_token_secret": "PLACEHOLDER",
        }
    )
    assert out["max_tokens"] == 4096
    assert all(out[k] == REDACTED for k in out if k != "max_tokens")


def test_secret_in_agent_config_never_reaches_plan_output_or_metadata(tmp_path):
    job = read_job(write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}}]))
    job.trials[0].agent_config = {"credentials": {"token": "PLACEHOLDER-SECRET"}}
    plan = build_plan(job)
    assert "PLACEHOLDER-SECRET" not in plan.to_json()
    assert "PLACEHOLDER-SECRET" not in json.dumps(plan.partitions[0].metadata)


def _two_agent_job(tmp_path, *, retired_extra: float):
    """Two agents on one job; job cost = trial costs + retired_extra."""
    trials = [
        {"task": "a", "rewards": {"reward": 1}, "cost": 0.10, "agent": "alpha"},
        {"task": "b", "rewards": {"reward": 1}, "cost": 0.30, "agent": "beta"},
    ]
    return read_job(write_job(tmp_path, trials, job_cost=0.40 + retired_extra))


def test_multi_agent_job_with_zero_retries_reports_zero_retired_spend(tmp_path):
    plan = build_plan(_two_agent_job(tmp_path, retired_extra=0.0))
    assert len(plan.partitions) == 2
    for part in plan.partitions:
        assert part.metadata["job_retired_attempt_spend"] == 0.0  # not the other agent's cost
        assert part.metadata["retired_attempt_spend"] is None  # not attributable to one run


def test_multi_agent_job_with_a_failed_attempt_reports_the_job_level_spend(tmp_path):
    plan = build_plan(_two_agent_job(tmp_path, retired_extra=0.05))
    spend = {p.metadata["job_retired_attempt_spend"] for p in plan.partitions}
    assert len(spend) == 1 and abs(spend.pop() - 0.05) < 1e-12


def test_single_agent_job_with_a_failed_attempt_attributes_the_spend_to_its_run(tmp_path):
    trials = [{"task": "a", "rewards": {"reward": 1}, "cost": 0.25}]
    plan = build_plan(read_job(write_job(tmp_path, trials, n_retries=1, job_cost=0.40)))
    assert abs(plan.partitions[0].metadata["retired_attempt_spend"] - 0.15) < 1e-12


def test_unobserved_scorer_has_no_expected_mean(tmp_path):
    trials = [{"task": "a", "rewards": {"reward": 1}, "valid": False, "exc": "ApiError"}]
    part = _plan(tmp_path, trials).partitions[0]
    assert part.expected["reward_valid_mean"]["reward"] is None
    assert part.expected["reward_valid_count"]["reward"] == 0


def test_non_numeric_rewards_are_invalid_not_missing(tmp_path):
    trials = [{"task": "a", "rewards": {"reward": "oops"}}, {"task": "b", "rewards": {"reward": 1}}]
    part = _plan(tmp_path, trials).partitions[0]
    by_task = {t.trial.task_name: t for t in part.trials}
    assert by_task["x/a"].state == INVALID and by_task["x/a"].status == "errored"
    assert by_task["x/a"].scores[0]["error"].startswith("invalid_reward")


def test_all_non_numeric_rewards_keep_their_scorer_names(tmp_path):
    part = _plan(
        tmp_path, [{"task": "a", "rewards": {"reward": "oops", "other": None}}]
    ).partitions[0]
    assert part.scorer_names == ["other", "reward"]
    rows = part.trials[0].scores
    assert sorted(r["scorer_name"] for r in rows) == ["other", "reward"]
    assert all(r["error"].startswith("invalid_reward") and "numeric_value" not in r for r in rows)


def test_errored_trial_only_gets_rows_for_declared_scorers(tmp_path):
    part = _plan(tmp_path, [{"task": "a", "exc": "VerifierTimeoutError"}]).partitions[0]
    assert part.scorer_names == [] and part.trials[0].scores == []


def test_missing_reward_keeps_the_recorded_reason(tmp_path):
    part = _plan(tmp_path, [{"task": "a", "exc": "RewardFileNotFoundError"}]).partitions[0]
    t = part.trials[0]
    assert t.state == MISSING and t.scores == [] and "RewardFileNotFoundError" in t.task_error


def test_trial_warnings_and_skipped_directories_reach_the_plan(tmp_path):
    root = write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}}])
    (root / "broken__x").mkdir()
    (root / "broken__x" / "result.json").write_text('{"task_name": "x/b"}')
    (root / "empty__y").mkdir()
    plan = build_plan(read_job(root))
    text = " ".join(plan.warnings)
    assert "broken__x" in text and "empty__y" in text
    assert json.loads(plan.to_json())["warnings"] == plan.warnings


@pytest.mark.parametrize(
    "mutate",
    [
        lambda r: r.update(agent_info=[]),
        lambda r: r.update(agent_info={"model_info": "gpt"}),
        lambda r: r.update(verifier_result="x"),
        lambda r: r.update(config=[]),
        lambda r: r.update(agent_result={"cost_usd": float("nan"), "n_input_tokens": 1e999}),
    ],
)
def test_schema_drift_in_a_trial_is_tolerated(tmp_path, mutate):
    root = write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}}])
    f = next(root.glob("a__0/result.json"))
    raw = json.loads(f.read_text())
    mutate(raw)
    f.write_text(json.dumps(raw))  # json.dumps writes NaN / Infinity literals
    job = read_job(root)
    assert len(job.trials) == 1 and job.trials[0].cost_usd is None


def test_wrong_top_level_json_shapes_do_not_crash(tmp_path):
    root = write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}}])
    (root / "lock.json").write_text("[]")
    (root / "config.json").write_text("[]")
    (root / "a__0" / "lock.json").write_text("[]")
    job = read_job(root)
    assert job.lock is None and job.config == {} and job.trials[0].task_lock is None


def test_scalar_lock_trials_list_is_ignored(tmp_path):
    root = write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}}])
    (root / "lock.json").write_text('{"trials": "abc"}')
    assert read_job(root).trials[0].task_lock is None


def test_lockless_task_revisions_are_different_cases(tmp_path):
    a = _plan(tmp_path / "a", [{"task": "t", "rewards": {"reward": 1}}])
    root = write_job(tmp_path / "b", [{"task": "t", "rewards": {"reward": 1}}])
    f = root / "t__0" / "result.json"
    raw = json.loads(f.read_text())
    raw["task_checksum"] = "other"
    f.write_text(json.dumps(raw))
    (root / "lock.json").unlink()
    (root / "t__0" / "lock.json").unlink(missing_ok=True)
    b = build_plan(read_job(root))
    assert a.partitions[0].trials[0].case_id != b.partitions[0].trials[0].case_id


def test_different_agent_config_or_dataset_version_never_share_a_run(tmp_path):
    root = write_job(
        tmp_path,
        [{"task": "a", "rewards": {"reward": 1}}, {"task": "b", "rewards": {"reward": 1}}],
    )
    for name, cfg in (("a__0", {"agent": {"name": "a", "kwargs": {"effort": "low"}}}),
                      ("b__1", {"agent": {"name": "a", "kwargs": {"effort": "high"}}})):  # fmt: skip
        f = root / name / "result.json"
        raw = json.loads(f.read_text())
        raw["config"] = cfg
        f.write_text(json.dumps(raw))
    assert len(build_plan(read_job(root)).partitions) == 2
    root2 = write_job(tmp_path / "v", [{"task": "a", "rewards": {"reward": 1}, "source": "ds@1"},
                                       {"task": "b", "rewards": {"reward": 1}, "source": "ds@2"}])  # fmt: skip
    assert len(build_plan(read_job(root2)).partitions) == 2


def test_non_utf8_instruction_does_not_fail_the_plan(tmp_path):
    root = write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}}])
    task_dir = tmp_path / "taskdir"
    task_dir.mkdir()
    (task_dir / "instruction.md").write_bytes(b"\xff\xfe broken")
    lock = json.loads((root / "lock.json").read_text())
    lock["trials"][0]["task"]["path"] = str(task_dir)
    (root / "lock.json").write_text(json.dumps(lock))
    (root / "a__0" / "lock.json").unlink(missing_ok=True)
    assert build_plan(read_job(root)).partitions[0].cases


def _case_input(tmp_path, place):
    root = write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}}])
    task_dir = tmp_path / "taskdir"
    task_dir.mkdir()
    place(task_dir)
    own = {"task": {"name": "x/a", "type": "local", "path": str(task_dir)}}
    (root / "a__0" / "lock.json").write_text(json.dumps(own))
    return next(iter(build_plan(read_job(root)).partitions[0].cases.values()))["input"]


def test_plain_instruction_file_is_read(tmp_path):
    assert _case_input(tmp_path, lambda d: (d / "instruction.md").write_text("do it")) == "do it"


def test_symlinked_instruction_file_is_not_followed(tmp_path):
    outside = tmp_path / "outside.txt"
    outside.write_text("PLACEHOLDER-OUTSIDE-CONTENT")

    def place(d):
        (d / "instruction.md").symlink_to(outside)

    assert "PLACEHOLDER" not in _case_input(tmp_path, place)


def test_instruction_reached_through_a_symlinked_directory_is_not_followed(tmp_path):
    real = tmp_path / "real"
    real.mkdir()
    (real / "instruction.md").write_text("PLACEHOLDER-OUTSIDE-CONTENT")

    def place(d):
        d.rmdir()
        d.symlink_to(real, target_is_directory=True)

    assert "PLACEHOLDER" not in _case_input(tmp_path, place)
