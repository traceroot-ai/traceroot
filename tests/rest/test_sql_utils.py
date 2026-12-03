"""Unit tests for the shared ClickHouse query helpers."""

from datetime import UTC, datetime, timedelta, timezone

from rest.sql_utils import to_utc_naive


def test_to_utc_naive_converts_aware_to_naive_utc():
    dt = datetime(2026, 1, 1, 1, 0, tzinfo=timezone(timedelta(hours=1)))
    assert to_utc_naive(dt) == datetime(2026, 1, 1, 0, 0)


def test_to_utc_naive_leaves_naive_unchanged():
    dt = datetime(2026, 1, 1)
    assert to_utc_naive(dt) is dt


def test_to_utc_naive_clamps_below_datetime_min():
    """A positive offset on 0001-01-01 is earlier than datetime.min in UTC."""
    dt = datetime(1, 1, 1, tzinfo=timezone(timedelta(hours=1)))
    assert to_utc_naive(dt) == datetime.min


def test_to_utc_naive_clamps_above_datetime_max():
    """A negative offset late on 9999-12-31 is later than datetime.max in UTC."""
    dt = datetime(9999, 12, 31, 23, 0, tzinfo=timezone(timedelta(hours=-2)))
    assert to_utc_naive(dt) == datetime.max


def test_to_utc_naive_utc_input_at_bounds_is_exact():
    assert to_utc_naive(datetime.min.replace(tzinfo=UTC)) == datetime.min
    assert to_utc_naive(datetime.max.replace(tzinfo=UTC)) == datetime.max
