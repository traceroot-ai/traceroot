"""``GET /internal/usage/log`` without a server: windows, merging, repeats, validation.

The SQL itself runs against a live ClickHouse in
``tests/integration/test_usage_log_reader.py``; this pins what the endpoint sends
and how it combines the counts.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import rest.routers.internal.usage as usage


class _FakeClickHouse:
    """Answers each of the four queries (new ids or repeats, per id column) with canned rows."""

    def __init__(
        self,
        traces: list[tuple],
        spans: list[tuple],
        trace_repeats: list[tuple] | None = None,
        span_repeats: list[tuple] | None = None,
    ):
        self._rows = {
            ("counts", "trace_id"): traces,
            ("counts", "span_id"): spans,
            ("repeats", "trace_id"): trace_repeats or [],
            ("repeats", "span_id"): span_repeats or [],
        }
        self.calls: list[dict] = []

    def query(self, sql: str, parameters: dict):
        column = "trace_id" if "trace_id AS id" in sql else "span_id"
        kind = "counts" if "GROUP BY project_id, source" in sql else "repeats"
        self.calls.append({"kind": kind, "column": column, "sql": sql, **parameters})
        return SimpleNamespace(result_rows=self._rows[(kind, column)])


def _call(monkeypatch, ch: _FakeClickHouse, start: datetime, end: datetime, **kw):
    monkeypatch.setattr(usage, "get_clickhouse_client", lambda: ch)
    return asyncio.run(usage.get_usage_log_counts(start=start, end=end, **kw))


START = datetime(2026, 12, 3, 10, tzinfo=UTC)


def test_counts_are_merged_per_project_and_source(monkeypatch):
    ch = _FakeClickHouse(
        traces=[("p1", "user", 2), ("p2", "agent", 1)],
        spans=[("p1", "user", 5), ("p1", "agent", 3), ("p2", "agent", 4)],
    )

    result = _call(monkeypatch, ch, START, START + timedelta(hours=1), repeats=False)

    assert [c.model_dump() for c in result.counts] == [
        {"project_id": "p1", "source": "agent", "traces": 0, "spans": 3},
        {"project_id": "p1", "source": "user", "traces": 2, "spans": 5},
        {"project_id": "p2", "source": "agent", "traces": 1, "spans": 4},
    ]
    # Repeats cost a read of the whole log: never unless asked for.
    assert result.repeats is None
    assert [c["kind"] for c in ch.calls] == ["counts", "counts"]


def test_the_lookback_ends_where_the_window_starts_in_utc(monkeypatch):
    ch = _FakeClickHouse(traces=[], spans=[])
    # 05:00 at UTC-5 is 10:00 UTC.
    start = datetime(2026, 12, 3, 5, tzinfo=timezone(timedelta(hours=-5)))

    _call(monkeypatch, ch, start, start + timedelta(hours=1), repeats=True)

    assert {(c["kind"], c["column"]) for c in ch.calls} == {
        ("counts", "trace_id"),
        ("counts", "span_id"),
        ("repeats", "trace_id"),
        ("repeats", "span_id"),
    }
    for call in ch.calls:
        assert call["start"] == "2026-12-03 10:00:00"
        assert call["end"] == "2026-12-03 11:00:00"
        assert call["lookback"] == "2026-12-02 10:00:00"


def test_repeats_are_merged_per_project_when_asked_for(monkeypatch):
    ch = _FakeClickHouse(
        traces=[("p1", "user", 3), ("p2", "user", 1)],
        spans=[("p1", "user", 9), ("p2", "user", 2)],
        trace_repeats=[("p1", 1)],
        span_repeats=[("p1", 2), ("p2", 1)],
    )

    result = _call(monkeypatch, ch, START, START + timedelta(days=1), repeats=True)

    assert [r.model_dump() for r in result.repeats] == [
        {"project_id": "p1", "traces": 1, "spans": 2},
        {"project_id": "p2", "traces": 0, "spans": 1},
    ]
    # The counts are the same with or without repeats.
    assert [(c.project_id, c.traces, c.spans) for c in result.counts] == [
        ("p1", 3, 9),
        ("p2", 1, 2),
    ]


def test_repeats_look_before_the_lookback_only_among_the_window_s_new_ids(monkeypatch):
    ch = _FakeClickHouse(traces=[], spans=[])

    _call(monkeypatch, ch, START, START + timedelta(hours=1), repeats=True)

    for call in (c for c in ch.calls if c["kind"] == "repeats"):
        sql = " ".join(call["sql"].split())
        # Ids counted in the window (new there, none in the lookback) ...
        assert "NOT IN ( SELECT project_id, " in sql
        # ... that the log also holds from any time before the lookback.
        assert "WHERE recorded_at < {lookback:String}" in sql


def test_an_empty_window_is_rejected(monkeypatch):
    ch = _FakeClickHouse(traces=[], spans=[])

    with pytest.raises(HTTPException) as raised:
        _call(monkeypatch, ch, START, START, repeats=False)

    assert raised.value.status_code == 400
    assert ch.calls == []


def test_a_window_that_ends_before_it_starts_is_rejected(monkeypatch):
    ch = _FakeClickHouse(traces=[], spans=[])

    with pytest.raises(HTTPException) as raised:
        _call(monkeypatch, ch, START, START - timedelta(hours=1), repeats=False)

    assert raised.value.status_code == 400
    assert ch.calls == []
