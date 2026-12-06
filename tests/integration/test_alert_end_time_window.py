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
from rest.services.alert_window import MAX_ALERT_SPAN_LOOKBACK, MAX_ALERT_TRACE_LOOKBACK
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
    # Every seeded span defaults to kind LLM (see conftest._span): the six
    # in-window rows are s-long, s-at-start, s-at-lookback, s-error, s-child and
    # s-moved-in. The filter must actually narrow the population — >= 0 cannot
    # fail, so it would not catch an ignored span_kind predicate.
    assert child["row_count"] == 6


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


# --- Trace-level measures are bounded by QUALIFYING SPANS, not the root -----

ANCIENT_PROJECT = "proj_alert_ancient"


def _ancient_row(span_id, trace_id, start, end):
    row = _span(ANCIENT_PROJECT, span_id, trace_id, start)
    row["span_end_time"] = end
    return row


@pytest.fixture(scope="module")
def ancient_traces(gateway):
    """A root older than the lookback with a child finishing in the window."""
    old = _trace(ANCIENT_PROJECT, "t-old-root", W_START - timedelta(hours=3))
    old.update(user_id="u-old", session_id="s-old")
    inside = _trace(ANCIENT_PROJECT, "t-in-window", W_START + timedelta(seconds=10))
    inside.update(user_id="u-in", session_id="s-in")
    # Shares u-in/s-in on purpose: in start-basis this trace is in window, so
    # the old root is the ONLY difference between the two answers.
    no_span = _trace(ANCIENT_PROJECT, "t-no-span", W_START)
    no_span.update(user_id="u-in", session_id="s-in")
    spans = [
        # The child completes inside the window; the root (3h earlier) does not.
        _ancient_row(
            "s-old-child",
            "t-old-root",
            W_START - timedelta(minutes=5),
            W_START + timedelta(seconds=10),
        ),
        _ancient_row(
            "s-inside",
            "t-in-window",
            W_START + timedelta(seconds=15),
            W_START + timedelta(seconds=20),
        ),
        # Starts inside the window but ends after it: no qualifying span.
        _ancient_row(
            "s-late",
            "t-no-span",
            W_START + timedelta(seconds=5),
            W_END + timedelta(minutes=1),
        ),
    ]
    _insert(gateway.admin, "traces", [old, inside, no_span])
    _insert(gateway.admin, "spans", spans)
    return spans


def _trace_scalar(gateway, measure, basis="span_end"):
    spec = WidgetSpec.model_validate(
        {
            "view": "traces",
            "filters": [],
            "metric": {"measure": measure, "agg": "uniq"},
            "breakdown": None,
            "display": {"type": "number"},
        }
    )
    sql, params = compile_widget_query(spec, ANCIENT_PROJECT, W_START, W_END, time_basis=basis)
    result = gateway.admin.query(sql, parameters=_param_values(params))
    return result.result_rows[0][0], params


@pytest.mark.usefixtures("ancient_traces")
def test_trace_level_measures_count_roots_older_than_the_lookback(gateway):
    for measure in ("user_id", "session_id"):
        value, params = _trace_scalar(gateway, measure)
        # u-old/u-in and s-old/s-in qualify; t-no-span has no completed span.
        assert value == 2
        # The trace guard is wider than the span lookback, so the old root is
        # not dropped, but it is still a finite, partition-prunable bound.
        assert params["scan_start_time"] == (W_START - MAX_ALERT_SPAN_LOOKBACK).replace(tzinfo=None)
        assert params["trace_scan_start_time"] == (W_START - MAX_ALERT_TRACE_LOOKBACK).replace(
            tzinfo=None
        )

    # The ordinary start-basis dashboard answer is different: the 3h-old root
    # is not a trace that started inside this window.
    value, _ = _trace_scalar(gateway, "user_id", basis="span_start")
    assert value == 1


@pytest.mark.usefixtures("ancient_traces")
def test_trace_level_query_prunes_partitions_with_a_bounded_scan(gateway):
    spec = WidgetSpec.model_validate(
        {
            "view": "traces",
            "filters": [],
            "metric": {"measure": "user_id", "agg": "uniq"},
            "breakdown": None,
            "display": {"type": "number"},
        }
    )
    sql, params = compile_widget_query(spec, ANCIENT_PROJECT, W_START, W_END, time_basis="span_end")
    plan = gateway.admin.query(f"EXPLAIN indexes = 1 {sql}", parameters=_param_values(params))
    joined = "\n".join(row[0].strip() for row in plan.result_rows)
    # The trace relation is pruned by the WIDER (24h) guard, not by the span
    # lookback: MinMax shows the lower bound on trace_start_time, and only one
    # of the nine monthly parts is read. The span relation keeps its own 1h
    # lower bound. Neither is an unbounded project scan.
    trace_floor = int(params["trace_scan_start_time"].replace(tzinfo=UTC).timestamp())
    span_floor = int(params["scan_start_time"].replace(tzinfo=UTC).timestamp())
    assert "ReadFromMergeTree (sqlgw_it.traces)" in joined, joined
    assert f"trace_start_time in ['{trace_floor}', +Inf)" in joined, joined
    assert f"span_start_time in ['{span_floor}', +Inf)" in joined, joined
    assert "PrimaryKey" in joined, joined
    # MinMax prunes the monthly parts rather than scanning all of them.
    assert "Parts: 1/" in joined, joined


# --- Retention: an alert link cannot expose pre-cutoff data -----------------

RETENTION_PROJECT = "proj_alert_retention"


@pytest.fixture(scope="module")
def retention_spans(gateway):
    """An old trace whose child completes inside the window, after the cutoff."""
    trace = _trace(RETENTION_PROJECT, "t-old-root", W_START - timedelta(hours=2))
    trace.update(input="secret-old-input", output="secret-old-output")
    spans = [
        # Started inside the normal 1h lookback but BEFORE the cutoff, and
        # completed inside the window: the lookback alone would expose it.
        _ancient_row_for(
            RETENTION_PROJECT,
            "s-old-root",
            "t-old-root",
            W_START - timedelta(minutes=30),
            W_START + timedelta(seconds=10),
        ),
        _ancient_row_for(
            RETENTION_PROJECT,
            "s-in-window-child",
            "t-old-root",
            W_START + timedelta(seconds=5),
            W_START + timedelta(seconds=20),
        ),
    ]
    _insert(gateway.admin, "traces", [trace])
    _insert(gateway.admin, "spans", spans)
    return spans


def _ancient_row_for(project, span_id, trace_id, start, end):
    row = _span(project, span_id, trace_id, start)
    row["span_end_time"] = end
    return row


def _list_with_cutoff(gateway, cutoff):

    from rest.services.trace_reader import TraceReaderService

    class _UtcClient:
        def query(self, sql, parameters=None, settings=None):
            return gateway.admin.query(
                sql, parameters=_param_values(parameters or {}), settings=settings
            )

    svc = TraceReaderService.__new__(TraceReaderService)
    svc._client = _UtcClient()
    return svc.list_traces(
        project_id=RETENTION_PROJECT,
        start_after=W_START,
        end_before=W_END,
        span_time_basis="span_end",
        retention_cutoff=cutoff,
    )


@pytest.mark.usefixtures("retention_spans")
def test_restricted_plan_cannot_read_old_payload_or_pre_cutoff_aggregates(gateway):
    # The trace still qualifies: the alert population is unchanged, because a
    # child span completed inside the window at/after the retention cutoff.
    restricted = _list_with_cutoff(gateway, W_START)
    assert [row["trace_id"] for row in restricted["data"]] == ["t-old-root"]
    row = restricted["data"][0]
    assert row["input"] is None
    assert row["output"] is None
    assert row["metadata_map"] == {}
    assert row["span_count"] == 1  # only s-in-window-child, not the 2h-old root

    # The same trace on an unlimited plan reveals both its payload and every
    # stored span — proving the checks above are not vacuous.
    full = _list_with_cutoff(gateway, None)
    row = full["data"][0]
    assert row["input"] == "secret-old-input"
    assert row["output"] == "secret-old-output"
    assert row["span_count"] == 2


@pytest.mark.usefixtures("retention_spans")
def test_widget_alert_scan_never_counts_a_pre_cutoff_span(gateway):
    spec = WidgetSpec.model_validate(
        {
            "view": "spans",
            "filters": [],
            "metric": {"measure": "count", "agg": "count"},
            "breakdown": None,
            "display": {"type": "number"},
        }
    )
    counts = []
    for cutoff in (None, W_START):
        sql, params = compile_widget_query(
            spec,
            RETENTION_PROJECT,
            W_START,
            W_END,
            include_row_count=True,
            time_basis="span_end",
            retention_cutoff=cutoff,
        )
        result = gateway.admin.query(sql, parameters=_param_values(params))
        counts.append(result.result_rows[0][1])
    assert counts == [2, 1]


@pytest.mark.usefixtures("seeded")
def test_end_keyed_filter_discovery_runs_against_clickhouse(gateway):
    from rest.services.trace_discovery import TraceDiscoveryService

    class _UtcClient:
        def query(self, sql, parameters=None, settings=None):
            return gateway.admin.query(
                sql, parameters=_param_values(parameters or {}), settings=settings
            )

    svc = TraceDiscoveryService.__new__(TraceDiscoveryService)
    svc._client = _UtcClient()
    svc._discovery_cache = {}
    values = svc.get_distinct_span_values(
        PROJECT, "model_name", W_START, W_END, span_time_basis="span_end"
    )
    # Every seeded span uses model "gpt-test", including the long-running root
    # that started before the window — it must still be suggestable.
    assert {"value": "gpt-test", "count": 6} in values
    keys = svc.get_distinct_metadata_keys(PROJECT, W_START, W_END, span_time_basis="span_end")
    assert any(key["value"] == "env" for key in keys)  # trace-level key half
    assert any(key["value"] == "tier" for key in keys)  # span-level key half
