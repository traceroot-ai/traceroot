"""Integer filter values keep every digit on the way to a String comparison.

A JSON ``1234567890123456789`` read as a float becomes ``1234567890123456768``:
``user_id`` and ``session_id`` are stored as strings, so the rounded spelling
matches another user's rows, or none. The widget, alert and public alert
filter schemas all take the integer arm ahead of the float one.
"""

import json
from datetime import UTC, datetime

import pytest

from rest.schemas.dashboards import WidgetFilter, WidgetSpec
from rest.schemas.public import AlertFilterItem
from rest.schemas.public_write import AlertFilterItemRequest
from rest.services.widget_query import WidgetSpecError, compile_widget_query

SNOWFLAKE_ID = 1234567890123456789
START = datetime(2026, 1, 1, tzinfo=UTC)
END = datetime(2026, 1, 2, tzinfo=UTC)


def _spec(field: str, value) -> WidgetSpec:
    return WidgetSpec.model_validate_json(
        json.dumps(
            {
                "view": "traces",
                "filters": [{"field": field, "op": "=", "value": value}],
                "metric": {"measure": "cost", "agg": "sum"},
                "display": {"type": "number"},
            }
        )
    )


def _bound_value(value) -> str:
    sql, params = compile_widget_query(
        _spec("user_id", value), project_id="proj-1", start_time=START, end_time=END
    )
    assert "user_id = {f0:String}" in sql
    return params["f0"]


def test_a_json_integer_id_binds_with_every_digit():
    assert float(SNOWFLAKE_ID) != SNOWFLAKE_ID, "the id must be one a float cannot carry"
    assert _bound_value(SNOWFLAKE_ID) == "1234567890123456789"


def test_adjacent_ids_past_the_float_limit_bind_as_different_values():
    assert _bound_value(2**53) == "9007199254740992"
    assert _bound_value(2**53 + 1) == "9007199254740993"


@pytest.mark.parametrize(("value", "spelled"), [(5, "5"), (5.0, "5"), (5.5, "5.5"), ("5", "5")])
def test_small_numbers_keep_their_spelling(value, spelled):
    assert _bound_value(value) == spelled


def test_an_integer_no_float_can_hold_is_a_filter_error_on_a_number_field():
    # The integer arm admits any size; the Float64 path must report it, not overflow.
    with pytest.raises(WidgetSpecError) as e:
        compile_widget_query(
            _spec("cost", 10**400), project_id="proj-1", start_time=START, end_time=END
        )
    assert e.value.step == "filters"


def test_a_json_integer_stays_an_int_on_every_filter_schema():
    body = json.dumps({"field": "user_id", "op": "=", "value": SNOWFLAKE_ID})
    for schema in (WidgetFilter, AlertFilterItem, AlertFilterItemRequest):
        parsed = schema.model_validate_json(body)
        assert parsed.value == SNOWFLAKE_ID and isinstance(parsed.value, int), schema.__name__


def test_a_json_float_is_still_a_float():
    for schema in (WidgetFilter, AlertFilterItem, AlertFilterItemRequest):
        parsed = schema.model_validate_json(json.dumps({"field": "cost", "op": "=", "value": 2.5}))
        assert parsed.value == 2.5 and isinstance(parsed.value, float), schema.__name__
