"""Delete one user's trace data in one project, keeping the usage it removes counted.

A request names a project and a user id. Its set is the user's traces stored when it
is made, which the public API snapshots then (``snapshot_user_traces``); a request
inserted without a snapshot takes it when a tick first picks it up. To that the job
adds the agent traces derived from them: each detector run's (its run id without
dashes), each RCA's (``detector_rca_executions.trace_id``, or the finding id without
dashes for an RCA that has none), and each turn in those RCA sessions
(``ai_messages.metadata.traceId``). It reads the RCAs' when it counts and again at the
Postgres step, which adds those first stored in between: an RCA attempt that started
while the count ran, or a turn since.

Billing recounts usage every hour from the rows still stored, so before anything is
deleted the job records what billing would have counted for the rows it removes, per
project, meter, source and hour, in ``deleted_usage_hours``. A meter's records are
applied only once a count shows its rows are gone; billing adds applied records back
(``frontend/worker/src/ee/billing/deletedUsage.ts``). Billed usage then stays exact for
a window that starts and ends on the hour and ends no earlier than the end of the hour
holding the last write to any of the request's traces. Billing's current period ends
that way, though a period that starts mid-hour leaves out the deleted usage of its
first hour. For any other window it is never more, apart from the bounds below. A
delete that ClickHouse abandons, a ``KILL MUTATION`` say, leaves rows behind, so the job
submits it again instead of counting it done.

The platform's own jobs write some of these rows again under the same ids: a queued
RCA job recreates its RCA, and signal assignment takes a completed detector run with
no assignment row as new work. So a request waits until its traces have had nothing
written for ``SETTLE``, no detector run of theirs is waiting for signal assignment, and
no RCA of theirs is pending or running (one stuck longer than ``SETTLE`` no longer
counts: deleting it takes its signal links, so the sweeper can't restart it, and the RCA
worker skips any job for a finding a deletion request holds, however long it waited in
the queue). Then it deletes
in dependency order: the ClickHouse sources; once the detector runs and findings are
gone, the RCAs, signal hits and labels in one Postgres transaction, with the RCA
sessions' text blanked (their token and cost columns stay, since billing reads them);
and ``signal_assignments`` last. Until the Postgres step, a table is done once the rows
the count saw are gone; from then on, every row of the set written up to that step must
be gone too, so a row outlives the request only if it is written after the Postgres
step. A row written between the count and that step is deleted without being recorded,
which can only lower billed usage, and so is an RCA agent trace the Postgres step adds.
For a trace two requests share, that window runs
from the first request's count to the later Postgres step of the two, since only the
first to count records the trace.

Two bounds go the other way. Live usage counts an id once across a workspace's
projects, but records are per project, so deleting a trace whose id another billed
project also stores adds it back once too many. And a row resent after the count under
an id it recorded counts again, on top of its record: until the delete removes it, or
for good once the Postgres step has passed, just like a row written after the request
is done.

Each tick does a bounded amount of work, under a Postgres advisory lock so ticks from
several replicas never interleave, and submits at most one ClickHouse mutation per
table, only while the table has none running. It takes the open requests a tick looked
at longest ago, so requests that stay open can't hold back newer ones.
"""

from __future__ import annotations

import logging
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Literal

import psycopg2

from db.clickhouse.client import ClickHouseClient
from rest.services.trace_ttl import PG_CONNECT_OPTIONS, TTL_TABLES, busy_tables
from rest.services.usage_counts import QUALIFYING_RUN, detector_run_versions
from shared.config import settings

logger = logging.getLogger(__name__)

# How long a request's traces must have had nothing written before anything is deleted.
SETTLE = timedelta(hours=6)
# How far back signal assignment looks for waiting runs (WAITING_LOOKBACK_MS in
# frontend/worker/src/ee/signals/config.ts).
WAITING_LOOKBACK = timedelta(days=7)
# A request open this long is logged as stuck.
STUCK_AFTER = timedelta(hours=48)
# Added to the time a request is counted, since hosts' clocks can disagree.
COUNT_MARGIN = timedelta(minutes=1)
# Ids per ClickHouse statement. They go in one bound parameter, which travels in the
# URL at about 42 bytes per id and must stay under ClickHouse's 128 KiB default
# http_max_field_value_size.
DELETE_CHUNK = 2_000
# Open requests one tick works on: those a tick looked at longest ago.
MAX_REQUESTS_PER_TICK = 50
# pg_try_advisory_lock key for the tick.
LOCK_KEY = 7_464_640_012

# The ClickHouse tables, in the order they are deleted; signal_assignments goes
# last, once nothing can take the runs for waiting work.
SOURCE_TABLES = ("traces", "spans", "detector_runs", "detector_findings")
LAST_TABLE = "signal_assignments"
# The column holding when a row was written, for the "rows are gone" check.
WRITE_TIME = {
    "traces": "ch_create_time",
    "spans": "ch_create_time",
    "detector_runs": "timestamp",
    "detector_findings": "timestamp",
    "signal_assignments": "assigned_at",
}
# The usage meter a table's records belong to.
METER_OF = {"traces": "traces", "spans": "spans", "detector_runs": "detector_runs"}

# "error": the step raised; it is logged and the request is tried again next tick.
Step = Literal["fixed", "settling", "counted", "deleting", "deferred", "done", "error"]

# A ClickHouse table's rows for one chunk of a request's traces.
_IN_CHUNK = "project_id = {p:String} AND trace_id IN {ids:Array(String)}"


@dataclass
class RequestStep:
    id: str
    step: Step


@dataclass
class TickReport:
    locked: bool = True
    requests: list[RequestStep] = field(default_factory=list)


@dataclass
class Request:
    id: str
    project_id: str
    workspace_id: str
    user_id: str | None
    status: str
    trace_ids: list[str]
    finding_ids: list[str]
    session_ids: list[str]
    requested_at: datetime
    fixed_at: datetime | None
    counted_at: datetime | None
    postgres_at: datetime | None


def _aware(value: datetime) -> datetime:
    """UTC-aware, for a ClickHouse binding; a naive value is taken to be UTC.

    clickhouse-connect binds a datetime to the whole second unless its parameter name
    ends in ``_64``: ``{"at_64": value}`` binds ``{at:DateTime64(6)}`` to the microsecond.
    """
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _naive(value: datetime) -> datetime:
    """Naive UTC, for a Postgres ``timestamp`` column."""
    return _aware(value).replace(tzinfo=None)


def chunks(ids: Sequence[str], size: int = DELETE_CHUNK) -> list[list[str]]:
    return [list(ids[i : i + size]) for i in range(0, len(ids), size)]


_REQUEST_COLUMNS = (
    "id, project_id, workspace_id, user_id, status, trace_ids, finding_ids, session_ids, "
    "requested_at, fixed_at, counted_at, postgres_at"
)


def _open_requests(conn) -> list[Request]:
    """The open requests a tick looked at longest ago, up to ``MAX_REQUESTS_PER_TICK``.

    Each tick stamps every request it works on (``_looked_at``), whatever the outcome,
    so requests that stay open, settling or failing, take turns with the rest.
    """
    with conn.cursor() as cur:
        cur.execute(
            f"SELECT {_REQUEST_COLUMNS} FROM trace_deletions WHERE status <> 'done' "
            "ORDER BY update_time, requested_at, id LIMIT %s",
            (MAX_REQUESTS_PER_TICK,),
        )
        rows = cur.fetchall()
    conn.commit()
    return [Request(*row) for row in rows]


def _looked_at(conn, r: Request, now: datetime) -> None:
    """Stamp the request with the tick's time, which puts it at the back of the queue."""
    with conn, conn.cursor() as cur:
        cur.execute("UPDATE trace_deletions SET update_time=%s WHERE id=%s", (_naive(now), r.id))


def tick(ch: ClickHouseClient, now: datetime | None = None) -> TickReport:
    """Move the open requests this tick takes one step forward, unless another tick is running."""
    now = _aware(now or datetime.now(UTC))
    # The TTL sweep's limits: a statement that waits on a lock for 5 seconds, or runs for
    # 60, fails instead of holding the tick's lock while the worker's request times out.
    conn = psycopg2.connect(settings.database_url, **PG_CONNECT_OPTIONS)
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_try_advisory_lock(%s)", (LOCK_KEY,))
            locked = cur.fetchone()[0]
        conn.commit()
        if not locked:
            return TickReport(locked=False)
        try:
            report = TickReport()
            busy = busy_tables(ch, list(TTL_TABLES))
            # Tables given a delete this tick, and busy tables already logged this tick.
            submitted: set[str] = set()
            warned: set[str] = set()
            for request in _open_requests(conn):
                try:
                    step = _advance(conn, ch, request, now, busy, submitted, warned)
                except Exception as exc:
                    # One request that keeps failing must not hold back the others.
                    logger.exception(
                        "trace deletion %s failed; it is tried again next tick", request.id
                    )
                    if conn.closed:
                        # The connection is gone, so no other request can run this tick.
                        raise _breaking_error(exc) from None
                    conn.rollback()
                    step = "error"
                _looked_at(conn, request, now)
                report.requests.append(RequestStep(request.id, step))
            return report
        finally:
            _unlock(conn)
    finally:
        conn.close()


def _breaking_error(exc: BaseException) -> BaseException:
    """The error that broke the connection, not the InterfaceError raised over it.

    Leaving ``with conn:`` on an error rolls back, and on a closed connection that rollback
    raises InterfaceError, with the error that closed the connection as its context.
    """
    while isinstance(exc, psycopg2.InterfaceError) and isinstance(exc.__context__, psycopg2.Error):
        exc = exc.__context__
    return exc


def _unlock(conn) -> None:
    """Release the tick's lock without hiding an error already on its way out.

    Closing the connection releases the lock too, so a connection that is already gone,
    or that fails here, needs nothing more than the log line.
    """
    if conn.closed:
        return
    try:
        conn.rollback()
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_unlock(%s)", (LOCK_KEY,))
        conn.commit()
    except psycopg2.Error:
        logger.exception("trace deletion could not release its lock; closing the connection does")


def _advance(conn, ch, r: Request, now, busy, submitted, warned) -> Step:
    if now - _aware(r.requested_at) > STUCK_AFTER:
        logger.warning(
            "trace deletion %s has been open since %s (status %s)", r.id, r.requested_at, r.status
        )
    if r.status == "pending" and r.fixed_at is None:
        _fix(conn, ch, r, now)
        return "fixed"
    if r.status == "pending":
        if not _settled(conn, ch, r, now):
            return "settling"
        _count(conn, ch, r, now)
        return "counted"
    return _delete(conn, ch, r, now, busy, submitted, warned)


def snapshot_user_traces(ch: ClickHouseClient, project_id: str, user_id: str) -> list[str]:
    """Every trace of the user stored in the project when it is called.

    Every physical row counts, with no ``FINAL`` and no time bound: a rewrite stamps a
    trace's rows anew, so once merged a trace stored long ago may keep only rows newer
    than any cutoff, and it is still the user's. A trace whose rows name another user
    too is taken all the same: a shared trace stays in every request that covers it,
    each request deletes it and is done only once its rows are gone, and ``_count``
    records it once, for whichever request counts first.

    Args:
        ch: A ClickHouse client.
        project_id: The project to look in.
        user_id: The user whose traces to take.

    Returns:
        list[str]: The trace ids, sorted.
    """
    result = ch.query(
        """
        SELECT DISTINCT trace_id FROM traces
        WHERE project_id = {p:String} AND user_id = {u:String}
        """,
        parameters={"p": project_id, "u": user_id},
    )
    return sorted({row[0] for row in result.result_rows})


def _fix(conn, ch: ClickHouseClient, r: Request, now: datetime) -> None:
    """Take the set of a request made without a snapshot, and clear the user id.

    The set is the user's traces stored when a tick first picks the request up. A
    request without a user id has nothing to find, so it is fixed with no traces
    rather than failing on every tick.
    """
    if r.user_id is None:
        logger.warning("trace deletion %s has no user id; it covers no traces", r.id)
        ids: list[str] = []
    else:
        ids = snapshot_user_traces(ch, r.project_id, r.user_id)
    stamp = _naive(now)
    with conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE trace_deletions SET trace_ids=%s, trace_count=%s, fixed_at=%s, "
            "user_id=NULL, update_time=%s WHERE id=%s AND fixed_at IS NULL",
            (ids, len(ids), stamp, stamp, r.id),
        )
    logger.info("trace deletion %s fixed with %d traces", r.id, len(ids))


_NEWEST_WRITE = f"""
    SELECT greatest(
        (SELECT max(ch_create_time) FROM traces WHERE {_IN_CHUNK}),
        (SELECT max(ch_create_time) FROM spans WHERE {_IN_CHUNK}),
        (SELECT max(timestamp) FROM detector_runs WHERE {_IN_CHUNK}))
"""

# The same rule signal assignment uses to find its waiting work
# (rest/routers/internal/signals.py), for the runs of one chunk of traces.
_WAITING_RUNS = f"""
    SELECT detector_id, timestamp FROM (
        SELECT run_id, detector_id, finding_id, status, timestamp FROM detector_runs FINAL
        WHERE {_IN_CHUNK} AND timestamp >= {{since:DateTime64(3)}}
    )
    WHERE finding_id IS NOT NULL AND status = 'completed'
      AND run_id NOT IN (SELECT run_id FROM signal_assignments WHERE {_IN_CHUNK})
"""


def _settled(conn, ch: ClickHouseClient, r: Request, now: datetime) -> bool:
    """Whether nothing the platform runs can still write the request's rows again."""
    reason = _waiting_on(conn, ch, r, now)
    if reason:
        logger.info("trace deletion %s is settling: %s", r.id, reason)
    return reason is None


def _waiting_on(conn, ch: ClickHouseClient, r: Request, now: datetime) -> str | None:
    """What the request still waits for before anything is deleted, or None."""
    if not r.trace_ids:
        return None
    for ids in chunks(r.trace_ids):
        params = {"p": r.project_id, "ids": ids}
        [(newest,)] = ch.query(_NEWEST_WRITE, parameters=params).result_rows
        if newest is not None and _aware(newest) >= now - SETTLE:
            return "recent writes"
        waiting = ch.query(
            _WAITING_RUNS, parameters={**params, "since": now - WAITING_LOOKBACK}
        ).result_rows
        result = ch.query(
            f"SELECT DISTINCT finding_id FROM detector_runs WHERE {_IN_CHUNK} "
            "AND finding_id IS NOT NULL",
            parameters=params,
        )
        finding_ids = [row[0] for row in result.result_rows]
        with conn, conn.cursor() as cur:
            if waiting:
                cur.execute(
                    "SELECT id, signals_enabled_at FROM detectors "
                    "WHERE project_id = %s AND enable_signals",
                    (r.project_id,),
                )
                enabled = {detector_id: _aware(at) for detector_id, at in cur.fetchall()}
                if any(d in enabled and _aware(ts) >= enabled[d] for d, ts in waiting):
                    return "runs waiting for signal assignment"
            if finding_ids and _rcas_in_flight(cur, r.project_id, finding_ids, now):
                return "RCA in flight"
    return None


def _rcas_in_flight(cur, project_id: str, finding_ids: list[str], now: datetime) -> bool:
    """Whether an RCA of these findings is pending or running and was active within SETTLE.

    Activity is the RCA's creation, its latest attempt's start, or its latest link to a
    signal opening, whichever is newest.
    """
    cur.execute(
        """
        SELECT 1 FROM detector_rcas r
        WHERE r.project_id = %s AND r.finding_id = ANY(%s) AND r.status IN ('pending', 'running')
          AND greatest(
            r.create_time,
            (SELECT max(e.started_at) FROM detector_rca_executions e
             WHERE e.finding_id = r.finding_id),
            (SELECT max(s.create_time) FROM signal_rcas s WHERE s.finding_id = r.finding_id)
          ) > %s
        LIMIT 1
        """,
        (project_id, finding_ids, _naive(now - SETTLE)),
    )
    return cur.fetchone() is not None


def _rca_sessions(cur, project_id: str, finding_ids: list[str]) -> list[str]:
    """The project's agent sessions of these findings' RCAs, through every link to one."""
    cur.execute(
        """
        SELECT id FROM ai_sessions
        WHERE project_id = %(project)s AND id IN (
            SELECT session_id FROM detector_rcas
            WHERE finding_id = ANY(%(findings)s) AND session_id IS NOT NULL
            UNION
            SELECT session_id FROM detector_rca_executions
            WHERE finding_id = ANY(%(findings)s) AND session_id IS NOT NULL
            UNION
            SELECT s.id FROM ai_sessions s
            JOIN detector_rca_executions e ON s.execution_id = e.id
            WHERE e.finding_id = ANY(%(findings)s)
            UNION
            SELECT session_id FROM signal_rcas
            WHERE finding_id = ANY(%(findings)s) AND session_id IS NOT NULL
        )
        """,
        {"project": project_id, "findings": finding_ids},
    )
    return sorted(row[0] for row in cur.fetchall())


def _derived(
    conn, ch: ClickHouseClient, project_id: str, trace_ids: Sequence[str]
) -> tuple[set[str], list[str], list[str]]:
    """The agent traces derived from these traces, with their findings and RCA sessions.

    Returns:
        tuple[set[str], list[str], list[str]]: The derived trace ids (each detector run's
        and RCA's own trace, and each follow-up turn's), the findings and the sessions.
    """
    finding_ids: set[str] = set()
    run_traces: set[str] = set()
    for ids in chunks(trace_ids):
        params = {"p": project_id, "ids": ids}
        result = ch.query(
            f"SELECT finding_id FROM detector_runs WHERE {_IN_CHUNK} AND finding_id IS NOT NULL "
            f"UNION DISTINCT SELECT finding_id FROM detector_findings WHERE {_IN_CHUNK}",
            parameters=params,
        )
        finding_ids.update(row[0] for row in result.result_rows)
        result = ch.query(
            f"SELECT DISTINCT run_id FROM detector_runs WHERE {_IN_CHUNK}", parameters=params
        )
        run_traces.update(row[0].replace("-", "") for row in result.result_rows)
    findings = sorted(finding_ids)

    with conn, conn.cursor() as cur:
        rca_traces, sessions = _rca_traces(cur, project_id, findings)
    return run_traces | rca_traces, findings, sessions


def _rca_traces(cur, project_id: str, finding_ids: list[str]) -> tuple[set[str], list[str]]:
    """The agent traces of these findings' RCAs, with the RCA sessions.

    Each attempt's trace (``detector_rca_executions.trace_id``, or the finding id without
    dashes for an RCA that has none) and each turn in those sessions
    (``ai_messages.metadata.traceId``). Read the turns before the sessions are blanked.

    Returns:
        tuple[set[str], list[str]]: The trace ids and the session ids.
    """
    cur.execute(
        "SELECT trace_id FROM detector_rca_executions "
        "WHERE project_id = %s AND finding_id = ANY(%s)",
        (project_id, finding_ids),
    )
    traces = {row[0] for row in cur.fetchall()}
    cur.execute(
        "SELECT finding_id FROM detector_rcas WHERE project_id = %s AND finding_id = ANY(%s)",
        (project_id, finding_ids),
    )
    traces.update(row[0].replace("-", "") for row in cur.fetchall())
    sessions = _rca_sessions(cur, project_id, finding_ids)
    cur.execute(
        "SELECT DISTINCT metadata->>'traceId' FROM ai_messages "
        "WHERE session_id = ANY(%s) AND metadata ? 'traceId'",
        (sessions,),
    )
    traces.update(row[0] for row in cur.fetchall() if row[0])
    return traces, sessions


def _held_by_counted(conn, r: Request) -> set[str]:
    """The traces, agent traces included, that the project's other counted requests hold."""
    with conn, conn.cursor() as cur:
        cur.execute(
            "SELECT trace_ids FROM trace_deletions WHERE project_id = %s AND id <> %s "
            "AND status = 'deleting'",
            (r.project_id, r.id),
        )
        return {trace_id for (ids,) in cur.fetchall() for trace_id in ids or ()}


def _count(conn, ch: ClickHouseClient, r: Request, now: datetime) -> None:
    """Add the derived agent traces to the set and record the usage its rows hold."""
    derived, findings, sessions = _derived(conn, ch, r.project_id, r.trace_ids)
    all_ids = sorted(set(r.trace_ids) | derived)
    # A shared trace stays in every request that covers it, and each of them deletes
    # it, but only the one that counts first records it, with its agent traces: a later
    # count leaves out every trace a counted request holds. A done request is not left
    # out: its rows are gone, so a row stored since is live usage.
    held = _held_by_counted(conn, r)
    records = _event_records(ch, r.project_id, [i for i in all_ids if i not in held])
    # counted_at bounds the rows that must be gone before the records apply. It is read
    # after the count, so every row the count saw keeps its table from being done while
    # it is stored, plus COUNT_MARGIN: without it, a row the count saw, stamped by a
    # clock ahead of this host's, could sort after counted_at and escape the delete.
    # Rows written up to a minute after the count must be gone too, which can only
    # undercount, the safe direction.
    stamp = _naive(max(now, datetime.now(UTC)))
    counted_at = stamp + COUNT_MARGIN
    with conn, conn.cursor() as cur:
        cur.executemany(
            "INSERT INTO deleted_usage_hours (request_id, workspace_id, project_id, meter, "
            "source, hour_start, quantity, state, create_time) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, 'pending', %s) ON CONFLICT DO NOTHING",
            [
                (r.id, r.workspace_id, r.project_id, meter, source, hour, quantity, stamp)
                for (meter, source, hour), quantity in sorted(records.items())
            ],
        )
        cur.execute(
            "UPDATE trace_deletions SET trace_ids=%s, finding_ids=%s, session_ids=%s, "
            "counted_at=%s, status='deleting', update_time=%s WHERE id=%s AND status='pending'",
            (all_ids, findings, sessions, counted_at, stamp, r.id),
        )
    logger.info(
        "trace deletion %s counted %d traces with %d records", r.id, len(all_ids), len(records)
    )


def _events_sql(table: str, id_column: str) -> str:
    # Each id once, at the hour of its newest row, under that row's source. No alias
    # reuses a column name: ClickHouse substitutes aliases into expressions.
    return f"""
        SELECT writer, toStartOfHour(last_write, 'UTC') AS hour, count() FROM (
            SELECT {id_column},
                   argMax(source, ch_create_time) AS writer,
                   max(ch_create_time) AS last_write
            FROM {table} WHERE {_IN_CHUNK}
            GROUP BY {id_column}
        ) GROUP BY writer, hour
    """


_DETECTOR_RUNS_SQL = f"""
    SELECT toStartOfHour(ts, 'UTC') AS hour, count()
    FROM ({detector_run_versions(_IN_CHUNK)})
    WHERE {QUALIFYING_RUN}
    GROUP BY hour
"""


def _event_records(
    ch: ClickHouseClient, project_id: str, ids: Sequence[str]
) -> dict[tuple[str, str, datetime], int]:
    """What billing counts for these traces' rows, per meter, source and hour.

    Returns:
        dict[tuple[str, str, datetime], int]: The count for each ``(meter, source,
        hour_start)``, with ``hour_start`` naive UTC.
    """
    records: dict[tuple[str, str, datetime], int] = defaultdict(int)
    for chunk in chunks(ids):
        params = {"p": project_id, "ids": chunk}
        for table, id_column in (("traces", "trace_id"), ("spans", "span_id")):
            result = ch.query(_events_sql(table, id_column), parameters=params)
            for source, hour, count in result.result_rows:
                records[(METER_OF[table], str(source), _naive(hour))] += int(count)
        result = ch.query(_DETECTOR_RUNS_SQL, parameters=params)
        for hour, count in result.result_rows:
            records[("detector_runs", "detector", _naive(hour))] += int(count)
    return dict(records)


def _remaining(ch: ClickHouseClient, r: Request, table: str, cutoff: datetime) -> list[str]:
    """Up to ``DELETE_CHUNK`` of the set's traces that still have rows written by ``cutoff``."""
    at = _aware(cutoff)
    for ids in chunks(r.trace_ids):
        result = ch.query(
            f"SELECT DISTINCT trace_id FROM {table} WHERE {_IN_CHUNK} "
            f"AND {WRITE_TIME[table]} <= {{at:DateTime64(6)}} LIMIT {{limit:UInt32}}",
            parameters={"p": r.project_id, "ids": ids, "at_64": at, "limit": DELETE_CHUNK},
        )
        if result.result_rows:
            return [row[0] for row in result.result_rows]
    return []


def _drive(
    ch: ClickHouseClient,
    r: Request,
    table: str,
    cutoff: datetime,
    busy: dict[str, str],
    submitted: set[str],
    warned: set[str],
) -> bool:
    """Whether the set's rows in ``table`` written by ``cutoff`` are gone.

    If not, it submits a delete when allowed; the delete has no time bound, so it takes
    later rows of those traces too. A table with a mutation still running, or one
    already submitted this tick, gets nothing new; its rows are deleted on a later tick.
    A busy table is logged once per tick, through ``warned``, however many requests
    wait on it.
    """
    remaining = _remaining(ch, r, table, cutoff)
    if not remaining:
        return True
    if table in busy:
        if table not in warned:
            warned.add(table)
            if fail_reason := busy[table]:
                logger.error(
                    "trace deletion waits for %s, whose mutation keeps failing: %s",
                    table,
                    fail_reason,
                )
            else:
                logger.warning("trace deletion waits for %s to finish a mutation", table)
        return False
    if table in submitted:
        return False
    ch.command(
        f"ALTER TABLE {table} DELETE WHERE {_IN_CHUNK}",
        parameters={"p": r.project_id, "ids": remaining},
    )
    submitted.add(table)
    logger.info("trace deletion %s deletes %d traces' rows from %s", r.id, len(remaining), table)
    return False


def _apply(conn, r: Request, meter: str, now: datetime) -> None:
    """Mark a meter's records applied, once its rows are gone."""
    with conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE deleted_usage_hours SET state='applied', applied_time=%s "
            "WHERE request_id=%s AND meter=%s AND state='pending'",
            (_naive(now), r.id, meter),
        )
        applied = cur.rowcount
    if applied:
        logger.info("trace deletion %s applied %d %s records", r.id, applied, meter)


def _delete(conn, ch: ClickHouseClient, r: Request, now: datetime, busy, submitted, warned) -> Step:
    counted = _aware(r.counted_at)
    # Until the Postgres step, a table is done once the rows the count saw are gone.
    # From then on, every row written up to that step must be gone too: a row written
    # after the count, by a retried ingest say, would otherwise outlive the request.
    cutoff = counted if r.postgres_at is None else max(counted, _aware(r.postgres_at))
    done = {t: _drive(ch, r, t, cutoff, busy, submitted, warned) for t in SOURCE_TABLES}
    for table, meter in METER_OF.items():
        # A meter's records cover its rows up to counted_at, so they apply once those
        # are gone, whatever later rows the delete still waits on. A row resent under
        # an id already counted is counted again until that later delete removes it.
        if done[table] or (cutoff > counted and not _remaining(ch, r, table, counted)):
            _apply(conn, r, meter, now)
    if not (done["detector_runs"] and done["detector_findings"]):
        return "deleting"
    if r.postgres_at is None:
        if not _delete_postgres(conn, r, now):
            return "deferred"
        # Every table is checked again from the next tick, against the new cutoff.
        return "deleting"
    if not _drive(ch, r, LAST_TABLE, cutoff, busy, submitted, warned) or not all(done.values()):
        return "deleting"
    _finish(conn, r, now)
    return "done"


def _delete_postgres(conn, r: Request, now: datetime) -> bool:
    """Delete the set's RCAs, signal hits and labels, and blank its RCA sessions.

    It also adds to the set the agent traces of those RCAs first stored since the count:
    an attempt that started while the count ran, and turns in their sessions. From the
    next tick they are deleted like the rest, unrecorded, which can only lower billed usage.

    Returns:
        bool: False, with nothing changed, while an RCA of the set may still be written.
    """
    stamp = _naive(now)
    with conn, conn.cursor() as cur:
        cur.execute(
            "SELECT DISTINCT finding_id FROM signal_hits WHERE project_id = %s "
            "AND trace_id = ANY(%s)",
            (r.project_id, r.trace_ids),
        )
        finding_ids = sorted(set(r.finding_ids) | {row[0] for row in cur.fetchall()})
        cur.execute(
            "SELECT finding_id FROM detector_rcas WHERE project_id = %s "
            "AND finding_id = ANY(%s) FOR UPDATE",
            (r.project_id, finding_ids),
        )
        if _rcas_in_flight(cur, r.project_id, finding_ids, now):
            conn.rollback()
            logger.info("trace deletion %s waits for an RCA of its traces to finish", r.id)
            return False
        # With the RCA rows locked, none of them can allocate an attempt until this commits;
        # the turns' trace ids are read here, before their messages are blanked below.
        rca_traces, rca_sessions = _rca_traces(cur, r.project_id, finding_ids)
        trace_ids = sorted(set(r.trace_ids) | rca_traces)
        sessions = sorted(set(r.session_ids) | set(rca_sessions))

        cur.execute(
            "SELECT date_trunc('hour', create_time), count(*) FROM detector_rcas "
            "WHERE project_id = %s AND finding_id = ANY(%s) GROUP BY 1",
            (r.project_id, finding_ids),
        )
        cur.executemany(
            "INSERT INTO deleted_usage_hours (request_id, workspace_id, project_id, meter, "
            "source, hour_start, quantity, state, create_time, applied_time) "
            "VALUES (%s, %s, %s, 'rca_runs', 'agent', %s, %s, 'applied', %s, %s)",
            [
                (r.id, r.workspace_id, r.project_id, hour, count, stamp, stamp)
                for hour, count in cur.fetchall()
            ],
        )

        # The text goes; the token, cost and model columns billing reads stay.
        cur.execute(
            "UPDATE ai_messages SET content = '', metadata = NULL WHERE session_id = ANY(%s)",
            (sessions,),
        )
        cur.execute(
            "UPDATE ai_sessions SET title = NULL, metadata = NULL, update_time = %s "
            "WHERE id = ANY(%s) AND project_id = %s",
            (stamp, sessions, r.project_id),
        )

        # Deleting an RCA also deletes its executions and signal links (ON DELETE CASCADE).
        cur.execute(
            "DELETE FROM detector_rcas WHERE project_id = %s AND finding_id = ANY(%s)",
            (r.project_id, finding_ids),
        )
        rcas = cur.rowcount
        cur.execute(
            "DELETE FROM signal_hits WHERE project_id = %s AND trace_id = ANY(%s)",
            (r.project_id, trace_ids),
        )
        hits = cur.rowcount
        cur.execute(
            "DELETE FROM labels WHERE project_id = %s AND trace_id = ANY(%s)",
            (r.project_id, trace_ids),
        )
        labels = cur.rowcount

        # Share creation locks the project before inserting a snapshot. Take the
        # same lock so a concurrent create cannot insert after this purge using a
        # trace response fetched before deletion.
        cur.execute("SELECT id FROM projects WHERE id = %s FOR UPDATE", (r.project_id,))
        cur.execute(
            "DELETE FROM trace_snapshots WHERE project_id = %s AND trace_id = ANY(%s)",
            (r.project_id, trace_ids),
        )
        snapshots = cur.rowcount

        # Read from the wall clock just before the step commits, like counted_at: every
        # row of the set written up to this time must be gone before the request is done.
        postgres_at = _naive(max(now, datetime.now(UTC)))
        cur.execute(
            "UPDATE trace_deletions SET postgres_at=%s, trace_ids=%s, finding_ids=%s, "
            "session_ids=%s, update_time=%s WHERE id=%s",
            (postgres_at, trace_ids, finding_ids, sessions, postgres_at, r.id),
        )
    r.postgres_at, r.trace_ids = postgres_at, trace_ids
    r.finding_ids, r.session_ids = finding_ids, sessions
    logger.info(
        "trace deletion %s deleted %d RCAs, %d signal hits, %d labels and %d snapshots, "
        "and blanked %d RCA sessions",
        r.id,
        rcas,
        hits,
        labels,
        snapshots,
        len(sessions),
    )
    return True


def _finish(conn, r: Request, now: datetime) -> None:
    """Mark the request done and clear its user id hash.

    Only open requests need the hash, for the one open request per user; it is an
    unsalted hash of the user id, so a done request keeps nothing that identifies them.
    """
    stamp = _naive(now)
    with conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE trace_deletions SET status='done', user_id_sha256='', completed_at=%s, "
            "update_time=%s WHERE id=%s",
            (stamp, stamp, r.id),
        )
    logger.info(
        "trace deletion %s done: %d traces, %d findings, %d RCA sessions",
        r.id,
        len(r.trace_ids),
        len(r.finding_ids),
        len(r.session_ids),
    )
