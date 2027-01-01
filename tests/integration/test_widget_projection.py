"""Live check that an error_type breakdown reads the spans no-I/O projection.

A projection only serves a query whose columns it all carries (see migration 008), so a
column added to the table but not to the projection would silently push every widget
that touches it back to the base table. This runs the widget compiler's own SQL against
migrations 001 to 013 applied as written and asserts the projection is used.
"""

from __future__ import annotations

import json
from collections import Counter
from datetime import datetime, timedelta

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.schemas.dashboards import WidgetSpec
from rest.services import trace_discovery, trace_reader
from rest.services.widget_query import MAX_GROUPS, compile_widget_query

from .conftest import DATABASE, T0, _insert, _span, _trace

pytestmark = pytest.mark.integration

PROJECT_ERR = "proj_err"
PROJECT_VOL = "proj_vol"
PROJECTION = "spans_no_io_by_start_time"
ERROR_TYPES = {"TimeoutError": 3, "ValueError": 2, "unknown": 1}
# Alone in its month so no other case shares the partition. Distinct trace ids per row
# scatter a time window across the base sort key, which is what makes the projection win.
VOL_START = "2026-05-01 00:00:00"
VOL_ROWS = 300_000


def test_breakdown_ties_keep_the_same_models_and_order(gateway):
    project = "proj_tied_models"
    models = [f"model-{i:03}" for i in range(MAX_GROUPS + 2)]
    # The last model wins by count. The remaining slots tie, with three
    # occurrences per model and two models folded into 'other'.
    names = models * 3 + [models[-1]]
    _insert(
        gateway.admin,
        "spans",
        [_span(project, f"s{i}", f"t{i}", T0, model=name) for i, name in enumerate(names)],
    )
    spec = WidgetSpec.model_validate(
        {
            "view": "spans",
            "metric": {"measure": "count", "agg": "count"},
            "breakdown": "model_name",
            "display": {"type": "bar"},
        }
    )
    # A day either side: naive bounds shift by the runner's UTC offset.
    sql, params = compile_widget_query(
        spec, project, T0 - timedelta(days=1), T0 + timedelta(days=1)
    )
    expected = [("other", 6), (models[-1], 4)] + [(m, 3) for m in models[: MAX_GROUPS - 1]]
    for settings in ({}, {"group_by_two_level_threshold": 1}):
        for _ in range(5):
            result = gateway.admin.query(sql, parameters=params, settings=settings)
            assert result.result_rows == expected


@pytest.mark.parametrize("settings", [{}, {"group_by_two_level_threshold": 1}])
def test_filter_option_ties_keep_the_same_values_and_order(gateway, monkeypatch, settings):
    project = f"proj_tied_options_{len(settings)}"
    limit = trace_discovery.DISCOVERY_LIMIT
    values = [f"value-{i:03}" for i in range(limit + 2)]
    # The last value wins by count and the rest tie, so two of them miss the cap.
    names = values * 3 + [values[-1]]
    _insert(
        gateway.admin,
        "spans",
        [
            _span(project, f"s{i}", f"t{i}", T0, model=name, metadata=json.dumps({name: "x"}))
            for i, name in enumerate(names)
        ],
    )
    client = ClickHouseClient(gateway.admin, settings)
    for module in (trace_discovery, trace_reader):
        monkeypatch.setattr(module, "get_clickhouse_client", lambda: client)
    discovery = trace_discovery.TraceDiscoveryService()
    reader = trace_reader.TraceReaderService()
    window = (T0 - timedelta(days=1), T0 + timedelta(days=1))
    expected = [{"value": values[-1], "count": 4}]
    expected += [{"value": v, "count": 3} for v in values[: limit - 1]]
    assert discovery.get_distinct_span_values(project, "model_name", *window) == expected
    assert discovery.get_distinct_metadata_keys(project, *window) == expected
    assert reader.get_distinct_span_values(project, "model_name", *window) == expected


@pytest.mark.parametrize("display", ["bar", "line"])
def test_null_breakdown_group_takes_no_top_n_slot(gateway, display):
    """A dominant NULL group folds into 'other' without displacing a real model."""
    project = f"proj_null_model_{display}"
    models = [f"model-{i:03}" for i in range(MAX_GROUPS)]
    rows = [(name, "OK") for name in [*models, None, None, None]]
    # Filtered out, so it must not take a slot either.
    rows += [("model-failed", "ERROR")] * 2
    _insert(
        gateway.admin,
        "spans",
        [
            _span(project, f"s{i}", f"t{i}", T0, model=name, status=status)
            for i, (name, status) in enumerate(rows)
        ],
    )
    spec = WidgetSpec.model_validate(
        {
            "view": "spans",
            "filters": [{"field": "status", "op": "=", "value": "OK"}],
            "metric": {"measure": "count", "agg": "count"},
            "breakdown": "model_name",
            "display": {"type": display},
        }
    )
    sql, params = compile_widget_query(
        spec, project, T0 - timedelta(days=1), T0 + timedelta(days=1)
    )
    totals = Counter()
    for *_, model, value in gateway.admin.query(sql, parameters=params).result_rows:
        totals[model] += value
    # Unary plus drops the zero-valued gap rows of the line display.
    assert +totals == {"other": 3} | dict.fromkeys(models, 1)


SAME_FIELD_MODELS = [f"model-{i:02}" for i in range(MAX_GROUPS + 10)]
SAME_FIELD_FOLDED = dict.fromkeys(SAME_FIELD_MODELS[:MAX_GROUPS], 2) | {"other": 20}


@pytest.fixture(scope="module")
def seeded_same_field(gateway):
    """Two rows per value, ten values past the top-N cutoff, and a dominant NULL group."""
    names = SAME_FIELD_MODELS * 2 + [None] * 500
    spans = [_span("proj_same", f"s{i}", f"t{i}", T0, model=n) for i, n in enumerate(names)]
    traces = [_trace("proj_same", f"t{i}", T0) | {"user_id": n} for i, n in enumerate(names)]
    _insert(gateway.admin, "spans", spans)
    _insert(gateway.admin, "traces", traces)


@pytest.mark.usefixtures("seeded_same_field")
@pytest.mark.parametrize("display", ["bar", "line"])
@pytest.mark.parametrize(("view", "field"), [("spans", "model_name"), ("traces", "user_id")])
@pytest.mark.parametrize(
    ("op", "value", "expected"),
    [
        ("contains", "the", {}),
        ("contains", "model-", SAME_FIELD_FOLDED),
        ("in", SAME_FIELD_MODELS, SAME_FIELD_FOLDED),
        ("in", ["model-00", "other"], {"model-00": 2}),
        ("=", "model-00", {"model-00": 2}),
        ("=", "other", {}),
    ],
)
def test_filter_on_the_breakdown_field_matches_stored_values(
    gateway, view, field, display, op, value, expected
):
    """The filter tests the stored value, never the 'other' label folded rows are given."""
    spec = WidgetSpec.model_validate(
        {
            "view": view,
            "filters": [{"field": field, "op": op, "value": value}],
            "metric": {"measure": "count", "agg": "count"},
            "breakdown": field,
            "display": {"type": display},
        }
    )
    sql, params = compile_widget_query(
        spec, "proj_same", T0 - timedelta(days=1), T0 + timedelta(days=1)
    )
    totals = Counter()
    for *_, key, count in gateway.admin.query(sql, parameters=params).result_rows:
        totals[key] += count
    assert +totals == expected


@pytest.fixture(scope="module")
def seeded_errors(gateway):
    """Seed one tenant per storage rule and one tenant large enough to be pruned."""
    rows = []
    i = 0
    for error_type, n in ERROR_TYPES.items():
        for _ in range(n):
            row = _span(PROJECT_ERR, f"err-s{i}", "err-t0", T0 + timedelta(seconds=i))
            row["status"] = "ERROR"
            row["error_type"] = error_type
            rows.append(row)
            i += 1
    row = _span(PROJECT_ERR, f"err-s{i}", "err-t0", T0 + timedelta(seconds=i))
    row["error_type"] = ""
    rows.append(row)
    _insert(gateway.admin, "spans", rows)

    gateway.admin.command(
        "INSERT INTO spans (span_id, trace_id, project_id, span_start_time, name, span_kind, "
        "status, error_type, usage_details) "
        "SELECT concat('vol-s', toString(number)), concat('vol-t', toString(cityHash64(number))), "
        f"'{PROJECT_VOL}', toDateTime64('{VOL_START}', 3) + toIntervalSecond(number * 8), "
        "'n', 'LLM', 'ERROR', ['TimeoutError', 'ValueError', 'unknown'][number % 3 + 1], map() "
        f"FROM numbers({VOL_ROWS})"
    )


def _errors_by_type_sql(project: str, start: datetime, end: datetime):
    spec = WidgetSpec.model_validate(
        {
            "view": "spans",
            "filters": [{"field": "status", "op": "=", "value": "ERROR"}],
            "metric": {"measure": "count", "agg": "count"},
            "breakdown": "error_type",
            "display": {"type": "bar"},
        }
    )
    return compile_widget_query(spec, project_id=project, start_time=start, end_time=end)


@pytest.mark.usefixtures("seeded_errors")
def test_error_type_breakdown_returns_seeded_groups(gateway):
    """The widget query groups ERROR spans by error_type; the OK span does not appear."""
    # A day either side: the compiler binds naive UTC datetimes, which the driver reads
    # in the client's local zone, so a tight window would shift by the runner's offset.
    sql, params = _errors_by_type_sql(PROJECT_ERR, T0 - timedelta(days=1), T0 + timedelta(days=1))
    result = gateway.admin.query(sql, parameters=params)
    key, value = result.column_names.index("error_type"), result.column_names.index("value")
    by_type = {row[key]: row[value] for row in result.result_rows}
    assert by_type == ERROR_TYPES


@pytest.mark.usefixtures("seeded_errors")
def test_error_type_breakdown_uses_projection(gateway):
    """A one-hour window over the large tenant is served by the projection, not the table."""
    start = datetime(2026, 5, 15, 0, 0)
    sql, params = _errors_by_type_sql(PROJECT_VOL, start, start + timedelta(hours=1))
    plan = gateway.admin.query(f"EXPLAIN indexes = 1 {sql}", parameters=params)
    lines = [row[0].strip() for row in plan.result_rows]
    assert f"ReadFromMergeTree ({PROJECTION})" in lines, "\n".join(lines)
    assert f"ReadFromMergeTree ({DATABASE}.spans)" not in lines
