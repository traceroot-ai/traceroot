from __future__ import annotations

import pytest

from traceroot_harbor.jobdir import read_job
from traceroot_harbor.spans import COST, KIND, _get, build_trace

from .conftest import traj, write_job


def _trial(tmp_path, t):
    return read_job(write_job(tmp_path, [t])).trials[0]


def _spans(built):
    return [s for rs in built.request.resource_spans for ss in rs.scope_spans for s in ss.spans]


def _counted(built):
    """Costs the platform would count: every span's reported cost except aggregates it ignores."""
    out = []
    for s in _spans(built):
        c = _get(s, COST)
        if c is not None and _get(s, "gen_ai.operation.name") != "invoke_agent":
            out.append(c)
    return out


def test_case_a_total_only_counts_once_on_root(tmp_path):
    t = _trial(
        tmp_path,
        {"task": "a", "rewards": {"reward": 1}, "cost": 0.3, "traj": traj([None, None], total=0.3)},
    )
    b = build_trace(t)
    assert b.cost_case == "A" and [c for c in _counted(b) if c != 0.0] == [pytest.approx(0.3)]
    root = next(s for s in _spans(b) if not s.parent_span_id)
    assert _get(root, COST) == pytest.approx(0.3)
    llm = [x for x in _spans(b) if _get(x, KIND) == "LLM"]
    assert llm and all(_get(x, COST) == 0.0 for x in llm)  # no list price on top of the total


def test_case_b_breakdown_strips_root_total(tmp_path):
    t = _trial(
        tmp_path,
        {"task": "a", "rewards": {"reward": 1}, "cost": 0.3, "traj": traj([0.1, 0.2], total=0.3)},
    )
    b = build_trace(t)
    assert b.cost_case == "B"
    assert sum(_counted(b)) == pytest.approx(0.3) and len(_counted(b)) == 2
    root = next(s for s in _spans(b) if not s.parent_span_id)
    assert _get(root, COST) is None and _get(root, "harbor.reported_cost_total") == pytest.approx(
        0.3
    )


def test_unmodified_converter_would_double_count(tmp_path):
    from harbor_atif2otel.convert import convert_trajectory

    rs = convert_trajectory(traj([0.1, 0.2], total=0.3), trace_seed="x")
    costs = [_get(s, COST) for ss in rs.scope_spans for s in ss.spans]
    assert sum(c for c in costs if c is not None) == pytest.approx(0.6)  # the bug we normalize away


def test_short_breakdown_adds_one_residual_span(tmp_path):
    t = _trial(
        tmp_path,
        {"task": "a", "rewards": {"reward": 1}, "cost": 0.5, "traj": traj([0.1, 0.2], total=0.5)},
    )
    b = build_trace(t)
    assert b.cost_case == "B-residual" and sum(_counted(b)) == pytest.approx(0.5)


def test_excess_breakdown_is_reported_not_hidden(tmp_path):
    t = _trial(
        tmp_path,
        {"task": "a", "rewards": {"reward": 1}, "cost": 0.2, "traj": traj([0.2, 0.2], total=0.2)},
    )
    b = build_trace(t)
    assert b.cost_case == "B-conflict" and any("cost_conflict" in w for w in b.warnings)


def test_missing_trajectory_keeps_cost_and_result(tmp_path):
    t = _trial(tmp_path, {"task": "a", "rewards": {"reward": 1}, "cost": 0.4})
    b = build_trace(t)
    assert b.cost_case == "fallback" and _counted(b) == [pytest.approx(0.4)] and b.span_count == 1


def test_trace_id_and_times_are_deterministic(tmp_path):
    t = _trial(tmp_path, {"task": "a", "rewards": {"reward": 1}, "cost": 0.4, "uuid": "fixed"})
    a, b = build_trace(t), build_trace(t)
    assert a.request.SerializeToString() == b.request.SerializeToString()
    assert a.trace_id == b.trace_id and a.trace_id == build_trace(t).trace_id
    assert all(s.start_time_unix_nano > 0 for s in _spans(a))


def test_errored_trial_marks_root_error(tmp_path):
    t = _trial(tmp_path, {"task": "a", "exc": "ApiError", "cost": 0.1})
    root = next(s for s in _spans(build_trace(t)) if not s.parent_span_id)
    assert root.status.code == 2 and _get(root, KIND) == "AGENT"


def test_root_span_covers_the_harbor_trial_window(tmp_path):
    t = _trial(
        tmp_path,
        {"task": "a", "rewards": {"reward": 1}, "cost": 0.3, "traj": traj([0.1, 0.2], 0.3)},
    )
    root = next(s for s in _spans(build_trace(t)) if not s.parent_span_id)
    assert root.start_time_unix_nano == int(t.started_at.timestamp() * 1e9)
    assert root.end_time_unix_nano == int(t.finished_at.timestamp() * 1e9)


def test_partly_costed_breakdown_pins_unpriced_steps_to_zero(tmp_path):
    t = _trial(
        tmp_path,
        {"task": "a", "rewards": {"reward": 1}, "cost": 0.3, "traj": traj([0.1, None], 0.3)},
    )
    b = build_trace(t)
    assert sum(_counted(b)) == pytest.approx(0.3)  # 0.1 + 0 + residual 0.2
    llm = [x for x in _spans(b) if _get(x, KIND) == "LLM"]
    assert [_get(x, COST) for x in llm if _get(x, COST) is not None].count(0.0) >= 1
