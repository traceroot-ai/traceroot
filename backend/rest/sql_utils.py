"""Shared helpers for building ClickHouse parameterized queries.

These are cross-module utilities — both `services/trace_reader.py` and
`routers/internal/detectors.py` rely on them, so the helpers live in a feature-neutral
spot rather than as private symbols inside any one caller.
"""

from datetime import UTC, datetime, timedelta

# The range ClickHouse DateTime64 stores; it saturates values outside it.
CH_DATETIME64_MIN = datetime(1900, 1, 1)
CH_DATETIME64_MAX = datetime(2299, 12, 31, 23, 59, 59, 999000)


def to_utc_naive(dt: datetime) -> datetime:
    """Convert datetime to UTC naive datetime for ClickHouse comparison.

    ClickHouse `DateTime64` parameters expect timezone-naive values; FastAPI's
    auto-parser hands us aware values when the client passes an offset/Z suffix.
    Drop the offset after normalizing to UTC, then clamp to the range
    ClickHouse stores (1900-01-01 to 2299-12-31), which it would saturate to
    anyway. Clamping keeps far-off bounds bindable: on Linux, strftime (used
    by clickhouse-connect and our own string params) writes a year below 1000
    without zero padding ("1-01-01"), which ClickHouse cannot parse, and an
    offset instant past datetime's own range (0001-01-01T00:00+01:00) makes
    astimezone raise OverflowError.
    """
    if dt.tzinfo is not None:
        try:
            dt = dt.astimezone(UTC).replace(tzinfo=None)
        except OverflowError:
            return CH_DATETIME64_MIN if dt.utcoffset() > timedelta(0) else CH_DATETIME64_MAX
    return min(max(dt, CH_DATETIME64_MIN), CH_DATETIME64_MAX)


def escape_ilike(value: str) -> str:
    """Escape ClickHouse ILIKE wildcards (`%`, `_`) plus the escape char itself.

    ClickHouse ILIKE treats `%` and `_` as wildcards and uses backslash as the
    default escape character. Wrapping user input through this function makes
    those characters match literally instead — e.g. searching for "100%" hits
    rows literally containing "100%", not every row containing "100".
    """
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
