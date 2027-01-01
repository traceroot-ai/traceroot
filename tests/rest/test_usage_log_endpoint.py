"""Internal usage endpoints without a server.

For usage logs, check query bounds, scheduling and how counts are combined.
``tests/integration/test_usage_log_reader.py`` exercises the log SQL on ClickHouse.
For stored totals and details, check only the thread scheduling here.
"""

from __future__ import annotations

import asyncio
import threading
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import rest.routers.internal.usage as usage

# The billing worker abandons a ledger request after this long
# (LEDGER_REQUEST_TIMEOUT_MS in frontend/worker/src/ee/billing/usageLedger.ts).
WORKER_TIMEOUT_S = 120


class _FakeClickHouse:
    """Answers each query (new ids or repeats, per id column) with canned rows."""

    def __init__(
        self,
        traces: list[tuple] | None = None,
        spans: list[tuple] | None = None,
        trace_repeats: list[tuple] | None = None,
        span_repeats: list[tuple] | None = None,
    ):
        self._rows = {
            ("counts", "trace_id"): traces or [],
            ("counts", "span_id"): spans or [],
            ("repeats", "trace_id"): trace_repeats or [],
            ("repeats", "span_id"): span_repeats or [],
        }
        self.calls: list[dict] = []

    def query(self, sql: str, parameters: dict, settings=None):
        column = "trace_id" if "trace_id" in sql else "span_id"
        kind = "repeats" if "ARRAY JOIN" in sql else "counts"
        self.calls.append(
            {
                "kind": kind,
                "column": column,
                "sql": sql,
                "settings": settings,
                "thread": threading.get_ident(),
                **parameters,
            }
        )
        return SimpleNamespace(result_rows=self._rows[(kind, column)])


def _counts(monkeypatch, ch: _FakeClickHouse, start: datetime, end: datetime):
    monkeypatch.setattr(usage, "get_clickhouse_client", lambda: ch)
    return asyncio.run(usage.get_usage_log_counts(start=start, end=end))


def _repeats(monkeypatch, ch: _FakeClickHouse, start: datetime, end: datetime):
    monkeypatch.setattr(usage, "get_clickhouse_client", lambda: ch)
    return asyncio.run(usage.get_usage_log_repeats(start=start, end=end))


START = datetime(2026, 12, 3, 10, tzinfo=UTC)
READS = pytest.mark.parametrize("read", [_counts, _repeats], ids=["counts", "repeats"])


def test_counts_are_merged_per_project_and_source(monkeypatch):
    ch = _FakeClickHouse(
        traces=[("p1", "user", 2), ("p2", "agent", 1)],
        spans=[("p1", "user", 5), ("p1", "agent", 3), ("p2", "agent", 4)],
    )

    result = _counts(monkeypatch, ch, START, START + timedelta(hours=1))

    assert [c.model_dump() for c in result.counts] == [
        {"project_id": "p1", "source": "agent", "traces": 0, "spans": 3},
        {"project_id": "p1", "source": "user", "traces": 2, "spans": 5},
        {"project_id": "p2", "source": "agent", "traces": 1, "spans": 4},
    ]
    # The repeats read the log's whole history: never as part of the counts.
    assert [(c["kind"], c["column"]) for c in ch.calls] == [
        ("counts", "trace_id"),
        ("counts", "span_id"),
    ]


def test_fractional_start_moves_the_lookback_with_the_window(monkeypatch):
    ch = _FakeClickHouse()
    start = START + timedelta(microseconds=1)
    _counts(monkeypatch, ch, start, start + timedelta(seconds=1))
    assert len(ch.calls) == 2
    for call in ch.calls:
        assert call["start"] == "2026-12-03 10:00:01"
        assert call["end"] == "2026-12-03 10:00:02"
        assert call["lookback"] == "2026-12-02 10:00:01"


@READS
@pytest.mark.parametrize(
    "start", [datetime.min, datetime.min.replace(tzinfo=timezone(timedelta(hours=1)))]
)
def test_unrepresentable_log_history_is_rejected_before_query(monkeypatch, read, start):
    ch = _FakeClickHouse()
    with pytest.raises(HTTPException) as raised:
        read(monkeypatch, ch, start, START)
    assert raised.value.status_code == 400
    assert ch.calls == []


def test_unrepresentable_log_end_is_rejected_before_query(monkeypatch):
    ch = _FakeClickHouse()
    with pytest.raises(HTTPException) as raised:
        _counts(monkeypatch, ch, START, datetime.max)
    assert raised.value.status_code == 400
    assert ch.calls == []


def test_the_lookback_ends_where_the_window_starts_in_utc(monkeypatch):
    ch = _FakeClickHouse()
    # 05:00 at UTC-5 is 10:00 UTC.
    start = datetime(2026, 12, 3, 5, tzinfo=timezone(timedelta(hours=-5)))

    _counts(monkeypatch, ch, start, start + timedelta(hours=1))

    for call in ch.calls:
        assert call["start"] == "2026-12-03 10:00:00"
        assert call["end"] == "2026-12-03 11:00:00"
        assert call["lookback"] == "2026-12-02 10:00:00"


def test_repeats_are_merged_per_project_and_skip_the_counts(monkeypatch):
    ch = _FakeClickHouse(
        traces=[("p1", "user", 3)],
        trace_repeats=[("p1", 1)],
        span_repeats=[("p1", 2), ("p2", 1)],
    )

    result = _repeats(monkeypatch, ch, START, START + timedelta(days=1))

    assert [r.model_dump() for r in result.repeats] == [
        {"project_id": "p1", "traces": 1, "spans": 2},
        {"project_id": "p2", "traces": 0, "spans": 1},
    ]
    assert [(c["kind"], c["column"]) for c in ch.calls] == [
        ("repeats", "trace_id"),
        ("repeats", "span_id"),
    ]


def test_repeats_list_each_window_id_s_hours_over_the_log_s_history(monkeypatch):
    ch = _FakeClickHouse()

    _repeats(monkeypatch, ch, START, START + timedelta(days=1))

    for call in ch.calls:
        assert call["start"] == "2026-12-03 10:00:00"
        assert call["end"] == "2026-12-04 10:00:00"
        # The log's TTL less a day, the freeze's own reach.
        assert call["history_start"] == "2026-10-03 10:00:00"
        sql = " ".join(call["sql"].split())
        assert "arraySort(groupUniqArray(toStartOfHour(recorded_at))) AS hours" in sql
        # An hour in the window, counted (the hour before it is over 24 h earlier),
        # and with an earlier hour to repeat.
        assert "WHERE i > 1 AND hours[i] >= {start:String}" in sql
        assert "AND hours[i - 1] < hours[i] - INTERVAL 24 HOUR" in sql


@READS
def test_every_read_is_bounded_within_the_worker_s_timeout(monkeypatch, read):
    ch = _FakeClickHouse()

    read(monkeypatch, ch, START, START + timedelta(hours=1))

    assert len(ch.calls) == 2
    for call in ch.calls:
        assert call["settings"] == usage.USAGE_LOG_READ_SETTINGS
    settings = usage.USAGE_LOG_READ_SETTINGS
    assert settings["readonly"] == 1
    assert settings["max_memory_usage"] > settings["max_bytes_before_external_group_by"]
    # Both of a request's queries end before the worker stops waiting for it.
    assert 2 * settings["max_execution_time"] < WORKER_TIMEOUT_S


@READS
def test_reads_run_off_the_event_loop(monkeypatch, read):
    ch = _FakeClickHouse()
    loop_thread = threading.get_ident()  # asyncio.run drives the loop on this thread

    read(monkeypatch, ch, START, START + timedelta(hours=1))

    assert ch.calls
    assert all(call["thread"] != loop_thread for call in ch.calls)


@pytest.mark.parametrize(
    ("read", "query_count"), [(usage.get_usage_total, 1), (usage.get_usage_details, 2)]
)
def test_stored_usage_reads_run_off_the_event_loop(monkeypatch, read, query_count):
    ch = _FakeClickHouse()
    loop_thread = threading.get_ident()
    monkeypatch.setattr(usage, "get_clickhouse_client", lambda: ch)

    asyncio.run(read("p1", START, START + timedelta(hours=1)))

    assert len(ch.calls) == query_count
    assert all(call["thread"] != loop_thread for call in ch.calls)


@pytest.mark.parametrize(
    "start, end",
    [
        (START + timedelta(minutes=30), START + timedelta(hours=2)),
        (START, START + timedelta(hours=1, seconds=1)),
        # 10:00 at UTC+05:30 is 04:30 UTC.
        (
            datetime(2026, 12, 3, 10, tzinfo=timezone(timedelta(hours=5, minutes=30))),
            datetime(2026, 12, 4, 10, tzinfo=timezone(timedelta(hours=5, minutes=30))),
        ),
    ],
    ids=["start", "end", "on-the-hour-only-off-utc"],
)
def test_repeats_reject_a_window_off_the_hour(monkeypatch, start, end):
    ch = _FakeClickHouse()

    with pytest.raises(HTTPException) as raised:
        _repeats(monkeypatch, ch, start, end)

    assert raised.value.status_code == 400
    assert ch.calls == []


@READS
@pytest.mark.parametrize("hours", [0, -1], ids=["empty", "inverted"])
def test_a_window_that_does_not_end_after_it_starts_is_rejected(monkeypatch, read, hours):
    ch = _FakeClickHouse()

    with pytest.raises(HTTPException) as raised:
        read(monkeypatch, ch, START, START + timedelta(hours=hours))

    assert raised.value.status_code == 400
    assert ch.calls == []
