"""The insert helpers split a batch so no INSERT touches too many monthly partitions.

``traces`` and ``spans`` are partitioned by ``toYYYYMM`` of the start time, and
ClickHouse refuses a whole INSERT whose rows fall in more than 100 partitions, so
one batch with spans across many months used to lose every span in it.
"""

from datetime import UTC, datetime, timedelta, timezone
from typing import Any
from unittest.mock import MagicMock

from db.clickhouse.client import MAX_MONTHS_PER_INSERT, ClickHouseClient


def _months_from(n: int) -> list[datetime]:
    """The first day of n consecutive months, starting January 2010."""
    return [datetime(2010 + k // 12, k % 12 + 1, 1, tzinfo=UTC) for k in range(n)]


def _span(span_id: str, start: datetime) -> dict[str, Any]:
    return {
        "span_id": span_id,
        "trace_id": "trace-1",
        "project_id": "proj-1",
        "span_start_time": start,
        "name": "step",
        "span_kind": "SPAN",
    }


def _trace(trace_id: str, start: datetime) -> dict[str, Any]:
    return {
        "trace_id": trace_id,
        "project_id": "proj-1",
        "trace_start_time": start,
        "name": "root",
    }


def _inserts(internal: MagicMock, column: str) -> list[list[Any]]:
    """The named column of each recorded insert, one list per insert."""
    out = []
    for call in internal.insert.call_args_list:
        rows, columns = call[0][1], call[1]["column_names"]
        out.append([row[columns.index(column)] for row in rows])
    return out


def _month(value: datetime) -> tuple[int, int]:
    value = value.astimezone(UTC)
    return value.year, value.month


class TestSpanChunks:
    def test_one_month_is_one_insert(self):
        internal = MagicMock()
        now = datetime(2026, 12, 8, tzinfo=UTC)
        ClickHouseClient(internal).insert_spans_batch([_span(f"s{i}", now) for i in range(10)])
        assert internal.insert.call_count == 1

    def test_many_months_split_under_the_limit_and_keep_every_span(self):
        internal = MagicMock()
        now = datetime(2026, 12, 8, tzinfo=UTC)
        spans = [_span(f"now{i}", now) for i in range(10)]
        spans += [_span(f"old{k}", start) for k, start in enumerate(_months_from(150))]

        ClickHouseClient(internal).insert_spans_batch(spans)

        ids = _inserts(internal, "span_id")
        starts = _inserts(internal, "span_start_time")
        assert len(ids) > 1
        for chunk in starts:
            assert len({_month(s) for s in chunk}) <= MAX_MONTHS_PER_INSERT
        written = [i for chunk in ids for i in chunk]
        assert sorted(written) == sorted(s["span_id"] for s in spans)

    def test_months_are_counted_in_utc(self):
        # 23:30 on 31 Jan at UTC-5 is 04:30 on 1 Feb UTC.
        internal = MagicMock()
        minus5 = timezone(timedelta(hours=-5))
        late_january = datetime(2010, 1, 31, 23, 30, tzinfo=minus5)
        # MAX_MONTHS_PER_INSERT months from February 2010, so January 2010 is not one of them.
        months = _months_from(MAX_MONTHS_PER_INSERT + 1)[1:]
        spans = [_span(f"s{k}", start) for k, start in enumerate(months)]
        spans.append(_span("edge", late_january))

        ClickHouseClient(internal).insert_spans_batch(spans)

        # In UTC the edge span is in February, already counted, so one insert is enough.
        assert internal.insert.call_count == 1


class TestTraceChunks:
    def test_many_months_split_under_the_limit_and_keep_every_trace(self):
        internal = MagicMock()
        traces = [_trace(f"t{k}", start) for k, start in enumerate(_months_from(150))]

        ClickHouseClient(internal).insert_traces_batch(traces)

        ids = _inserts(internal, "trace_id")
        starts = _inserts(internal, "trace_start_time")
        assert len(ids) == 3
        for chunk in starts:
            assert len({_month(s) for s in chunk}) <= MAX_MONTHS_PER_INSERT
        assert sorted(i for chunk in ids for i in chunk) == sorted(t["trace_id"] for t in traces)
