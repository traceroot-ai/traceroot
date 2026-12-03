"""Unit tests for the shared ClickHouse query helpers."""

from datetime import UTC, datetime, timedelta, timezone

import pytest

from rest.sql_utils import CH_DATETIME64_MAX, CH_DATETIME64_MIN, to_utc_naive


def test_to_utc_naive_converts_aware_to_naive_utc():
    dt = datetime(2026, 1, 1, 1, 0, tzinfo=timezone(timedelta(hours=1)))
    assert to_utc_naive(dt) == datetime(2026, 1, 1, 0, 0)


def test_to_utc_naive_leaves_in_range_naive_unchanged():
    dt = datetime(2026, 1, 1)
    assert to_utc_naive(dt) is dt


@pytest.mark.parametrize(
    "dt",
    [
        # Past datetime.min in UTC: astimezone(UTC) raises OverflowError.
        datetime(1, 1, 1, tzinfo=timezone(timedelta(hours=1))),
        # In datetime's range but not ClickHouse's; strftime on Linux writes "1-01-01".
        datetime(1, 1, 1),
        datetime(1899, 12, 31, 23, 59, tzinfo=UTC),
    ],
)
def test_to_utc_naive_clamps_below_clickhouse_range(dt):
    assert to_utc_naive(dt) == CH_DATETIME64_MIN


@pytest.mark.parametrize(
    "dt",
    [
        # Past datetime.max in UTC: astimezone(UTC) raises OverflowError.
        datetime(9999, 12, 31, 23, 0, tzinfo=timezone(timedelta(hours=-2))),
        datetime(9999, 12, 31),
        datetime(2300, 1, 1, tzinfo=UTC),
    ],
)
def test_to_utc_naive_clamps_above_clickhouse_range(dt):
    assert to_utc_naive(dt) == CH_DATETIME64_MAX


def test_clamped_bounds_format_with_four_digit_years():
    """The /usage routes bind strftime output as a String parameter."""
    assert CH_DATETIME64_MIN.strftime("%Y-%m-%d %H:%M:%S") == "1900-01-01 00:00:00"
    assert CH_DATETIME64_MAX.strftime("%Y-%m-%d %H:%M:%S") == "2299-12-31 23:59:59"
