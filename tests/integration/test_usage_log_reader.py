"""The usage log's readers (``GET /internal/usage/log`` and ``/usage/log/repeats``)
against a live ClickHouse.

The tests write ``usage_log`` rows directly, at chosen times, and run the endpoints'
SQL unmodified. An id counts once per project unless it comes back after the 24 h
lookback, and a trace counts once however many hours its spans span. Summing
consecutive hours is what the billing worker's freeze does, so several tests check
the sum as well as each hour. A repeat is an id counted in an hour although the log
holds it from earlier, and a window's repeats are the sum of its hours' repeats.

Each test writes under its own project ids, and every count is filtered to them, so
the session-wide seed and the other suites' rows never enter a count.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

import pytest

import rest.routers.internal.usage as usage
from db.clickhouse.client import ClickHouseClient

from .conftest import Gateway, _insert, _span, _trace

pytestmark = pytest.mark.integration

HOUR = timedelta(hours=1)
# Two days ago on the hour: every row the tests write, lookbacks included, sits well
# inside the log's 62-day TTL, and no other suite writes the log this far back.
H = (datetime.now(UTC) - timedelta(days=2)).replace(minute=0, second=0, microsecond=0)
# A UTC day for the daily repeats, three days back so its history fits the same way.
D = (datetime.now(UTC) - timedelta(days=3)).replace(hour=0, minute=0, second=0, microsecond=0)


def _log(project: str, trace_id: str, span_id: str, at: datetime, source: str = "user") -> dict:
    return {
        "recorded_at": at,
        "project_id": project,
        "source": source,
        "trace_id": trace_id,
        "span_id": span_id,
    }


def _use(gateway: Gateway, monkeypatch) -> None:
    monkeypatch.setattr(usage, "get_clickhouse_client", lambda: ClickHouseClient(gateway.admin))


def _read(gateway: Gateway, monkeypatch, start: datetime, end: datetime, *projects: str):
    """``/usage/log``'s counts, kept to ``projects``."""
    _use(gateway, monkeypatch)
    result = asyncio.run(usage.get_usage_log_counts(start=start, end=end))
    return {
        (c.project_id, c.source): (c.traces, c.spans)
        for c in result.counts
        if c.project_id in projects
    }


def _repeats(gateway: Gateway, monkeypatch, start: datetime, end: datetime, *projects: str):
    """``/usage/log/repeats``, kept to ``projects``."""
    _use(gateway, monkeypatch)
    result = asyncio.run(usage.get_usage_log_repeats(start=start, end=end))
    return {r.project_id: (r.traces, r.spans) for r in result.repeats if r.project_id in projects}


def _hourly(gateway, monkeypatch, project: str, first: datetime, hours: int) -> list[tuple]:
    """(traces, spans) for ``project``'s user bucket, one entry per hour from ``first``."""
    out = []
    for i in range(hours):
        start = first + i * HOUR
        counts = _read(gateway, monkeypatch, start, start + HOUR, project)
        out.append(counts.get((project, "user"), (0, 0)))
    return out


def _hourly_repeats(gateway, monkeypatch, project: str, day: datetime) -> dict[int, tuple]:
    """``project``'s repeats in each of the day's hours that has any, by hour of day."""
    out = {}
    for i in range(24):
        start = day + i * HOUR
        repeats = _repeats(gateway, monkeypatch, start, start + HOUR, project)
        if project in repeats:
            out[i] = repeats[project]
    return out


def _total(hourly: list[tuple]) -> tuple[int, int]:
    return sum(t for t, _ in hourly), sum(s for _, s in hourly)


def test_fractional_window_uses_stored_log_seconds(gateway, monkeypatch):
    project = "it_usage_fractional_log"
    start = H + timedelta(microseconds=1)
    end = start + timedelta(seconds=1)
    # The first row precedes the window. Only the second and third belong to it.
    _insert(
        gateway.admin,
        "usage_log",
        [
            _log(project, "before", "s0", H),
            _log(project, "a", "s1", H + timedelta(seconds=1)),
            _log(project, "b", "s2", H + timedelta(seconds=1)),
        ],
    )
    assert _read(gateway, monkeypatch, start, end, project) == {(project, "user"): (2, 2)}


def test_fractional_usage_window_includes_only_matching_milliseconds(gateway, monkeypatch):
    project = "it_usage_fractional"
    _use(gateway, monkeypatch)
    for ms in (199, 200, 399, 400):
        at = H + timedelta(milliseconds=ms)
        tid = str(ms)
        trace = _trace(project, tid, at)
        span = _span(project, tid, tid, at)
        _insert(gateway.admin, "traces", [dict(trace, ch_create_time=at)])
        _insert(gateway.admin, "spans", [dict(span, ch_create_time=at)])
        run = dict(project_id=project, detector_id="d", run_id=tid, trace_id=tid, timestamp=at)
        _insert(gateway.admin, "detector_runs", [run])

    start = H + timedelta(microseconds=199999)
    end = H + timedelta(milliseconds=400)
    total = asyncio.run(usage.get_usage_total(project, start, end))
    details = asyncio.run(usage.get_usage_details(project, start, end))
    assert (details.traces, details.spans, details.detector_runs) == (2, 2, 2)
    assert total.total_events == 4
    assert (details.by_source["user"].traces, details.by_source["user"].spans) == (2, 2)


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
    counts = _read(gateway, monkeypatch, H, H + 6 * HOUR, project)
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

    first = _read(gateway, monkeypatch, H - 25 * HOUR, H - 24 * HOUR, project)
    first_repeats = _repeats(gateway, monkeypatch, H - 25 * HOUR, H - 24 * HOUR, project)
    counts = _read(gateway, monkeypatch, H, H + HOUR, project)
    repeats = _repeats(gateway, monkeypatch, H, H + HOUR, project)

    assert first == {(project, "user"): (1, 1)}
    assert first_repeats == {}
    assert counts == {(project, "user"): (2, 2)}  # t-back and t-new
    assert repeats == {project: (1, 1)}  # t-back only


def test_a_repeat_whose_earlier_sighting_was_the_day_before_counts_in_the_day(gateway, monkeypatch):
    project = "it_reader_repeat_day_before"
    _insert(
        gateway.admin,
        "usage_log",
        [
            # Back after 29 h: its earlier sighting falls in the 24 h before the day,
            # but not in the 24 h before its own hour.
            _log(project, "t-daily", "s-daily", D - 19 * HOUR),
            _log(project, "t-daily", "s-daily", D + 10 * HOUR + timedelta(minutes=5)),
            # Back after three days.
            _log(project, "t-old", "s-old", D - 62 * HOUR),
            _log(project, "t-old", "s-old", D + 11 * HOUR + timedelta(minutes=5)),
        ],
    )

    # The freeze counts each again in its hour.
    assert _hourly(gateway, monkeypatch, project, D + 10 * HOUR, 2) == [(1, 1), (1, 1)]
    assert _hourly_repeats(gateway, monkeypatch, project, D) == {10: (1, 1), 11: (1, 1)}
    # The day's read finds both.
    assert _repeats(gateway, monkeypatch, D, D + 24 * HOUR, project) == {project: (2, 2)}


def test_the_day_s_repeats_are_the_sum_of_its_hourly_repeats(gateway, monkeypatch):
    project = "it_reader_repeat_sum"
    minutes = timedelta(minutes=1)
    _insert(
        gateway.admin,
        "usage_log",
        [
            # Counted three times, 25 h apart: a repeat on the day before, and on the day.
            _log(project, "t-a", "s-a", D - 48 * HOUR + 30 * minutes),
            _log(project, "t-a", "s-a", D - 23 * HOUR + 30 * minutes),
            _log(project, "t-a", "s-a", D + 3 * HOUR + 30 * minutes),
            # 24 h 01 m apart, 25 h apart by the hour: back after the lookback, a repeat.
            _log(project, "t-b", "s-b", D - 24 * HOUR + 59 * minutes),
            _log(project, "t-b", "s-b", D + HOUR),
            # 23 h 01 m apart, 24 h apart by the hour: inside the lookback, not counted.
            _log(project, "t-c", "s-c", D - 23 * HOUR + 59 * minutes),
            _log(project, "t-c", "s-c", D + HOUR),
            # Back after five days, twice in the same hour: one repeat.
            _log(project, "t-d", "s-d", D - 108 * HOUR),
            _log(project, "t-d", "s-d", D + 23 * HOUR + 10 * minutes),
            _log(project, "t-d", "s-d", D + 23 * HOUR + 40 * minutes),
            # A repeat at 06:00, then back again 14 h later: counted once, at 06:00.
            _log(project, "t-e", "s-e", D - 48 * HOUR + 6 * HOUR),
            _log(project, "t-e", "s-e", D + 6 * HOUR + 30 * minutes),
            _log(project, "t-e", "s-e", D + 20 * HOUR),
            # First seen on the day: counted, not a repeat.
            _log(project, "t-f", "s-f", D + 2 * HOUR),
            # Back after 23 h: not counted.
            _log(project, "t-g", "s-g", D - 2 * HOUR),
            _log(project, "t-g", "s-g", D + 21 * HOUR),
        ],
    )

    hourly = _hourly_repeats(gateway, monkeypatch, project, D)
    day = _repeats(gateway, monkeypatch, D, D + 24 * HOUR, project)

    assert hourly == {1: (1, 1), 3: (1, 1), 6: (1, 1), 23: (1, 1)}  # b, a, e, d
    assert day == {project: _total(list(hourly.values()))} == {project: (4, 4)}
    # Each is among the ids the freeze counts on the day: a, b, d, e and f.
    assert _total(_hourly(gateway, monkeypatch, project, D, 24)) == (5, 5)


def test_an_id_with_no_earlier_sighting_is_not_a_repeat(gateway, monkeypatch):
    project = "it_reader_no_repeat"
    _insert(
        gateway.admin,
        "usage_log",
        [
            _log(project, "t1", "s1", D + 2 * HOUR),
            # Again later on the day, inside the lookback: not counted again.
            _log(project, "t1", "s1", D + 5 * HOUR),
            # Back the next day after 25 h: that sighting is the repeat, not the first.
            _log(project, "t1", "s1", D + 30 * HOUR),
            _log(project, "t2", "s2", D + 10 * HOUR),
        ],
    )

    assert _total(_hourly(gateway, monkeypatch, project, D, 24)) == (2, 2)
    assert _hourly_repeats(gateway, monkeypatch, project, D) == {}
    assert _repeats(gateway, monkeypatch, D, D + 24 * HOUR, project) == {}
    assert _repeats(gateway, monkeypatch, D + 24 * HOUR, D + 48 * HOUR, project) == {
        project: (1, 1)
    }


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

    counts = _read(gateway, monkeypatch, H, H + HOUR, project, other)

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

    counts = _read(gateway, monkeypatch, H, H + HOUR, project)

    assert counts == {(project, "user"): (1, 1)}  # t-start only: [start, end)


def test_deleting_spans_after_they_arrive_leaves_the_count_unchanged(gateway, monkeypatch):
    project = "it_reader_delete"
    now = datetime.now(UTC)
    # Wide enough that an insert landing on an hour boundary stays inside.
    start = now.replace(minute=0, second=0, microsecond=0) - HOUR
    end = start + 3 * HOUR
    _insert(gateway.admin, "spans", [_span(project, f"s{i}", "t1", now) for i in range(4)])
    before = _read(gateway, monkeypatch, start, end, project)

    gateway.admin.command(
        "ALTER TABLE spans DELETE WHERE project_id = {p:String}",
        parameters={"p": project},
        settings={"mutations_sync": 2},
    )
    stored = gateway.admin.query(
        "SELECT count() FROM spans WHERE project_id = {p:String}", parameters={"p": project}
    ).result_rows[0][0]
    after = _read(gateway, monkeypatch, start, end, project)

    assert stored == 0, "the delete did not remove the spans"
    assert before == {(project, "user"): (1, 4)}
    assert after == before
