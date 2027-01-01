"""Regression tests for the aggregate trace-filter SQL and retention guards.

The aggregate tier lowers ``cost``, ``total_tokens``, ``duration_ms`` and ``errors``
into ONE ``GROUP BY trace_id HAVING ...`` semi-join. The grouped SELECT may project
only ``trace_id`` — projecting the unaggregated source columns next to a GROUP BY is
rejected by ClickHouse ("Column cost is not under aggregate function and not in
GROUP BY"). The inner, deduplicated relation still projects those columns so the
HAVING aggregates can read them.

The same module also pins the end-keyed retention guard on trace-level filter
predicates: a restricted reader can see an old trace row only because a newer span
completed in the window, and must not match against that row's pre-cutoff fields.
"""

from datetime import datetime

import pytest

from rest.services.alert_window import ALERT_SPAN_WINDOW, MAX_ALERT_SPAN_LOOKBACK
from rest.services.filters.translate import Predicate, build_conditions

AGGREGATE_CASES = [
    ("cost", 1.0),
    ("total_tokens", 5),
    ("duration_ms", 1000),
    ("errors", 1),
]

_SOURCE_COLUMNS = {
    "cost": "cost",
    "total_tokens": "total_tokens",
    "duration_ms": "span_start_time",
    "errors": "status",
}


def _params(basis: str) -> dict:
    params = {
        "project_id": "p1",
        "start_after": datetime(2026, 6, 1),
        "end_before": datetime(2026, 6, 2),
    }
    if basis == "span_end":
        params[ALERT_SPAN_WINDOW] = "span_end"
        params["scan_start_time"] = params["start_after"] - MAX_ALERT_SPAN_LOOKBACK
    return params


def _condition(field: str, value, basis: str, params: dict) -> str:
    conditions = build_conditions([Predicate(field=field, op="gte", value=value)], params)
    assert len(conditions) == 1
    return conditions[0]


@pytest.mark.parametrize("field,value", AGGREGATE_CASES)
@pytest.mark.parametrize("basis", ["span_start", "span_end"])
def test_grouped_layer_projects_only_trace_id(field, value, basis):
    """The GROUP BY layer must not select unaggregated value columns, in either basis."""
    params = _params(basis)
    condition = _condition(field, value, basis, params)

    # The middle SELECT is the one carrying GROUP BY. Its projection is exactly
    # trace_id; the value column only appears in the inner relation and HAVING.
    # The old, broken SQL emitted "SELECT trace_id, <value cols> FROM (...) GROUP BY".
    assert "SELECT trace_id, " not in condition
    grouped = condition[: condition.index("GROUP BY trace_id")]
    assert grouped.rstrip().endswith(")")
    assert "SELECT trace_id FROM (" in grouped


@pytest.mark.parametrize("field,value", AGGREGATE_CASES)
@pytest.mark.parametrize("basis", ["span_start", "span_end"])
def test_inner_relation_still_exposes_the_value_column(field, value, basis):
    """HAVING reads the value from the deduped inner relation, not the grouped layer."""
    params = _params(basis)
    condition = _condition(field, value, basis, params)

    assert "GROUP BY trace_id HAVING" in condition
    assert _SOURCE_COLUMNS[field] in condition.split("GROUP BY trace_id")[0]
    assert "LIMIT 1 BY project_id, trace_id, span_id" in condition
    assert condition.index("LIMIT 1 BY project_id, trace_id, span_id") < condition.index(
        "GROUP BY trace_id"
    )


@pytest.mark.parametrize("field,value", AGGREGATE_CASES)
def test_aggregate_filters_are_tenant_scoped_in_both_bases(field, value):
    for basis in ("span_start", "span_end"):
        params = _params(basis)
        condition = _condition(field, value, basis, params)
        assert "project_id = {project_id:String}" in condition
        assert "FROM spans" in condition


def test_multiple_aggregate_predicates_share_one_grouped_layer():
    """Cost, tokens, duration and errors merge into a single HAVING semi-join."""
    params = _params("span_start")
    conditions = build_conditions(
        [
            Predicate(field="cost", op="gte", value=1.0),
            Predicate(field="total_tokens", op="gte", value=5),
            Predicate(field="duration_ms", op="gte", value=1000),
            Predicate(field="errors", op="gte", value=1),
        ],
        params,
    )
    assert len(conditions) == 1
    assert conditions[0].count("GROUP BY trace_id") == 1
    assert "SELECT trace_id FROM (" in conditions[0]
    assert "SELECT trace_id, " not in conditions[0]


def test_end_keyed_aggregate_scan_is_bounded_by_the_capped_floor():
    params = _params("span_end")
    condition = _condition("cost", 1.0, "span_end", params)
    assert "span_start_time >= {scan_start_time:DateTime64(3)}" in condition
    assert "span_end_time >= {start_after:DateTime64(3)}" in condition
    assert "span_end_time < {end_before:DateTime64(3)}" in condition


# --- retention guard on trace-level predicates -----------------------------


_GUARD = "t.trace_start_time >= {retention_cutoff:DateTime64(3)}"


@pytest.mark.parametrize(
    "predicate",
    [
        Predicate(field="metadata", op="eq", value="acme", key="tenant_id"),
        Predicate(field="trace_id", op="eq", value="t-old"),
        # Signal membership is derived from trace content too: a restricted
        # reader must not match a pre-cutoff trace on it.
        Predicate(field="signal_id", op="eq", value="sig-old"),
    ],
)
def test_trace_level_predicates_carry_the_retention_guard(predicate):
    """A pre-cutoff trace can qualify through a newer span, but its old fields must
    not be matchable by a restricted reader. Span-level predicates are excluded
    from this guard: their scan is already capped at the cutoff."""
    params = _params("span_end")
    condition = build_conditions([predicate], params, trace_retention_guard=_GUARD)[0]
    assert _GUARD in condition

    # The guard only applies to trace-level arms; span scans are still free to
    # qualify an old trace through its in-window spans.
    if predicate.field == "signal_id":
        # Signal's semi-join is trace-level: the guard is outside the IN's parens.
        assert condition.endswith(f"AND ({_GUARD})")
    elif "t.trace_id IN (" in condition:  # keyed metadata's span arm
        span_scan = condition.split("t.trace_id IN (")[1]
        assert _GUARD not in span_scan
    else:  # inline trace field
        assert condition.count(_GUARD) == 1


@pytest.mark.parametrize(
    "predicate",
    [
        Predicate(field="metadata", op="eq", value="acme", key="tenant_id"),
        Predicate(field="trace_id", op="eq", value="t-old"),
        Predicate(field="signal_id", op="eq", value="sig-old"),
    ],
)
def test_unguarded_predicates_are_unchanged(predicate):
    """Start-keyed dashboards and unrestricted end-keyed readers keep the exact
    same lowering as before this guard existed."""
    params = _params("span_start")
    condition = build_conditions([predicate], params)[0]
    assert "retention_cutoff" not in condition
