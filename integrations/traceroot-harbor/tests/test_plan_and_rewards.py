from __future__ import annotations

from traceroot_harbor.jobdir import read_job
from traceroot_harbor.plan import build_plan
from traceroot_harbor.rewards import ERRORED, INVALID, MISSING, VALID, classify

from .conftest import write_job


def _plan(tmp_path, trials, **kw):
    return build_plan(read_job(write_job(tmp_path, trials, **kw)))


def test_plan_is_byte_stable_and_ignores_directory_names(tmp_path):
    trials = [
        {"task": "a", "rewards": {"reward": 1}, "uuid": "u1"},
        {"task": "b", "rewards": {"reward": 0}, "uuid": "u2"},
    ]
    one = _plan(tmp_path / "x", trials).to_json()
    two = _plan(tmp_path / "y", trials).to_json()
    assert one == two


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
    assert part.metadata["retired_attempt_spend"] == 0.75
    assert part.metadata["attempt_history"] == "unrecoverable"


def test_classify_uses_harbor_reward_valid(tmp_path):
    job = read_job(write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}, "valid": False}]))
    assert classify(job.trials[0]) == INVALID
