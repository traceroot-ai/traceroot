"""Regression coverage for end-keyed alert windows (issue #3555).

The old query bucketed spans by ``span_start_time``. A span that ran longer
than (window + ingestion grace) ended after every evaluation whose start-time
bucket could have contained it, so no evaluation ever counted it. These tests
pin the new population: end time in the half-open window, start time bounded by
an explicit one-hour lookback that keeps ClickHouse partitions prunable.
"""

from datetime import UTC, datetime, timedelta

from rest.schemas.dashboards import WidgetDisplay, WidgetFilter, WidgetMetric, WidgetSpec
from rest.services.alert_window import (
    MAX_ALERT_SPAN_LOOKBACK,
    alert_scan_start,
    alert_span_time_predicate,
)
from rest.services.widget_query import compile_widget_query, run_widget_query

START = datetime(2026, 7, 1, 12, 0, 0, tzinfo=UTC)
END = START + timedelta(minutes=1)


def _spec(view: str = "spans", measure: str = "duration_ms", agg: str = "max") -> WidgetSpec:
    return WidgetSpec(
        view=view,
        filters=[],
        metric=WidgetMetric(measure=measure, agg=agg),
        breakdown=None,
        display=WidgetDisplay(type="number"),
    )


# --- The shared predicate ---


def test_lookback_is_one_hour_and_explicit():
    assert timedelta(hours=1) == MAX_ALERT_SPAN_LOOKBACK
    assert alert_scan_start(START) == START - timedelta(hours=1)
    assert alert_scan_start(START).tzinfo == UTC


def test_predicate_is_half_open_on_end_time_and_bounded_on_start_time():
    sql = alert_span_time_predicate()
    assert "span_end_time >= {start_time:DateTime64(3)}" in sql
    assert "span_end_time < {end_time:DateTime64(3)}" in sql
    assert "span_start_time >= {scan_start_time:DateTime64(3)}" in sql
    assert "span_start_time < {end_time:DateTime64(3)}" in sql
    # No upper bound on end time with an inclusive operator: the boundary is exact.
    assert "span_end_time <=" not in sql


def test_predicate_supports_trace_list_parameter_names_and_aliases():
    sql = alert_span_time_predicate(alias="s.", start_param="start_after", end_param="end_before")
    assert "s.span_end_time >= {start_after:DateTime64(3)}" in sql
    assert "s.span_end_time < {end_before:DateTime64(3)}" in sql
    assert "s.span_start_time >= {scan_start_time:DateTime64(3)}" in sql


# --- Compiler modes ---


def test_end_basis_buckets_by_end_time_and_binds_the_scan_start():
    sql, params = compile_widget_query(
        _spec(), "proj", START, END, include_row_count=True, time_basis="span_end"
    )
    assert "span_end_time >= {start_time:DateTime64(3)}" in sql
    assert "span_end_time < {end_time:DateTime64(3)}" in sql
    assert params["scan_start_time"] == START.replace(tzinfo=None) - timedelta(hours=1)
    assert params["start_time"] == START.replace(tzinfo=None)
    assert params["end_time"] == END.replace(tzinfo=None)
    # Dedup precedes the end-time filter so a replacement that moved a span's
    # end out of the window suppresses its older version.
    assert sql.index("LIMIT 1 BY project_id, trace_id, span_id") < sql.index(
        "span_end_time >= {start_time"
    )


def test_dashboard_default_keeps_start_time_semantics():
    sql, params = compile_widget_query(_spec(), "proj", START, END)
    assert "span_start_time >= {start_time:DateTime64(3)}" in sql
    assert "span_start_time < {end_time:DateTime64(3)}" in sql
    assert "scan_start_time" not in params
    assert "span_end_time >= {start_time" not in sql


def test_end_basis_keeps_tenant_customer_and_evaluation_guards():
    sql, _ = compile_widget_query(_spec(), "proj", START, END, time_basis="span_end")
    assert "project_id = {project_id:String}" in sql
    assert "source = 'user'" in sql
    assert "is_evaluation = 1" in sql
    assert "ORDER BY ch_update_time DESC" in sql


def test_end_basis_applies_to_distinct_traces_measures_too():
    sql, params = compile_widget_query(
        _spec(view="traces", measure="user_id", agg="uniq"),
        "proj",
        START,
        END,
        time_basis="span_end",
    )
    assert "INNER JOIN" in sql
    assert "span_end_time >= {start_time:DateTime64(3)}" in sql
    assert params["scan_start_time"] == START.replace(tzinfo=None) - timedelta(hours=1)


def test_end_basis_keeps_filters_and_the_folded_row_count():
    spec = _spec()
    spec.filters.append(
        WidgetFilter.model_validate({"field": "status", "op": "=", "value": "ERROR"})
    )
    sql, params = compile_widget_query(
        spec, "proj", START, END, include_row_count=True, time_basis="span_end"
    )
    assert "status = {f0:String}" in sql
    assert params["f0"] == "ERROR"
    assert "count() AS row_count" in sql


# --- Evaluator calls the end-keyed engine ---


def test_evaluator_issues_the_end_keyed_query(monkeypatch):
    from rest.services import alert_evaluation as ae
    from rest.services import widget_query as wq

    calls: list[dict] = []

    class _Client:
        def query(self, sql, parameters=None, settings=None):
            calls.append({"sql": sql, "params": parameters, "settings": settings})
            result = type("R", (), {})()
            result.column_names = ["value", "row_count"]
            result.result_rows = [(180_000.0, 1)]
            return result

    monkeypatch.setattr(wq, "get_clickhouse_client", lambda: _Client())
    monkeypatch.setattr(ae, "_MAX_CONCURRENT_QUERIES", 1)
    from datetime import datetime as _dt

    end = _dt.now(UTC).replace(tzinfo=None, microsecond=0) - timedelta(seconds=30)
    results = ae.evaluate_alerts(
        [
            ae.AlertEvaluationSpec(
                alert_id="slow", view="SPANS", measure="latency", aggregation="max", filters=[]
            )
        ],
        project_id="proj",
        window_start=end - timedelta(minutes=1),
        window_end=end,
    )

    assert results[0].value == 180_000.0
    assert len(calls) == 1
    assert "span_end_time >= {start_time:DateTime64(3)}" in calls[0]["sql"]
    assert calls[0]["params"]["scan_start_time"] == end - timedelta(hours=1, minutes=1)
    assert calls[0]["settings"] == wq.READ_QUERY_SETTINGS


def test_run_widget_query_threads_the_time_basis(monkeypatch):
    seen = {}
    monkeypatch.setattr(
        "rest.services.widget_query.get_clickhouse_client",
        lambda: type(
            "C",
            (),
            {
                "query": lambda self, sql, parameters=None, settings=None: (
                    seen.update(sql=sql, params=parameters)
                    or type("R", (), {"column_names": [], "result_rows": []})()
                )
            },
        )(),
    )
    run_widget_query(_spec(), "proj", START, END, time_basis="span_end")
    assert "span_end_time >= {start_time:DateTime64(3)}" in seen["sql"]


# --- Boundary model: the semantics a real span population must satisfy ---


def _in_alert_window(span, start=START, end=END):
    """The exact predicate the evaluator compiles, applied to one span row."""
    end_time, start_time = span
    return (
        end_time is not None
        and start_time >= start - MAX_ALERT_SPAN_LOOKBACK
        and start_time < end
        and start_time <= end_time
        and end_time >= start
        and end_time < end
    )


def test_the_half_open_boundaries_and_the_lookback_edge():
    assert _in_alert_window((START, START - timedelta(minutes=3)))  # long-running, ends at start
    assert not _in_alert_window((END, START))  # ends exactly at end
    assert _in_alert_window((START, START - MAX_ALERT_SPAN_LOOKBACK))
    assert not _in_alert_window(
        (START, START - MAX_ALERT_SPAN_LOOKBACK - timedelta(milliseconds=1))
    )
    assert not _in_alert_window((None, START - timedelta(minutes=2)))  # never ended


def test_the_original_start_keyed_selection_missed_the_same_long_span():
    """The actual #3555 reproduction: a 3m root span under a 1m rule."""
    # A 3.5-minute root span starting before the 1-minute window and ending 30s
    # into it: the start-time bucket was evaluated long before the span was stored.
    started = START - timedelta(minutes=3)
    ended = START + timedelta(seconds=30)
    window = (START, END)
    old = started >= window[0] and started < window[1]
    new = _in_alert_window((ended, started))
    assert old is False
    assert new is True
