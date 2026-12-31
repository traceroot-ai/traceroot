"""Usage metering reads for billing."""

import asyncio
from datetime import datetime, timedelta
from types import MappingProxyType
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from db.clickhouse.client import get_clickhouse_client
from db.clickhouse.query_settings import READ_QUERY_SETTINGS
from rest.routers.internal.auth import verify_internal_secret
from rest.services.usage_counts import QUALIFYING_RUN, detector_run_versions
from rest.sql_utils import to_utc_naive

router = APIRouter()


class UsageTotalResponse(BaseModel):
    total_events: int


class SourceCount(BaseModel):
    traces: int = 0
    spans: int = 0


class UsageDetailsResponse(BaseModel):
    traces: int
    spans: int
    detector_runs: int = 0
    # Attribution/display only: splits the same rows by writer so the billing
    # tab can show customers which rows are theirs. The Free ingestion cap,
    # quota notifier and Stripe quantity all read the unfiltered totals above
    # (every stored row, whoever wrote it — 747562e2).
    by_source: dict[str, SourceCount] = {}


def _empty_breakdown() -> dict[str, SourceCount]:
    # Always seed all three buckets so every response has the same shape and
    # consumers can index a bucket before its first row exists.
    return {s: SourceCount() for s in ("user", "detector", "agent")}


def _usage_bound(value: datetime, *, log: bool = False) -> str:
    """First representable timestamp at or after either bound of a [start, end) read."""
    # usage_log records whole seconds. Ingestion and detector tables store milliseconds.
    tick_us = 1_000_000 if log else 1_000
    try:
        stamp = to_utc_naive(value)
        stamp += timedelta(microseconds=-stamp.microsecond % tick_us)
    except OverflowError as exc:
        raise HTTPException(status_code=400, detail="Usage bound is out of range") from exc
    return stamp.isoformat(" ", timespec="milliseconds" if stamp.microsecond else "seconds")


@router.get(
    "/usage/total",
    response_model=UsageTotalResponse,
    dependencies=[Depends(verify_internal_secret)],
)
async def get_usage_total(
    project_ids: str = Query(..., description="Comma-separated list of project IDs"),
    start: datetime = Query(..., description="Start of interval (ISO format)"),
    end: datetime = Query(..., description="End of interval (ISO format)"),
) -> UsageTotalResponse:
    """Get total usage for specific projects in a time interval."""
    project_id_list = [p.strip() for p in project_ids.split(",") if p.strip()]

    if not project_id_list:
        return UsageTotalResponse(total_events=0)

    return await asyncio.to_thread(_read_usage_total, project_id_list, start, end)


def _read_usage_total(
    project_id_list: list[str], start: datetime, end: datetime
) -> UsageTotalResponse:
    ch = get_clickhouse_client()

    start_str = _usage_bound(start)
    end_str = _usage_bound(end)

    # An ID can be exported to multiple projects. Deduplicate pre-merge
    # versions within each project, as the usage log does.
    result = ch.query(
        """
        SELECT (
            (SELECT uniqExact(project_id, trace_id) FROM traces
             WHERE project_id IN {project_ids:Array(String)}
               AND ch_create_time >= {start:String}
               AND ch_create_time < {end:String})
          + (SELECT uniqExact(project_id, span_id) FROM spans
             WHERE project_id IN {project_ids:Array(String)}
               AND ch_create_time >= {start:String}
               AND ch_create_time < {end:String})
        ) as total
        """,
        parameters={
            "project_ids": project_id_list,
            "start": start_str,
            "end": end_str,
        },
    )

    total = int(result.result_rows[0][0]) if result.result_rows else 0
    return UsageTotalResponse(total_events=total)


@router.get(
    "/usage/details",
    response_model=UsageDetailsResponse,
    dependencies=[Depends(verify_internal_secret)],
)
async def get_usage_details(
    project_ids: str = Query(..., description="Comma-separated list of project IDs"),
    start: datetime = Query(..., description="Start of interval (ISO format)"),
    end: datetime = Query(..., description="End of interval (ISO format)"),
) -> UsageDetailsResponse:
    """Get detailed usage (traces and spans separately) for specific projects."""
    project_id_list = [p.strip() for p in project_ids.split(",") if p.strip()]

    if not project_id_list:
        return UsageDetailsResponse(
            traces=0, spans=0, detector_runs=0, by_source=_empty_breakdown()
        )

    return await asyncio.to_thread(_read_usage_details, project_id_list, start, end)


def _read_usage_details(
    project_id_list: list[str], start: datetime, end: datetime
) -> UsageDetailsResponse:
    ch = get_clickhouse_client()

    start_str = _usage_bound(start)
    end_str = _usage_bound(end)

    # One scan per table, grouped by writer. The totals are the sum of the
    # buckets: an id within its project belongs to one source, so the sum is
    # exact, and the breakdown costs nothing beyond the count it replaces.
    # uniqExact dedups pre-merge ReplacingMergeTree rows (a single trace can
    # have multiple rows until background merge runs, e.g. on status update);
    # it is faster than count(DISTINCT ...) in ClickHouse with identical results.
    # No WHERE on source, ever: storage is billed whoever produced it (747562e2).
    breakdown_result = ch.query(
        """
        SELECT source, uniqExact(project_id, trace_id) AS traces, 0 AS spans
        FROM traces
        WHERE project_id IN {project_ids:Array(String)}
          AND ch_create_time >= {start:String}
          AND ch_create_time < {end:String}
        GROUP BY source
        UNION ALL
        SELECT source, 0 AS traces, uniqExact(project_id, span_id) AS spans
        FROM spans
        WHERE project_id IN {project_ids:Array(String)}
          AND ch_create_time >= {start:String}
          AND ch_create_time < {end:String}
        GROUP BY source
        """,
        parameters={"project_ids": project_id_list, "start": start_str, "end": end_str},
    )
    by_source = _empty_breakdown()
    for source, t, s in breakdown_result.result_rows:
        bucket = by_source.setdefault(str(source), SourceCount())
        bucket.traces += int(t)
        bucket.spans += int(s)
    traces = sum(b.traces for b in by_source.values())
    spans = sum(b.spans for b in by_source.values())

    # Detector runs: count scans recorded by the detector worker (BYOK + system
    # source both count toward Free-plan hard cap).
    # How a run counts: `rest/services/usage_counts.py`.
    run_versions = detector_run_versions("project_id IN {project_ids:Array(String)}")
    detector_runs_result = ch.query(
        f"""
        SELECT count() AS total
        FROM ({run_versions})
        WHERE ts >= {{start:String}}
          AND ts < {{end:String}}
          AND {QUALIFYING_RUN}
        """,
        parameters={
            "project_ids": project_id_list,
            "start": start_str,
            "end": end_str,
        },
    )
    detector_runs = (
        int(detector_runs_result.result_rows[0][0]) if detector_runs_result.result_rows else 0
    )

    return UsageDetailsResponse(
        traces=traces, spans=spans, detector_runs=detector_runs, by_source=by_source
    )


# How far back an id is looked for before it counts again. A span or trace seen
# in the window is new usage unless the log already holds it from this long
# before the window: a retried task or a resent batch lands within minutes, and
# a trace whose spans keep arriving for hours is counted once. An id that comes
# back after a longer gap counts again.
USAGE_LOG_LOOKBACK = timedelta(hours=24)

# How far back the repeats read looks for an id's earlier sightings: the log's
# 62-day TTL (019_create_usage_log.sql) less one day, the same reach as the
# billing worker's freeze (MAX_FREEZE_AGE_MS in usageLedger.ts). Change them
# together.
USAGE_LOG_HISTORY = timedelta(days=61)

# Bounds on every usage log read. Each request runs two queries back to back
# (trace ids, then span ids), and the billing worker abandons a request after
# 120 s (LEDGER_REQUEST_TIMEOUT_MS in usageLedger.ts): at 50 s each, the server
# stops the work before the worker stops waiting. The GROUP BY spills to disk at
# 1 GiB, as on every other read; the 4 GiB memory cap, the one the SQL gateway's
# read profile sets, stops a read whose set of window ids alone would crowd out
# the inserts that share the server.
USAGE_LOG_READ_SETTINGS: MappingProxyType[str, Any] = MappingProxyType(
    {**READ_QUERY_SETTINGS, "max_execution_time": 50, "max_memory_usage": 4 * 1024**3}
)

IdColumn = Literal["trace_id", "span_id"]


class UsageLogCount(BaseModel):
    project_id: str
    source: str
    traces: int = 0
    spans: int = 0


class UsageLogRepeat(BaseModel):
    project_id: str
    traces: int = 0
    spans: int = 0


class UsageLogResponse(BaseModel):
    counts: list[UsageLogCount]


class UsageLogRepeatsResponse(BaseModel):
    # Per project: summed over the window's hours, the ids counted in an hour
    # that the log also holds from before it. They count again only because
    # they came back after more than the 24 h lookback.
    repeats: list[UsageLogRepeat]


_IN_WINDOW = "recorded_at >= {start:String} AND recorded_at < {end:String}"
_FORMAT = "%Y-%m-%d %H:%M:%S"


def _logged(id_column: IdColumn, when: str) -> str:
    """The (project, id) pairs logged ``when`` that were also logged in the window.

    Cut down to the window's ids, so the set's size follows the window's volume
    rather than the history's.
    """
    return f"""
        SELECT project_id, {id_column}
        FROM usage_log
        WHERE {when}
          AND (project_id, {id_column}) IN (
              SELECT project_id, {id_column} FROM usage_log WHERE {_IN_WINDOW}
          )
    """


def _new_ids(id_column: IdColumn) -> str:
    """The ids logged in [start, end) and not in [lookback, start), per project.

    An id takes the source it was first logged with; every writer stamps one
    source per id, so this only settles a tie that should not occur.
    """
    in_lookback = "recorded_at >= {lookback:String} AND recorded_at < {start:String}"
    return f"""
        SELECT project_id, id, source
        FROM (
            SELECT project_id, {id_column} AS id, argMin(source, recorded_at) AS source
            FROM usage_log
            WHERE {_IN_WINDOW}
            GROUP BY project_id, id
        )
        WHERE (project_id, id) NOT IN ({_logged(id_column, in_lookback)})
    """


def _new_id_counts(ch, id_column: IdColumn, window: dict[str, Any]) -> dict[tuple[str, str], int]:
    """How many of ``_new_ids`` each project and source has."""
    result = ch.query(
        f"""
        SELECT project_id, source, count() AS n
        FROM ({_new_ids(id_column)})
        GROUP BY project_id, source
        """,
        parameters=window,
        settings=USAGE_LOG_READ_SETTINGS,
    )
    return {(str(p), str(s)): int(n) for p, s, n in result.result_rows}


def _repeat_counts(ch, id_column: IdColumn, window: dict[str, Any]) -> dict[str, int]:
    """Per project, the repeats among the ids counted in each of the window's hours.

    For each id logged in the window, its distinct hours since the history's start
    are listed in order. An hour in the window counts the id when no earlier hour
    is listed or the one before it is more than 24 h earlier: the hours are on
    the hour, so that is the same as no row in the 24 h lookback before the hour,
    which is the freeze's rule. A counted hour with an earlier one listed is a
    repeat. Summed over the window's hours, this is exactly what the hourly reads
    count again. Only the window's ids are read from the history, so the set
    follows the window's volume.
    """
    result = ch.query(
        f"""
        SELECT project_id, count() AS n
        FROM (
            SELECT project_id, arraySort(groupUniqArray(toStartOfHour(recorded_at))) AS hours
            FROM usage_log
            WHERE recorded_at >= {{history_start:String}} AND recorded_at < {{end:String}}
              AND (project_id, {id_column}) IN (
                  SELECT project_id, {id_column} FROM usage_log WHERE {_IN_WINDOW}
              )
            GROUP BY project_id, {id_column}
        )
        ARRAY JOIN arrayEnumerate(hours) AS i
        WHERE i > 1
          AND hours[i] >= {{start:String}}
          AND hours[i - 1] < hours[i] - INTERVAL 24 HOUR
        GROUP BY project_id
        """,
        parameters=window,
        settings=USAGE_LOG_READ_SETTINGS,
    )
    return {str(p): int(n) for p, n in result.result_rows}


def _utc_window(
    start: datetime, end: datetime, lookback: timedelta
) -> tuple[datetime, datetime, datetime]:
    """Normalize the window and its required history before building query parameters."""
    try:
        start_utc, end_utc = to_utc_naive(start), to_utc_naive(end)
        history_start = start_utc - lookback
    except OverflowError as exc:
        raise HTTPException(status_code=400, detail="Usage bound is out of range") from exc
    if end_utc <= start_utc:
        raise HTTPException(status_code=400, detail="end must be after start")
    return start_utc, end_utc, history_start


def _read_new_id_counts(window: dict[str, Any]) -> UsageLogResponse:
    ch = get_clickhouse_client()
    traces = _new_id_counts(ch, "trace_id", window)
    spans = _new_id_counts(ch, "span_id", window)
    return UsageLogResponse(
        counts=[
            UsageLogCount(
                project_id=project_id,
                source=source,
                traces=traces.get((project_id, source), 0),
                spans=spans.get((project_id, source), 0),
            )
            for project_id, source in sorted(traces.keys() | spans.keys())
        ]
    )


def _read_repeats(window: dict[str, Any]) -> UsageLogRepeatsResponse:
    ch = get_clickhouse_client()
    traces = _repeat_counts(ch, "trace_id", window)
    spans = _repeat_counts(ch, "span_id", window)
    return UsageLogRepeatsResponse(
        repeats=[
            UsageLogRepeat(
                project_id=project_id,
                traces=traces.get(project_id, 0),
                spans=spans.get(project_id, 0),
            )
            for project_id in sorted(traces.keys() | spans.keys())
        ]
    )


@router.get(
    "/usage/log",
    response_model=UsageLogResponse,
    dependencies=[Depends(verify_internal_secret)],
)
async def get_usage_log_counts(
    start: datetime = Query(..., description="Start of the window (ISO format)"),
    end: datetime = Query(..., description="End of the window, exclusive (ISO format)"),
) -> UsageLogResponse:
    """New traces and spans per project and source, read from the usage log.

    Unlike ``/usage/details``, this reads the append-only log, which no delete
    touches, so the answer for a past window never shrinks. The billing worker
    freezes each closed hour from it; any window works, so an open hour can be
    read the same way. Trace ids are taken from the spans that carry them.
    """
    start_utc, end_utc, lookback = _utc_window(start, end, USAGE_LOG_LOOKBACK)
    window = {
        "start": _usage_bound(start_utc, log=True),
        "end": _usage_bound(end_utc, log=True),
        "lookback": _usage_bound(lookback, log=True),
    }
    # Off the event loop: the ClickHouse client is synchronous, and a REST pod
    # serves everything, OTLP ingest included, from one event loop.
    return await asyncio.to_thread(_read_new_id_counts, window)


@router.get(
    "/usage/log/repeats",
    response_model=UsageLogRepeatsResponse,
    dependencies=[Depends(verify_internal_secret)],
)
async def get_usage_log_repeats(
    start: datetime = Query(..., description="Start of the window, on the hour (ISO format)"),
    end: datetime = Query(..., description="End of the window, exclusive, on the hour"),
) -> UsageLogRepeatsResponse:
    """Per project, how many of the ids ``/usage/log`` counts hour by hour are repeats.

    A repeat is an id counted in one of the window's hours that the log also holds
    from before that hour's 24 h lookback, as far back as the log keeps it. It
    reads that whole history for the window's ids, so it runs once a day, for the
    daily comparison, never for the freeze. The window must be on the hour, since
    the count follows the freeze's hours.
    """
    start_utc, end_utc, history_start = _utc_window(start, end, USAGE_LOG_HISTORY)
    if any(t != t.replace(minute=0, second=0, microsecond=0) for t in (start_utc, end_utc)):
        raise HTTPException(status_code=400, detail="start and end must be on the hour")
    window = {
        "start": start_utc.strftime(_FORMAT),
        "end": end_utc.strftime(_FORMAT),
        "history_start": history_start.strftime(_FORMAT),
    }
    # Off the event loop, as above.
    return await asyncio.to_thread(_read_repeats, window)
