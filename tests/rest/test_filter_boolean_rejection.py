"""Boolean filter values must not be coerced to numeric 1.0 / 0.0."""

import pytest
from pydantic import ValidationError

from rest.schemas.dashboards import WidgetFilter
from rest.schemas.public import AlertFilterItem
from rest.schemas.public_write import AlertFilterItemRequest, TraceFeedNumericPredicate


def test_widget_filter_rejects_boolean_value():
    for value in (True, False):
        with pytest.raises(ValidationError):
            WidgetFilter(field="is_root", op="=", value=value)


def test_widget_filter_still_accepts_string_number_and_list_values():
    WidgetFilter(field="is_root", op="=", value="true")
    WidgetFilter(field="is_root", op="=", value="1")
    WidgetFilter(field="total_tokens", op="=", value=1)
    WidgetFilter(field="total_tokens", op="=", value=1.0)
    WidgetFilter(field="model_name", op="in", value=["gpt-4o"])


@pytest.mark.parametrize("schema", [AlertFilterItem, AlertFilterItemRequest])
def test_alert_filter_rejects_boolean_value(schema):
    for value in (True, False):
        with pytest.raises(ValidationError):
            schema(field="is_root", op="=", value=value)


@pytest.mark.parametrize("schema", [AlertFilterItem, AlertFilterItemRequest])
def test_alert_filter_still_accepts_string_and_number_values(schema):
    schema(field="is_root", op="=", value="true")
    schema(field="total_tokens", op="=", value=1)
    schema(field="total_tokens", op="=", value=1.0)
    schema(field="model_name", op="=", value="gpt-4o")


def test_trace_feed_numeric_filter_rejects_boolean_value():
    for value in (True, False):
        with pytest.raises(ValidationError):
            TraceFeedNumericPredicate(field="duration_ms", op="eq", value=value)


def test_trace_feed_numeric_filter_still_accepts_numbers():
    TraceFeedNumericPredicate(field="duration_ms", op="eq", value=1)
    TraceFeedNumericPredicate(field="duration_ms", op="eq", value=1.0)
