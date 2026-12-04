"""The usage log's reader (``GET /internal/usage/log``) against a live ClickHouse.

The tests write ``usage_log`` rows directly, at chosen times, and run the endpoint's
SQL unmodified. An id counts once per project unless it comes back after the 24 h
lookback, and a trace counts once however many hours its spans span. Summing
consecutive hours is what the billing worker's freeze does, so several tests check
the sum as well as each hour.

Each test writes under its own project ids, and every count is filtered to them, so
the session-wide seed and the other suites' rows never enter a count.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

import pytest

import rest.routers.internal.usage as usage
from db.clickhouse.client import ClickHouseClient

from .conftest import Gateway, _insert, _span

pytestmark = pytest.mark.integration

HOUR = timedelta(hours=1)
# Two days ago on the hour: every row the tests write, lookbacks included, sits well
# inside the log's 62-day TTL, and no other suite writes the log this far back.
H = (datetime.now(UTC) - timedelta(days=2)).replace(minute=0, second=0, microsecond=0)


def _log(project: str, trace_id: str, span_id: str, at: datetime, source: str = "user") -> dict:
    return {
        "recorded_at": at,
        "project_id": project,
        "source": source,
        "trace_id": trace_id,
        "span_id": span_id,
    }


def _read(
    gateway: Gateway, monkeypatch, start: datetime, end: datetime, *projects: str, repeats=False
):
    """The endpoint's counts and repeats, kept to ``projects``."""
    monkeypatch.setattr(usage, "get_clickhouse_client", lambda: ClickHouseClient(gateway.admin))
    result = asyncio.run(usage.get_usage_log_counts(start=start, end=end, repeats=repeats))
    counts = {
        (c.project_id, c.source): (c.traces, c.spans)
        for c in result.counts
        if c.project_id in projects
    }
    if result.repeats is None:
        return counts, None
    return counts, {
        r.project_id: (r.traces, r.spans) for r in result.repeats if r.project_id in projects
    }


def _hourly(gateway, monkeypatch, project: str, first: datetime, hours: int) -> list[tuple]:
    """(traces, spans) for ``project``'s user bucket, one entry per hour from ``first``."""
    out = []
    for i in range(hours):
        start = first + i * HOUR
        counts, _ = _read(gateway, monkeypatch, start, start + HOUR, project)
        out.append(counts.get((project, "user"), (0, 0)))
    return out


def _total(hourly: list[tuple]) -> tuple[int, int]:
    return sum(t for t, _ in hourly), sum(s for _, s in hourly)


def test_a_retry_inside_an_hour_counts_once(gateway, monkeypatch):
    project = "it_reader_retry_in_hour"
    _insert(
        gateway.admin,
        "usage_log",
        [
            _log(project, "t1", "s1", H + timedelta(minutes=10)),
            _log(project, "t1", "s1", H + timedelta(minutes=40)),
        ],
    )

    assert _hourly(gateway, monkeypatch, project, H, 1) == [(1, 1)]


def test_a_retry_across_an_hour_boundary_counts_once(gateway, monkeypatch):
    project = "it_reader_retry_boundary"
    _insert(
        gateway.admin,
        "usage_log",
        [
            _log(project, "t1", "s1", H - timedelta(minutes=10)),
            # The resend lands in the next hour; that hour's lookback already holds it.
            _log(project, "t1", "s1", H + timedelta(minutes=5)),
        ],
    )

    hourly = _hourly(gateway, monkeypatch, project, H - HOUR, 2)

    assert hourly == [(1, 1), (0, 0)]
    assert _total(hourly) == (1, 1)


def test_a_trace_spread_over_hours_counts_once(gateway, monkeypatch):
    project = "it_reader_long_trace"
    _insert(
        gateway.admin,
        "usage_log",
        [
            _log(project, "t1", "s0", H + timedelta(minutes=10)),
            _log(project, "t1", "s1", H + HOUR + timedelta(minutes=10)),
            _log(project, "t1", "s2", H + 2 * HOUR + timedelta(minutes=10)),
            # Hours later, still inside the lookback of the trace's first span.
            _log(project, "t1", "s3", H + 5 * HOUR + timedelta(minutes=10)),
        ],
    )

    hourly = _hourly(gateway, monkeypatch, project, H, 6)

    assert hourly == [(1, 1), (0, 1), (0, 1), (0, 0), (0, 0), (0, 1)]
    assert _total(hourly) == (1, 4)
    # A wider window counts the trace once too.
    counts, _ = _read(gateway, monkeypatch, H, H + 6 * HOUR, project)
    assert counts == {(project, "user"): (1, 4)}


def test_an_id_back_after_25_hours_counts_again_and_is_a_repeat(gateway, monkeypatch):
    project = "it_reader_repeat"
    _insert(
        gateway.admin,
        "usage_log",
        [
            # Back after 25 h: counted in its first hour, and again in H.
            _log(project, "t-back", "s-back", H - timedelta(hours=25)),
            _log(project, "t-back", "s-back", H + timedelta(minutes=10)),
            # Back after 23 h: inside H's lookback, so H does not count it.
            _log(project, "t-near", "s-near", H - timedelta(hours=23)),
            _log(project, "t-near", "s-near", H + timedelta(minutes=10)),
            # First seen in H: new, not a repeat.
            _log(project, "t-new", "s-new", H + timedelta(minutes=10)),
        ],
    )

    first, first_repeats = _read(
        gateway, monkeypatch, H - 25 * HOUR, H - 24 * HOUR, project, repeats=True
    )
    counts, repeats = _read(gateway, monkeypatch, H, H + HOUR, project, repeats=True)

    assert first == {(project, "user"): (1, 1)}
    assert first_repeats == {}
    assert counts == {(project, "user"): (2, 2)}  # t-back and t-new
    assert repeats == {project: (1, 1)}  # t-back only


def test_ids_count_per_project_and_per_source(gateway, monkeypatch):
    project, other = "it_reader_attribution", "it_reader_attribution_other"
    at = H + timedelta(minutes=10)
    _insert(
        gateway.admin,
        "usage_log",
        [
            _log(project, "t-user", "s-user-1", at),
            _log(project, "t-user", "s-user-2", at),
            # Another writer in the same project keeps its own bucket.
            _log(project, "t-agent", "s-agent", at, source="agent"),
            _log(project, "t-detector", "s-detector", at, source="detector"),
            # The same ids in another project are that project's usage, and only its.
            _log(other, "t-user", "s-user-1", at),
        ],
    )

    counts, _ = _read(gateway, monkeypatch, H, H + HOUR, project, other)

    assert counts == {
        (project, "user"): (1, 2),
        (project, "agent"): (1, 1),
        (project, "detector"): (1, 1),
        (other, "user"): (1, 1),
    }


def test_rows_outside_the_window_are_not_counted(gateway, monkeypatch):
    project = "it_reader_edges"
    _insert(
        gateway.admin,
        "usage_log",
        [
            _log(project, "t-before", "s-before", H - timedelta(seconds=1)),
            _log(project, "t-start", "s-start", H),
            _log(project, "t-end", "s-end", H + HOUR),
        ],
    )

    counts, repeats = _read(gateway, monkeypatch, H, H + HOUR, project)

    assert counts == {(project, "user"): (1, 1)}  # t-start only: [start, end)
    assert repeats is None  # not asked for


def test_deleting_spans_after_they_arrive_leaves_the_count_unchanged(gateway, monkeypatch):
    project = "it_reader_delete"
    now = datetime.now(UTC)
    # Wide enough that an insert landing on an hour boundary stays inside.
    start = now.replace(minute=0, second=0, microsecond=0) - HOUR
    end = start + 3 * HOUR
    _insert(gateway.admin, "spans", [_span(project, f"s{i}", "t1", now) for i in range(4)])
    before, _ = _read(gateway, monkeypatch, start, end, project)

    gateway.admin.command(
        "ALTER TABLE spans DELETE WHERE project_id = {p:String}",
        parameters={"p": project},
        settings={"mutations_sync": 2},
    )
    after, _ = _read(gateway, monkeypatch, start, end, project)

    assert before == {(project, "user"): (1, 4)}
    assert after == before
