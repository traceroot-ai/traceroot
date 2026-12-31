"""Cost thresholds should compare to the stored decimal on both read paths."""

from datetime import timedelta
from decimal import Decimal

import pytest

from rest.schemas.dashboards import WidgetSpec
from rest.services.filters.translate import Predicate, build_conditions
from rest.services.widget_query import compile_widget_query

from .conftest import T0, _insert, _span, _trace

pytestmark = pytest.mark.integration
PROJECT = "cost-filters"


@pytest.fixture(scope="module")
def priced(gateway):
    row = _span(PROJECT, "s", "t", T0)
    row["cost"] = Decimal("0.000005")
    _insert(gateway.admin, "spans", [row])
    _insert(gateway.admin, "traces", [_trace(PROJECT, "t", T0)])
    return gateway.admin


@pytest.mark.parametrize("view", ["traces", "spans", "trace_list"])
@pytest.mark.parametrize(
    ("op", "trace_op", "threshold", "count"),
    [
        ("=", "eq", 0.000005, 1),
        (">", "gt", 0.000005, 0),
        ("<=", "lte", 0.000005, 1),
        ("<", "lt", 0.0000050001, 1),
        (">=", "gte", 0.0000050001, 0),
        ("=", "eq", 0.00000500001, 0),
        ("=", "eq", 0.00000499999, 0),
        (">", "gt", 0.00000499999, 1),
        (">", "gt", 0, 1),
        ("<", "lt", 999999999, 1),
    ],
)
def test_price_comparison(priced, view, op, trace_op, threshold, count):
    if view == "trace_list":
        params = {"project_id": PROJECT}
        predicate = Predicate(field="cost", op=trace_op, value=threshold)
        condition = build_conditions([predicate], params)[0]
        sql = "SELECT count() FROM traces t WHERE project_id = {project_id:String} AND " + condition
    else:
        sql, params = _widget(view, op, threshold)
    assert priced.query(sql, parameters=params).result_rows == [(count,)]


@pytest.mark.parametrize("threshold", ["0.000005000000000000000001", 1e10, "5.0001e-6"])
def test_larger_widget_threshold_excludes_lower_cost(priced, threshold):
    sql, params = _widget("traces", ">=", threshold)
    assert priced.query(sql, parameters=params).result_rows == [(0,)]


@pytest.mark.parametrize(
    ("threshold", "count"),
    [
        ("1000000000", 1),
        ("1000000000.0000000001", 0),
        ("1000000000.000000001", 0),
        ("9999999999999999999999999999.999999999", 0),
        ("1e30", 0),
    ],
)
def test_trace_total_can_exceed_the_span_cost_range(gateway, threshold, count):
    project = f"large-cost-{threshold}"
    spans = [_span(project, f"s{i}", "t", T0) for i in range(2)]
    for span in spans:
        span["cost"] = Decimal("500000000")
    _insert(gateway.admin, "spans", spans)
    _insert(gateway.admin, "traces", [_trace(project, "t", T0)])
    sql, params = _widget("traces", ">=", threshold, project)
    assert gateway.admin.query(sql, parameters=params).result_rows == [(count,)]


def _widget(view, op, threshold, project=PROJECT):
    spec = WidgetSpec.model_validate(
        {
            "view": view,
            "filters": [{"field": "cost", "op": op, "value": threshold}],
            "metric": {"measure": "count", "agg": "count"},
            "display": {"type": "number"},
        }
    )
    return compile_widget_query(spec, project, T0 - timedelta(days=1), T0 + timedelta(days=1))
