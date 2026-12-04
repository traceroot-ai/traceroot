"""Usage metering reads for billing."""

from datetime import datetime, timedelta
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from db.clickhouse.client import get_clickhouse_client
from rest.routers.internal.auth import verify_internal_secret
from rest.services.detector_reader import DETECTOR_ROWS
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

    ch = get_clickhouse_client()

    # Format datetime without timezone for ClickHouse
    start_str = to_utc_naive(start).strftime("%Y-%m-%d %H:%M:%S")
    end_str = to_utc_naive(end).strftime("%Y-%m-%d %H:%M:%S")

    # ReplacingMergeTree dedup via uniqExact — same trace/span id can have
    # multiple pre-merge rows in ClickHouse.
    result = ch.query(
        """
        SELECT (
            (SELECT uniqExact(trace_id) FROM traces
             WHERE project_id IN {project_ids:Array(String)}
               AND ch_create_time >= {start:String}
               AND ch_create_time < {end:String})
          + (SELECT uniqExact(span_id) FROM spans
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

    ch = get_clickhouse_client()

    # Format datetime without timezone for ClickHouse
    start_str = to_utc_naive(start).strftime("%Y-%m-%d %H:%M:%S")
    end_str = to_utc_naive(end).strftime("%Y-%m-%d %H:%M:%S")

    # One scan per table, grouped by writer. The totals are the sum of the
    # buckets: a trace or span id belongs to exactly one source, so the sum is
    # exact, and the breakdown costs nothing beyond the count it replaces.
    # uniqExact dedups pre-merge ReplacingMergeTree rows (a single trace can
    # have multiple rows until background merge runs, e.g. on status update);
    # it is faster than count(DISTINCT ...) in ClickHouse with identical results.
    # No WHERE on source, ever: storage is billed whoever produced it (747562e2).
    breakdown_result = ch.query(
        """
        SELECT source, uniqExact(trace_id) AS traces, 0 AS spans
        FROM traces
        WHERE project_id IN {project_ids:Array(String)}
          AND ch_create_time >= {start:String}
          AND ch_create_time < {end:String}
        GROUP BY source
        UNION ALL
        SELECT source, 0 AS traces, uniqExact(span_id) AS spans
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
    # A run counts when its latest version completed OR recorded inference
    # usage (used_inference) — a 'failed' status alone does not prove the model
    # was never called. The worker's sandbox eval can burn up to two billed
    # calls and still fail (the model never calls submit_result; TypeSafe bills
    # a 200 whose answers we reject), and it stamps used_inference from the
    # token counts the provider reported, so those runs still consume quota and
    # stay in the paid overage denominator. Only failures before any model call
    # (missing provider key, unknown model, span download failure) are written
    # without inference usage and are excluded. `used_inference` is a real
    # column (migration 016); rows written before it exist read as false, so a
    # legacy failed run keeps the pre-016 behaviour (not counted) while a
    # legacy completed run still counts by status.
    # Collapse before filtering: detector_runs is a ReplacingMergeTree keyed on
    # (project_id, detector_id, run_id) with timestamp as the version column,
    # and a retry reuses the run's deterministic run_id — so a stale
    # 'completed' row can sit next to a newer 'failed' one until background
    # merge. Filtering raw rows first would count that stale row. The inner
    # query resolves each run to its latest version (argMax over
    # (timestamp, status); a same-millisecond tie resolves to 'failed' so an
    # ambiguous run never consumes quota, and the same tie resolves
    # used_inference to true so a billed call is never forgotten), the outer
    # query windows on that collapsed timestamp — latest row wins, then filter
    # — and counts each qualifying run exactly once. Same construct as the
    # digest window-summary. Only detectors' runs count: a Loop's findings are
    # written as runs of its hidden detector (source 'loop') so signals group
    # them, and Loops are metered by their loop runs.
    detector_runs_result = ch.query(
        f"""
        SELECT count() as total
        FROM (
            SELECT
                argMax(status, (timestamp, status)) AS latest_status,
                argMax(used_inference, (timestamp, status, used_inference)) AS latest_used_inference,
                max(timestamp) AS ts
            FROM detector_runs
            WHERE project_id IN {{project_ids:Array(String)}}
              AND {DETECTOR_ROWS}
            GROUP BY project_id, detector_id, run_id
        )
        WHERE ts >= {{start:String}}
          AND ts < {{end:String}}
          AND (latest_status = 'completed' OR latest_used_inference)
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
    # Only when asked for: of the ids in ``counts``, those the log also holds
    # from before the lookback. They count again only because of the 24 h gap.
    repeats: list[UsageLogRepeat] | None = None


def _new_ids(id_column: IdColumn) -> str:
    """The ids logged in [start, end) and not in [lookback, start), per project.

    The exclusion set is cut down to ids that also appear in the window, so its
    size follows the window's volume rather than the whole lookback's. An id
    takes the source it was first logged with; every writer stamps one source
    per id, so this only settles a tie that should not occur.
    """
    return f"""
        SELECT project_id, id, source
        FROM (
            SELECT project_id, {id_column} AS id, argMin(source, recorded_at) AS source
            FROM usage_log
            WHERE recorded_at >= {{start:String}} AND recorded_at < {{end:String}}
            GROUP BY project_id, id
        )
        WHERE (project_id, id) NOT IN (
            SELECT project_id, {id_column}
            FROM usage_log
            WHERE recorded_at >= {{lookback:String}} AND recorded_at < {{start:String}}
              AND (project_id, {id_column}) IN (
                  SELECT project_id, {id_column}
                  FROM usage_log
                  WHERE recorded_at >= {{start:String}} AND recorded_at < {{end:String}}
              )
        )
    """


def _first_seen_counts(
    ch, id_column: IdColumn, window: dict[str, Any]
) -> dict[tuple[str, str], int]:
    """How many of ``_new_ids`` each project and source has."""
    result = ch.query(
        f"""
        SELECT project_id, source, count() AS n
        FROM ({_new_ids(id_column)})
        GROUP BY project_id, source
        """,
        parameters=window,
    )
    return {(str(p), str(s)): int(n) for p, s, n in result.result_rows}


def _repeat_counts(ch, id_column: IdColumn, window: dict[str, Any]) -> dict[str, int]:
    """How many of ``_new_ids`` each project's log also holds from before the lookback.

    It reads the log back as far as its TTL keeps it, which costs far more than
    the window alone, so it runs only on request. The set it builds is again cut
    down to the window's ids.
    """
    result = ch.query(
        f"""
        SELECT project_id, count() AS n
        FROM ({_new_ids(id_column)})
        WHERE (project_id, id) IN (
            SELECT project_id, {id_column}
            FROM usage_log
            WHERE recorded_at < {{lookback:String}}
              AND (project_id, {id_column}) IN (
                  SELECT project_id, {id_column}
                  FROM usage_log
                  WHERE recorded_at >= {{start:String}} AND recorded_at < {{end:String}}
              )
        )
        GROUP BY project_id
        """,
        parameters=window,
    )
    return {str(p): int(n) for p, n in result.result_rows}


@router.get(
    "/usage/log",
    response_model=UsageLogResponse,
    dependencies=[Depends(verify_internal_secret)],
)
async def get_usage_log_counts(
    start: datetime = Query(..., description="Start of the window (ISO format)"),
    end: datetime = Query(..., description="End of the window, exclusive (ISO format)"),
    repeats: bool = Query(
        False, description="Also count the ids the log holds from before the lookback"
    ),
) -> UsageLogResponse:
    """New traces and spans per project and source, read from the usage log.

    Unlike ``/usage/details``, this reads the append-only log, which no delete
    touches, so the answer for a past window never shrinks. The billing worker
    freezes each closed hour from it; any window works, so an open hour can be
    read the same way. Trace ids are taken from the spans that carry them.
    """
    # Compared once both are UTC: a zone-aware and a naive value cannot be.
    start_utc = to_utc_naive(start)
    end_utc = to_utc_naive(end)
    if end_utc <= start_utc:
        raise HTTPException(status_code=400, detail="end must be after start")

    ch = get_clickhouse_client()
    fmt = "%Y-%m-%d %H:%M:%S"
    window = {
        "start": start_utc.strftime(fmt),
        "end": end_utc.strftime(fmt),
        "lookback": (start_utc - USAGE_LOG_LOOKBACK).strftime(fmt),
    }
    traces = _first_seen_counts(ch, "trace_id", window)
    spans = _first_seen_counts(ch, "span_id", window)
    response = UsageLogResponse(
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
    if repeats:
        trace_repeats = _repeat_counts(ch, "trace_id", window)
        span_repeats = _repeat_counts(ch, "span_id", window)
        response.repeats = [
            UsageLogRepeat(
                project_id=project_id,
                traces=trace_repeats.get(project_id, 0),
                spans=span_repeats.get(project_id, 0),
            )
            for project_id in sorted(trace_repeats.keys() | span_repeats.keys())
        ]
    return response
