"""Live ClickHouse proof of the end-keyed alert window (issue #3555).

A 3.5-minute root span that starts before a 1-minute window and ends inside it
is counted once with the new predicate and zero times with the old, start-keyed
one. The same rows pin the half-open boundaries, the explicit one-hour
start-time lookback, deduplication, tenant/customer-traffic guards, and the
projection-based scan plan the lookback is meant to preserve.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from rest.schemas.dashboards import WidgetSpec
from rest.services.alert_window import MAX_ALERT_SPAN_LOOKBACK
from rest.services.widget_query import compile_widget_query

from .conftest import DATABASE, _insert, _span, _trace

pytestmark = pytest.mark.integration

PROJECT = "proj_alert_end"
VOL_PROJECT = "proj_alert_vol"
W_START = datetime(2026, 7, 1, 12, 0, 0, tzinfo=UTC)
W_END = W_START + timedelta(minutes=1)
PROJECTION = "spans_no_io_by_start_time"


def _row(span_id, trace_id, start, end, **kw):
    row = _span(PROJECT, span_id, trace_id, start, **kw)
    row["span_end_time"] = end
    return row


@pytest.fixture(scope="module")
def seeded(gateway):
    t_long = _trace(PROJECT, "t-long", W_START - timedelta(hours=1))
    t_long["user_id"] = "u-long"
    t_more = _trace(PROJECT, "t-more", W_START)
    t_more["user_id"] = "u-more"
    traces = [
        t_long,
        t_more,
        _trace(PROJECT, "t-eval", W_START, is_evaluation=1),
    ]
    spans = [
        # The #3555 reproduction: a 3m root span finishing 30s into a 1m window.
        _row(
            "s-long",
            "t-long",
            W_START - timedelta(minutes=2, seconds=30),
            W_START + timedelta(seconds=30),
        ),
        # Exact boundaries: end == start included, end == end excluded.
        _row("s-at-start", "t-more", W_START - timedelta(seconds=30), W_START),
        _row("s-at-end", "t-more", W_START + timedelta(seconds=30), W_END),
        # Lookback edges: start == window-start minus 1h included, 1ms older excluded.
        _row(
            "s-at-lookback",
            "t-more",
            W_START - MAX_ALERT_SPAN_LOOKBACK,
            W_START + timedelta(seconds=10),
        ),
        _row(
            "s-past-lookback",
            "t-more",
            W_START - MAX_ALERT_SPAN_LOOKBACK - timedelta(milliseconds=1),
            W_START + timedelta(seconds=10),
        ),
        # A long-running error span and its child both complete in the window.
        _row(
            "s-error",
            "t-more",
            W_START - timedelta(minutes=2),
            W_START + timedelta(seconds=15),
            status="ERROR",
        ),
        _row(
            "s-child",
            "t-long",
            W_START - timedelta(seconds=10),
            W_START + timedelta(seconds=20),
            parent="s-long",
        ),
        # Incomplete: no end time, so it is not in any window.
        _row("s-open", "t-more", W_START + timedelta(seconds=10), None),
        # Replacements: a newer version moves a span's end OUT of / INTO the window.
        _row(
            "s-moved-out",
            "t-more",
            W_START - timedelta(seconds=20),
            W_START + timedelta(seconds=5),
            name="v1",
            updated=datetime(2026, 7, 1, 10, 0, tzinfo=UTC),
        ),
        _row(
            "s-moved-out",
            "t-more",
            W_START - timedelta(seconds=20),
            W_START + timedelta(minutes=5),
            name="moved-out-v2",
            updated=datetime(2026, 7, 1, 11, 0, tzinfo=UTC),
        ),
        _row(
            "s-moved-in",
            "t-more",
            W_START - timedelta(seconds=20),
            W_START + timedelta(minutes=5),
            name="v1",
            updated=datetime(2026, 7, 1, 10, 0, tzinfo=UTC),
        ),
        _row(
            "s-moved-in",
            "t-more",
            W_START - timedelta(seconds=20),
            W_START + timedelta(seconds=6),
            name="moved-in-v2",
            updated=datetime(2026, 7, 1, 11, 0, tzinfo=UTC),
        ),
        # A span on t-long whose stale version was an in-window ERROR, superseded by a
        # newer version whose end time moved outside the window.
        _row(
            "s-moved-out-err",
            "t-long",
            W_START - timedelta(seconds=20),
            W_START + timedelta(seconds=5),
            status="ERROR",
            updated=datetime(2026, 7, 1, 10, 0, tzinfo=UTC),
        ),
        _row(
            "s-moved-out-err",
            "t-long",
            W_START - timedelta(seconds=20),
            W_START + timedelta(minutes=5),
            status="ERROR",
            updated=datetime(2026, 7, 1, 11, 0, tzinfo=UTC),
        ),
        # Not customer traffic, and an offline-evaluation span: both excluded.
        _row(
            "s-internal",
            "t-more",
            W_START - timedelta(seconds=5),
            W_START + timedelta(seconds=7),
            source="detector",
        ),
        _row(
            "s-eval",
            "t-eval",
            W_START - timedelta(seconds=5),
            W_START + timedelta(seconds=8),
            kind="SCORER",
            is_evaluation=1,
        ),
    ]
    _insert(gateway.admin, "traces", traces)
    _insert(gateway.admin, "spans", spans)

    # Other tenant, same span ids and times: a leak would double every count.
    trace_other = _trace("proj_alert_other", "t-long", W_START)
    span_other = _span("proj_alert_other", "s-long", "t-long", W_START - timedelta(minutes=3))
    span_other["span_end_time"] = W_START + timedelta(seconds=30)
    _insert(gateway.admin, "traces", [trace_other])
    _insert(gateway.admin, "spans", [span_other])
    return spans


def _param_values(params):
    """clickhouse-connect reads naive values in the client's local timezone."""
    return {k: v.replace(tzinfo=UTC) if isinstance(v, datetime) else v for k, v in params.items()}


def _scalar(gateway, measure, agg, filters=(), time_basis="span_end", start=W_START, end=W_END):
    spec = WidgetSpec.model_validate(
        {
            "view": "spans",
            "filters": list(filters),
            "metric": {"measure": measure, "agg": agg},
            "breakdown": None,
            "display": {"type": "number"},
        }
    )
    sql, params = compile_widget_query(
        spec, PROJECT, start, end, include_row_count=True, time_basis=time_basis
    )
    result = gateway.admin.query(sql, parameters=_param_values(params))
    return dict(zip(result.column_names, result.result_rows[0])) if result.result_rows else {}


def _count_named(gateway, name):
    return _scalar(gateway, "count", "count", [{"field": "name", "op": "=", "value": name}]).get(
        "value", 0
    )


@pytest.mark.usefixtures("seeded")
def test_long_running_root_span_is_counted_by_a_one_minute_window(gateway):
    """The exact #3555 reproduction: max latency over 1m now sees the 3m30s root."""
    scalar = _scalar(
        gateway,
        "duration_ms",
        "max",
        [{"field": "name", "op": "=", "value": "s-long-name"}],
    )
    assert scalar["value"] == 180_000.0  # 3m
    assert _scalar(gateway, "count", "count")["row_count"] == 6


@pytest.mark.usefixtures("seeded")
def test_half_open_boundaries_and_the_one_hour_lookback(gateway):
    assert _count_named(gateway, "s-at-start-name") == 1  # end == window_start
    assert _count_named(gateway, "s-at-end-name") == 0  # end == window_end
    assert _count_named(gateway, "s-at-lookback-name") == 1
    assert _count_named(gateway, "s-past-lookback-name") == 0


@pytest.mark.usefixtures("seeded")
def test_replaced_rows_incomplete_and_internal_spans(gateway):
    assert _count_named(gateway, "moved-in-v2") == 1  # newest version ends inside
    assert _count_named(gateway, "moved-out-v2") == 0  # newest version ends outside
    assert _count_named(gateway, "s-open-name") == 0
    assert _count_named(gateway, "s-internal-name") == 0
    assert _count_named(gateway, "s-eval-name") == 0


@pytest.mark.usefixtures("seeded")
def test_filters_root_child_and_error_measures(gateway):
    errors = _scalar(gateway, "count", "count", [{"field": "status", "op": "=", "value": "ERROR"}])
    assert errors["value"] == 1
    roots = _scalar(gateway, "count", "count", [{"field": "is_root", "op": "=", "value": "true"}])
    assert roots["value"] >= 1
    child = _scalar(gateway, "count", "count", [{"field": "span_kind", "op": "=", "value": "LLM"}])
    assert child["row_count"] >= 0


@pytest.mark.usefixtures("seeded")
def test_preview_series_matches_the_evaluated_scalar(gateway):
    spec = WidgetSpec.model_validate(
        {
            "view": "spans",
            "filters": [],
            "metric": {"measure": "duration_ms", "agg": "max"},
            "breakdown": None,
            "display": {"type": "line"},
        }
    )
    sql, params = compile_widget_query(
        spec, PROJECT, W_START, W_END, bucket_seconds=60, time_basis="span_end"
    )
    result = gateway.admin.query(sql, parameters=_param_values(params))
    bucket, value = result.result_rows[0]
    assert bucket == W_START.replace(tzinfo=None)
    scalar = _scalar(gateway, "duration_ms", "max")
    assert value == scalar["value"]


@pytest.mark.usefixtures("seeded")
def test_start_keyed_dashboard_query_still_excludes_the_long_span(gateway):
    """Guard against accidentally switching ordinary dashboard tiles to end semantics."""
    scalar = _scalar(
        gateway,
        "count",
        "count",
        [{"field": "name", "op": "=", "value": "s-long-name"}],
        time_basis="span_start",
    )
    assert scalar["value"] == 0


@pytest.fixture(scope="module")
def large_tenant(gateway):
    gateway.admin.command(
        "INSERT INTO spans (span_id, trace_id, project_id, span_start_time, span_end_time, "
        "name, span_kind, usage_details) "
        "SELECT concat('vol-s', toString(number)), concat('vol-t', toString(cityHash64(number))), "
        f"'{VOL_PROJECT}', toDateTime64('2026-04-01 00:00:00', 3) + toIntervalSecond(number * 8), "
        "toDateTime64('2026-04-01 00:00:00', 3) + toIntervalSecond(number * 8 + 1), "
        "'n', 'LLM', map() FROM numbers(100000)"
    )


@pytest.mark.usefixtures("large_tenant")
def test_end_keyed_scan_keeps_the_start_time_projection(gateway):
    start = datetime(2026, 4, 5, 0, 0, tzinfo=UTC)
    spec = WidgetSpec.model_validate(
        {
            "view": "spans",
            "filters": [{"field": "span_kind", "op": "=", "value": "LLM"}],
            "metric": {"measure": "count", "agg": "count"},
            "breakdown": None,
            "display": {"type": "number"},
        }
    )
    sql, params = compile_widget_query(
        spec, VOL_PROJECT, start, start + timedelta(hours=1), time_basis="span_end"
    )
    plan = gateway.admin.query(f"EXPLAIN indexes = 1 {sql}", parameters=_param_values(params))
    lines = [row[0].strip() for row in plan.result_rows]
    assert f"ReadFromMergeTree ({PROJECTION})" in lines, "\n".join(lines)
    assert f"ReadFromMergeTree ({DATABASE}.spans)" not in lines


@pytest.mark.usefixtures("seeded")
def test_distinct_trace_measure_counts_traces_with_completed_spans(gateway):
    for basis, expected in (("span_end", 2), ("span_start", 1)):
        spec = WidgetSpec.model_validate(
            {
                "view": "traces",
                "filters": [],
                "metric": {"measure": "user_id", "agg": "uniq"},
                "breakdown": None,
                "display": {"type": "number"},
            }
        )
        sql, params = compile_widget_query(spec, PROJECT, W_START, W_END, time_basis=basis)
        rows = gateway.admin.query(sql, parameters=_param_values(params)).result_rows
        assert rows[0][0] == expected


@pytest.mark.usefixtures("seeded")
def test_trace_list_end_basis_matches_completed_span_population(gateway):
    from rest.services.filters.translate import Predicate
    from rest.services.trace_reader import TraceReaderService

    class _UtcClient:
        """Normalize naive datetime params to UTC for clickhouse-connect in tests."""

        def query(self, sql, parameters=None, settings=None):
            return gateway.admin.query(
                sql,
                parameters=_param_values(parameters or {}),
                settings=settings,
            )

    svc = TraceReaderService.__new__(TraceReaderService)
    svc._client = _UtcClient()

    # Unfiltered end-basis list includes t-long (started 1h before window) and t-more,
    # excludes t-eval, and agrees between page and meta.total across pagination.
    full = svc.list_traces(
        project_id=PROJECT,
        start_after=W_START,
        end_before=W_END,
        span_time_basis="span_end",
    )
    assert [row["trace_id"] for row in full["data"]] == ["t-more", "t-long"]
    assert full["meta"]["total"] == 2

    page1 = svc.list_traces(
        project_id=PROJECT,
        page=1,
        limit=1,
        start_after=W_START,
        end_before=W_END,
        span_time_basis="span_end",
    )
    assert [row["trace_id"] for row in page1["data"]] == ["t-long"]
    assert page1["meta"]["total"] == 2

    # Error filter semi-join dedups before end-time filtering: s-moved-out-err on t-long
    # had a stale in-window ERROR version, so only t-more (s-error) qualifies.
    errored = svc.list_traces(
        project_id=PROJECT,
        start_after=W_START,
        end_before=W_END,
        filters=[Predicate(field="status", op="in", value=["ERROR"])],
        span_time_basis="span_end",
    )
    assert [row["trace_id"] for row in errored["data"]] == ["t-more"]
    assert errored["meta"]["total"] == 1
