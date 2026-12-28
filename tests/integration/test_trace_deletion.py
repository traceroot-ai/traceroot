"""Live check that deleting one user's traces never moves a usage meter.

Billing recounts usage every hour from the rows still stored, and adds back the
applied ``deleted_usage_hours`` records whose hour lies wholly inside its window.
One user's traces, the detector runs and RCAs derived from them, and another
user's untouched rows are seeded in one project; the deletion job runs to the end;
then live usage plus the records must equal the usage before for windows that start
and end on the hour and end no earlier than the end of the hour holding the last write
to the request's traces, and never exceed it for any other window.

Runs only when ``TRACE_DELETION_TEST_DATABASE_URL`` points at a disposable Postgres
database that ``prisma migrate deploy`` has set up, and ``SQL_GATEWAY_IT_CLICKHOUSE_HOST``
at a throwaway ClickHouse server; CI does both in the agent trace contract job.
Every Postgres row it writes belongs to a workspace created here and deleted afterwards.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import time
import uuid
from collections import defaultdict
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal

import psycopg2
import pytest
from clickhouse_connect.driver.client import Client
from psycopg2 import sql
from psycopg2.extras import Json

import rest.routers.internal.usage as usage
from db.clickhouse.client import ClickHouseClient
from rest.services import trace_deletion
from rest.services.trace_deletion import DELETE_CHUNK, TickReport, tick
from rest.sql_utils import to_utc_naive
from shared.config import settings

from .conftest import (
    ADMIN_PASSWORD,
    ADMIN_USER,
    HOST,
    MIGRATIONS,
    _connect,
    _insert,
    _span,
    _statements,
    _trace,
)

DATABASE_URL = os.environ.get("TRACE_DELETION_TEST_DATABASE_URL")
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        not DATABASE_URL, reason="requires a disposable, migrated Postgres database"
    ),
]

CH_DATABASE = "trace_deletion_it"
# Naming another account as a view's definer needs access management, which the
# application account CI connects as does not have.
VIEW_DEFINER = "DEFINER = sql_gateway_writer SQL SECURITY DEFINER"
JOB_LOGGER = "rest.services.trace_deletion"
TABLES = ("traces", "spans", "detector_runs", "detector_findings", "signal_assignments")
MAX_TICKS = 60
TICK_PAUSE_S = 0.5

# Two days back, on the hour plus ten minutes. Every time a test passes to the job is
# still in the past, so the job's count time (the wall clock) is after every seeded row.
HOUR0 = (datetime.now(UTC) - timedelta(days=2)).replace(minute=0, second=0, microsecond=0)
T0 = HOUR0 + timedelta(minutes=10)
# The first user's first trace gets its root row 70 minutes after its placeholder,
# in the next hour.
ROOT_AT = T0 + timedelta(minutes=70)
# The newest seeded row; a window that is exact ends no earlier than the end of its hour.
LAST_WRITE = ROOT_AT
LAST_WRITE_HOUR_END = LAST_WRITE.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
# Seven hours after the newest seeded row: past the six hours its traces must settle.
RUN_AT = ROOT_AT + timedelta(hours=7)
# For the tests whose rows are all written at T0.
SETTLED_AT = T0 + timedelta(hours=7)

WINDOWS = {
    "all-time": (datetime(2000, 1, 1, tzinfo=UTC), datetime(2100, 1, 1, tzinfo=UTC)),
    "whole-hours": (HOUR0, HOUR0 + timedelta(hours=3)),
    # Starts mid-hour: hour H is not wholly inside, so every record at H is left out.
    "starts-mid-hour": (T0 - timedelta(minutes=5), T0 + timedelta(hours=3)),
    # Ends on the hour (T0 + 50m is H + 1h), between t1's placeholder and its root row:
    # t1 counts live through the placeholder, while its record sits at the root row's
    # hour, outside.
    "ends-between-t1-rows": (HOUR0 - timedelta(hours=1), T0 + timedelta(minutes=50)),
    # Ends mid-hour (H + 1h30m), after t1's root row: hour H + 1h is not wholly inside,
    # so the (traces, user, H + 1h) record t1 is counted in is left out.
    "ends-mid-hour": (HOUR0 - timedelta(hours=1), ROOT_AT + timedelta(minutes=10)),
}
# Exact: they start and end on the hour and end no earlier than the end of the hour
# holding the last write to the request's traces (H + 2h), so every record's hour lies
# wholly inside them.
WHOLE_WINDOWS = ("all-time", "whole-hours")
# Never more, though on the hour at both ends: the window ends before t1's last write.
# Each id is recorded once, in its newest row's hour, so before the delete t1 counts
# through its placeholder inside the window, and after it t1's record lies outside.
ENDS_BEFORE_LAST_WRITE = ("ends-between-t1-rows",)
# Never more: an edge mid-hour leaves that hour's records out. ends-mid-hour ends after
# the last write but inside its hour, so t1's record at H + 1h is left out.
CUT_WINDOWS = ("starts-mid-hour", "ends-mid-hour")
# What billing counts for the seeded rows before the delete, over all time.
SEEDED_USAGE = {
    "traces": 7,
    "spans": 9,
    "detector_runs": 2,
    "user traces": 3,
    "user spans": 5,
    "detector traces": 1,
    "detector spans": 1,
    "agent traces": 3,
    "agent spans": 3,
    "rca_runs": 2,
    "rca_cost": Decimal("0.9375"),
}

# Billing's RCA meters: runs by creation time and the system-paid cost of RCA turns,
# both per workspace (frontend/worker/src/ee/billing/usageMetering.ts).
RCA_USAGE = """
    SELECT
        (SELECT count(*) FROM detector_rcas r JOIN projects p ON p.id = r.project_id
         WHERE p.workspace_id = %(workspace)s
           AND r.create_time >= %(start)s AND r.create_time < %(end)s),
        (SELECT coalesce(sum(cost_usd), 0) FROM ai_messages
         WHERE workspace_id = %(workspace)s AND kind = 'rca' AND role = 'assistant'
           AND input_tokens IS NOT NULL AND is_byok = false
           AND create_time >= %(start)s AND create_time < %(end)s)
"""
# The applied records billing adds back: an hour counts only when it lies wholly
# inside the window (frontend/worker/src/ee/billing/deletedUsage.ts).
ADDED_BACK = """
    SELECT meter, source, sum(quantity) FROM deleted_usage_hours
    WHERE workspace_id = %(workspace)s AND state = 'applied'
      AND (meter = 'rca_runs' OR project_id = %(project)s)
      AND hour_start >= %(start)s AND hour_start + interval '1 hour' <= %(end)s
    GROUP BY meter, source
"""

Usage = dict[str, int | Decimal]


@pytest.fixture(scope="module")
def clickhouse() -> Iterator[Client]:
    """A database of this module's own, migrated, for the job's deletes.

    The shared ``gateway`` fixture provisions server-wide accounts, which needs access
    management; CI runs this module as the compose server's application account, which
    has none. So the views are created without their definer clause: the job never
    reads them.
    """
    if not HOST:
        pytest.fail(
            "TRACE_DELETION_TEST_DATABASE_URL is set but SQL_GATEWAY_IT_CLICKHOUSE_HOST is not"
        )
    root = _connect(ADMIN_USER, ADMIN_PASSWORD)
    root.command(f"DROP DATABASE IF EXISTS {CH_DATABASE}")
    root.command(f"CREATE DATABASE {CH_DATABASE}")
    admin = _connect(ADMIN_USER, ADMIN_PASSWORD, CH_DATABASE)
    try:
        for migration in sorted(MIGRATIONS.glob("[0-9]*.sql")):
            for statement in _statements(migration.read_text().replace(VIEW_DEFINER, "")):
                admin.command(statement)
        yield admin
    finally:
        admin.close()
        root.command(f"DROP DATABASE IF EXISTS {CH_DATABASE}")
        root.close()


# ---------------------------------------------------------------------------
# Rows
# ---------------------------------------------------------------------------


def _trace_row(project, trace_id, at, *, user=None, source="user", started=None):
    """A trace row written at ``at``, for ``user`` (None: no user id yet)."""
    return {
        **_trace(project, trace_id, started or at, source=source, updated=at),
        "user_id": user,
        "ch_create_time": at,
    }


def _span_row(project, span_id, trace_id, at, *, source="user", updated=None):
    return {
        **_span(project, span_id, trace_id, at, source=source, updated=updated or at),
        "ch_create_time": at,
    }


def _run_row(project, run_id, trace_id, detector, *, finding=None, status="completed", **kw):
    return {
        "run_id": run_id,
        "detector_id": detector,
        "project_id": project,
        "trace_id": trace_id,
        "finding_id": finding,
        "status": status,
        "timestamp": T0,
        "used_inference": kw.get("used_inference", True),
        "source": kw.get("source", "detector"),
    }


def _finding_row(project, finding_id, trace_id):
    return {
        "finding_id": finding_id,
        "project_id": project,
        "trace_id": trace_id,
        "summary": "The tool call timed out.",
        "payload": "{}",
        "timestamp": T0,
        "source": "detector",
    }


def _assignment_row(project, detector, run_id, trace_id, signal):
    return {
        "project_id": project,
        "detector_id": detector,
        "run_id": run_id,
        "trace_id": trace_id,
        "signal_id": signal,
        "embedding": [0.1, 0.2],
        "score": 0.9,
        "criteria_version": 1,
        "assigned_at": T0,
    }


def _seed_user_trace(admin: Client, project, trace_id, user, spans: int = 1, at: datetime = T0):
    _insert(admin, "traces", [_trace_row(project, trace_id, at, user=user)])
    _insert(
        admin, "spans", [_span_row(project, f"{trace_id}-s{i}", trace_id, at) for i in range(spans)]
    )


def _write_span(admin: Client, project, trace_id, at: datetime) -> None:
    """A new span of the trace, written at ``at``."""
    span_id = f"{trace_id}-{uuid.uuid4().hex[:8]}"
    _insert(admin, "spans", [_span_row(project, span_id, trace_id, at)])


def _pg_insert(cur, table: str, **row) -> None:
    cur.execute(
        sql.SQL("INSERT INTO {} ({}) VALUES ({})").format(
            sql.Identifier(table),
            sql.SQL(", ").join(map(sql.Identifier, row)),
            sql.SQL(", ").join([sql.Placeholder()] * len(row)),
        ),
        list(row.values()),
    )


@contextmanager
def _workspace() -> Iterator[tuple]:
    """A workspace with one project; it and every row under it go afterwards."""
    tag = uuid.uuid4().hex[:8]
    workspace, project = f"ws-del-{tag}", f"p-del-{tag}"
    conn = psycopg2.connect(DATABASE_URL)
    conn.autocommit = True
    with conn.cursor() as cur:
        _pg_insert(cur, "workspaces", id=workspace, name=workspace)
        _pg_insert(cur, "projects", id=project, workspace_id=workspace, name=project)
    try:
        yield conn, workspace, project
    finally:
        with conn.cursor() as cur:
            # Projects, and every row above through them, go with the workspace.
            cur.execute("DELETE FROM workspaces WHERE id = %s", (workspace,))
        conn.close()


# ---------------------------------------------------------------------------
# Requests and ticks
# ---------------------------------------------------------------------------


def _request(conn, workspace: str, project: str, user: str, at: datetime | None = None) -> str:
    request_id = f"del-{uuid.uuid4().hex[:12]}"
    at = at or datetime.now(UTC)
    with conn.cursor() as cur:
        _pg_insert(
            cur,
            "trace_deletions",
            id=request_id,
            project_id=project,
            workspace_id=workspace,
            user_id=user,
            user_id_sha256=hashlib.sha256(user.encode()).hexdigest(),
            status="pending",
            requested_at=to_utc_naive(at),
            update_time=to_utc_naive(at),
        )
    return request_id


def _request_row(conn, request_id: str) -> dict:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT status, user_id, user_id_sha256, trace_ids, finding_ids, session_ids, "
            "counted_at, postgres_at "
            "FROM trace_deletions WHERE id = %s",
            (request_id,),
        )
        names = [column.name for column in cur.description]
        return dict(zip(names, cur.fetchone()))


def _step(report: TickReport, request_id: str) -> str | None:
    return next((r.step for r in report.requests if r.id == request_id), None)


def _run_until_done(
    ch, conn, request_ids: list[str], now: datetime, max_ticks: int = MAX_TICKS
) -> list[list]:
    steps: list[list] = []
    for _ in range(max_ticks):
        report = tick(ch, now=now)
        steps.append([_step(report, request_id) for request_id in request_ids])
        if all(_request_row(conn, r)["status"] == "done" for r in request_ids):
            return steps
        time.sleep(TICK_PAUSE_S)
    pytest.fail(f"requests {request_ids} not done after {max_ticks} ticks; last steps {steps[-5:]}")


def _records(conn, request_id: str) -> dict[tuple[str, str, datetime], tuple[int, str]]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT meter, source, hour_start, quantity, state FROM deleted_usage_hours "
            "WHERE request_id = %s",
            (request_id,),
        )
        return {(m, s, h): (q, state) for m, s, h, q, state in cur.fetchall()}


def _states(conn, request_id: str, meter: str) -> set[str]:
    return {
        state
        for (record_meter, _s, _h), (_q, state) in _records(conn, request_id).items()
        if record_meter == meter
    }


# ---------------------------------------------------------------------------
# ClickHouse state
# ---------------------------------------------------------------------------


def _rows_left(admin: Client, project: str, table: str, trace_ids) -> int:
    result = admin.query(
        f"SELECT count() FROM {table} "
        "WHERE project_id = {p:String} AND trace_id IN {ids:Array(String)}",
        parameters={"p": project, "ids": list(trace_ids)},
    )
    return int(result.result_rows[0][0])


def _running_mutations(admin: Client) -> list[tuple[str, str]]:
    """Each mutation in this database that is not done, as ``(table, mutation_id)``."""
    result = admin.query(
        "SELECT table, mutation_id FROM system.mutations "
        "WHERE database = currentDatabase() AND NOT is_done"
    )
    return [(row[0], row[1]) for row in result.result_rows]


def _running_spans_deletes(admin: Client) -> list[str]:
    return [mutation for table, mutation in _running_mutations(admin) if table == "spans"]


def _project_rows(admin: Client, project: str, table: str) -> int:
    result = admin.query(
        f"SELECT count() FROM {table} WHERE project_id = {{p:String}}", parameters={"p": project}
    )
    return int(result.result_rows[0][0])


def _mutation_ids(admin: Client, table: str) -> set[str]:
    result = admin.query(
        "SELECT mutation_id FROM system.mutations "
        "WHERE database = currentDatabase() AND table = {table:String}",
        parameters={"table": table},
    )
    return {row[0] for row in result.result_rows}


def _rca_count(conn, finding: str) -> int:
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM detector_rcas WHERE finding_id = %s", (finding,))
        return cur.fetchone()[0]


def _wait_for(condition: Callable[[], bool], what: str, timeout_s: float = 60.0) -> None:
    deadline = time.monotonic() + timeout_s
    while not condition():
        assert time.monotonic() < deadline, f"timed out waiting for {what}"
        time.sleep(0.2)


# ---------------------------------------------------------------------------
# Usage, as billing counts it
# ---------------------------------------------------------------------------


def _live_usage(conn, workspace: str, project: str, window: str) -> Usage:
    start, end = WINDOWS[window]
    details = asyncio.run(usage.get_usage_details(project_ids=project, start=start, end=end))
    counts: Usage = {
        "traces": details.traces,
        "spans": details.spans,
        "detector_runs": details.detector_runs,
    }
    for source, bucket in details.by_source.items():
        counts[f"{source} traces"] = bucket.traces
        counts[f"{source} spans"] = bucket.spans
    with conn.cursor() as cur:
        cur.execute(
            RCA_USAGE,
            {"workspace": workspace, "start": to_utc_naive(start), "end": to_utc_naive(end)},
        )
        counts["rca_runs"], counts["rca_cost"] = cur.fetchone()
    return counts


def _added_back(conn, workspace: str, project: str, window: str) -> Usage:
    start, end = WINDOWS[window]
    added: Usage = defaultdict(int)
    with conn.cursor() as cur:
        cur.execute(
            ADDED_BACK,
            {
                "workspace": workspace,
                "project": project,
                "start": to_utc_naive(start),
                "end": to_utc_naive(end),
            },
        )
        for meter, source, quantity in cur.fetchall():
            added[meter] += quantity
            if meter in ("traces", "spans"):
                added[f"{source} {meter}"] += quantity
    return dict(added)


def _plus(a: Usage, b: Usage) -> Usage:
    return {key: a.get(key, 0) + b.get(key, 0) for key in a.keys() | b.keys()}


# ---------------------------------------------------------------------------
# The whole deletion: one user's traces, everything derived from them, and another user
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Ids:
    workspace: str
    project: str
    tag: str

    def _uuid(self, name: str) -> str:
        return str(uuid.uuid5(uuid.NAMESPACE_URL, f"{self.tag}/{name}"))

    @property
    def t1(self) -> str:
        return f"t1-{self.tag}"

    @property
    def t2(self) -> str:
        return f"t2-{self.tag}"

    @property
    def other(self) -> str:
        """The other user's trace."""
        return f"u2-{self.tag}"

    @property
    def detector(self) -> str:
        return f"det-{self.tag}"

    @property
    def loop_detector(self) -> str:
        return f"loop-det-{self.tag}"

    @property
    def signal(self) -> str:
        return f"sig-{self.tag}"

    @property
    def runs(self) -> dict[str, str]:
        """t1's completed run with a finding; t2's failures with and without inference
        usage, and its Loop run."""
        return {name: self._uuid(name) for name in ("found", "billed", "unbilled", "loop")}

    @property
    def finding(self) -> str:
        return self._uuid("finding")

    @property
    def other_finding(self) -> str:
        return self._uuid("other-finding")

    @property
    def self_trace(self) -> str:
        """The detector run's own trace."""
        return self.runs["found"].replace("-", "")

    @property
    def rca_traces(self) -> tuple[str, str]:
        """Attempt 1's agent trace is the finding id without dashes."""
        return self.finding.replace("-", ""), self._uuid("attempt-2").replace("-", "")

    @property
    def follow_up_trace(self) -> str:
        return self._uuid("follow-up").replace("-", "")

    @property
    def sessions(self) -> tuple[str, str]:
        """The RCA's sessions, one per attempt."""
        return f"rca1-{self.tag}", f"rca2-{self.tag}"

    @property
    def other_session(self) -> str:
        return f"rca-u2-{self.tag}"


def _seed_clickhouse(admin: Client, ids: Ids) -> None:
    p = ids.project
    agent_traces = (*ids.rca_traces, ids.follow_up_trace)
    # t1's placeholder, written before its root row named the user.
    _insert(admin, "traces", [_trace_row(p, ids.t1, T0)])
    _insert(
        admin,
        "traces",
        [
            _trace_row(p, ids.t1, ROOT_AT, user="u1", started=T0),
            _trace_row(p, ids.t2, T0, user="u1"),
            _trace_row(p, ids.other, T0, user="u2"),
            _trace_row(p, ids.self_trace, T0, source="detector"),
            *[_trace_row(p, trace, T0, source="agent") for trace in agent_traces],
        ],
    )
    _insert(
        admin,
        "spans",
        [
            *[_span_row(p, f"{ids.t1}-s{i}", ids.t1, T0) for i in range(3)],
            _span_row(p, f"{ids.t2}-s0", ids.t2, T0),
            _span_row(p, f"{ids.other}-s0", ids.other, T0),
            _span_row(p, f"{ids.self_trace}-s0", ids.self_trace, T0, source="detector"),
            *[_span_row(p, f"{trace}-s0", trace, T0, source="agent") for trace in agent_traces],
        ],
    )
    # A second row of one of t1's spans, as an update writes it.
    _insert(
        admin,
        "spans",
        [_span_row(p, f"{ids.t1}-s2", ids.t1, T0, updated=T0 + timedelta(seconds=1))],
    )
    runs = ids.runs
    _insert(
        admin,
        "detector_runs",
        [
            _run_row(p, runs["found"], ids.t1, ids.detector, finding=ids.finding),
            _run_row(p, runs["billed"], ids.t2, ids.detector, status="failed"),
            _run_row(
                p, runs["unbilled"], ids.t2, ids.detector, status="failed", used_inference=False
            ),
            _run_row(p, runs["loop"], ids.t2, ids.loop_detector, source="loop"),
        ],
    )
    _insert(admin, "detector_findings", [_finding_row(p, ids.finding, ids.t1)])
    _insert(
        admin,
        "signal_assignments",
        [_assignment_row(p, ids.detector, runs["found"], ids.t1, ids.signal)],
    )


def _message(cur, ids: Ids, message_id: str, session: str, at: datetime, **kw) -> None:
    _pg_insert(
        cur,
        "ai_messages",
        id=message_id,
        workspace_id=ids.workspace,
        session_id=session,
        kind="rca",
        turn_kind=kw.get("turn_kind", "rca_execution"),
        role=kw.get("role", "assistant"),
        content=kw["content"],
        metadata=Json(kw["metadata"]) if "metadata" in kw else None,
        model="test-model",
        provider="test-provider",
        is_byok=False,
        input_tokens=kw.get("input_tokens"),
        output_tokens=kw.get("output_tokens"),
        cost_usd=kw.get("cost"),
        create_time=to_utc_naive(at),
    )


def _minutes(m: int) -> datetime:
    """``m`` minutes after T0, as Postgres stores it."""
    return to_utc_naive(T0 + timedelta(minutes=m))


def _seed_postgres(conn, ids: Ids) -> None:
    p = ids.project
    with conn.cursor() as cur:
        _pg_insert(
            cur,
            "detectors",
            id=ids.detector,
            project_id=p,
            name="failures",
            template="failure",
            prompt="Find failures.",
            output_schema=Json({}),
            enable_signals=True,
            signals_enabled_at=to_utc_naive(T0 - timedelta(days=1)),
            update_time=to_utc_naive(T0),
        )
        _pg_insert(
            cur,
            "signals",
            id=ids.signal,
            project_id=p,
            detector_id=ids.detector,
            title="Tool timeouts",
            criteria_covers="Tool calls that time out.",
            criteria_excludes="Everything else.",
            anchor_text="The tool call timed out.",
            first_seen_at=to_utc_naive(T0),
            last_seen_at=to_utc_naive(T0),
            update_time=to_utc_naive(T0),
        )
        _pg_insert(
            cur,
            "signal_hits",
            run_id=ids.runs["found"],
            signal_id=ids.signal,
            project_id=p,
            detector_id=ids.detector,
            trace_id=ids.t1,
            finding_id=ids.finding,
            seen_at=to_utc_naive(T0),
        )
        _pg_insert(
            cur, "project_labels", id=f"pl-{ids.tag}", project_id=p, name="bad", created_by="x"
        )
        _pg_insert(
            cur,
            "labels",
            id=f"l-{ids.tag}",
            project_id=p,
            trace_id=ids.t1,
            value="bad",
            source="SDK",
        )

        # The first user's RCA: two attempts, each with its agent trace and its session.
        _pg_insert(
            cur,
            "detector_rcas",
            id=f"rca-{ids.tag}",
            finding_id=ids.finding,
            project_id=p,
            session_id=ids.sessions[1],
            status="done",
            result="The tool call timed out.",
            create_time=_minutes(10),
            completed_at=_minutes(40),
        )
        for attempt, (trace, session, started) in enumerate(
            zip(ids.rca_traces, ids.sessions, (10, 25)), start=1
        ):
            execution = f"exec{attempt}-{ids.tag}"
            _pg_insert(
                cur,
                "detector_rca_executions",
                id=execution,
                finding_id=ids.finding,
                project_id=p,
                attempt=attempt,
                trace_id=trace,
                trace_status="available",
                started_at=_minutes(started),
            )
            _pg_insert(
                cur,
                "ai_sessions",
                id=session,
                project_id=p,
                workspace_id=ids.workspace,
                title=f"Root cause, attempt {attempt}",
                metadata=Json({"attempt": attempt}),
                execution_id=execution,
            )
            _message(
                cur,
                ids,
                f"{session}-answer",
                session,
                T0 + timedelta(minutes=started + 10),
                content=f"Attempt {attempt}: the tool call timed out.",
                metadata={"tool": "search"},
                input_tokens=100,
                output_tokens=50,
                cost=Decimal("0.25") * attempt,
            )
        # A follow-up in attempt 2's session; its turn has an agent trace of its own.
        _message(
            cur,
            ids,
            f"{ids.sessions[1]}-question",
            ids.sessions[1],
            T0 + timedelta(minutes=44),
            turn_kind="rca_followup",
            role="user",
            content="Why did it time out?",
        )
        _message(
            cur,
            ids,
            f"{ids.sessions[1]}-follow-up",
            ids.sessions[1],
            T0 + timedelta(minutes=45),
            turn_kind="rca_followup",
            content="The upstream service was slow.",
            metadata={"traceId": ids.follow_up_trace},
            input_tokens=10,
            output_tokens=5,
            cost=Decimal("0.125"),
        )

        # The other user's RCA and its session.
        _pg_insert(
            cur,
            "ai_sessions",
            id=ids.other_session,
            project_id=p,
            workspace_id=ids.workspace,
            title="Root cause, other user",
            metadata=Json({"attempt": 1}),
        )
        _pg_insert(
            cur,
            "detector_rcas",
            id=f"rca-u2-{ids.tag}",
            finding_id=ids.other_finding,
            project_id=p,
            session_id=ids.other_session,
            status="done",
            result="The model was rate limited.",
            create_time=_minutes(10),
        )
        _message(
            cur,
            ids,
            f"{ids.other_session}-answer",
            ids.other_session,
            T0 + timedelta(minutes=20),
            content="The model was rate limited.",
            metadata={"tool": "search"},
            input_tokens=40,
            output_tokens=20,
            cost=Decimal("0.0625"),
        )


def _other_user_state(admin: Client, conn, ids: Ids) -> dict:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT status, result, session_id FROM detector_rcas WHERE finding_id = %s",
            (ids.other_finding,),
        )
        rcas = cur.fetchall()
        cur.execute("SELECT title, metadata FROM ai_sessions WHERE id = %s", (ids.other_session,))
        sessions = cur.fetchall()
        cur.execute(
            "SELECT id, content, metadata, input_tokens, output_tokens, cost_usd "
            "FROM ai_messages WHERE session_id = %s ORDER BY id",
            (ids.other_session,),
        )
        messages = cur.fetchall()
    return {
        "clickhouse": {
            t: _rows_left(admin, ids.project, t, [ids.other]) for t in ("traces", "spans")
        },
        "rcas": rcas,
        "sessions": sessions,
        "messages": messages,
    }


def _rca_messages(conn, ids: Ids) -> list[tuple]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id, content, metadata, input_tokens, output_tokens, cost_usd "
            "FROM ai_messages WHERE session_id = ANY(%s) ORDER BY id",
            (list(ids.sessions),),
        )
        return cur.fetchall()


@dataclass
class Deleted:
    admin: Client
    conn: object
    ids: Ids
    request: dict
    records: dict
    before: dict[str, Usage]
    after: dict[str, Usage]
    added_back: dict[str, Usage]
    other_before: dict
    other_after: dict
    messages_before: list[tuple]
    messages_after: list[tuple]
    sessions_after: list[tuple]


@pytest.fixture(scope="module")
def deleted(clickhouse) -> Iterator[Deleted]:
    with pytest.MonkeyPatch.context() as mp, _workspace() as (conn, workspace, project):
        ch = ClickHouseClient(clickhouse)
        mp.setattr(settings, "database_url", DATABASE_URL)
        mp.setattr(usage, "get_clickhouse_client", lambda: ch)
        ids = Ids(workspace=workspace, project=project, tag=uuid.uuid4().hex[:8])
        _seed_clickhouse(clickhouse, ids)
        _seed_postgres(conn, ids)

        before = {w: _live_usage(conn, workspace, project, w) for w in WINDOWS}
        other_before = _other_user_state(clickhouse, conn, ids)
        messages_before = _rca_messages(conn, ids)

        request_id = _request(conn, workspace, project, "u1")
        _run_until_done(ch, conn, [request_id], RUN_AT)

        with conn.cursor() as cur:
            cur.execute(
                "SELECT title, metadata FROM ai_sessions WHERE id = ANY(%s)", (list(ids.sessions),)
            )
            sessions_after = cur.fetchall()
        yield Deleted(
            admin=clickhouse,
            conn=conn,
            ids=ids,
            request=_request_row(conn, request_id),
            records=_records(conn, request_id),
            before=before,
            after={w: _live_usage(conn, workspace, project, w) for w in WINDOWS},
            added_back={w: _added_back(conn, workspace, project, w) for w in WINDOWS},
            other_before=other_before,
            other_after=_other_user_state(clickhouse, conn, ids),
            messages_before=messages_before,
            messages_after=_rca_messages(conn, ids),
            sessions_after=sessions_after,
        )


def test_billing_counted_every_seeded_row_before_the_delete(deleted):
    assert deleted.before["all-time"] == SEEDED_USAGE


def _counted_over_before(deleted: Deleted, window: str) -> dict:
    """Each meter billing counts more of after the delete than before, with both counts."""
    billed = _plus(deleted.after[window], deleted.added_back[window])
    before = deleted.before[window]
    return {
        key: (billed.get(key, 0), before.get(key, 0))
        for key in billed.keys() | before.keys()
        if billed.get(key, 0) > before.get(key, 0)
    }


@pytest.mark.parametrize("window", WHOLE_WINDOWS)
def test_billing_counts_the_same_usage_after_the_delete_for_whole_hours(deleted, window):
    start, end = WINDOWS[window]
    on_the_hour = [t.minute == t.second == t.microsecond == 0 for t in (start, end)]
    assert all(on_the_hour) and end >= LAST_WRITE_HOUR_END

    billed = _plus(deleted.after[window], deleted.added_back[window])

    assert billed == deleted.before[window]


@pytest.mark.parametrize("window", ENDS_BEFORE_LAST_WRITE)
def test_billing_never_counts_more_than_before_for_a_window_that_ends_before_the_last_write(
    deleted, window
):
    assert WINDOWS[window][1] <= LAST_WRITE

    assert _counted_over_before(deleted, window) == {}


@pytest.mark.parametrize("window", CUT_WINDOWS)
def test_billing_never_counts_more_than_before_for_a_window_that_cuts_an_hour(deleted, window):
    assert _counted_over_before(deleted, window) == {}


def test_the_records_hold_what_billing_counted_for_each_hour(deleted):
    hour, next_hour = to_utc_naive(HOUR0), to_utc_naive(HOUR0 + timedelta(hours=1))

    assert {key: quantity for key, (quantity, _state) in deleted.records.items()} == {
        # t2; t1 counts once, at its newest row's hour.
        ("traces", "user", hour): 1,
        ("traces", "user", next_hour): 1,
        ("traces", "detector", hour): 1,
        ("traces", "agent", hour): 3,
        # t1's three spans, one of them written twice, and t2's.
        ("spans", "user", hour): 4,
        ("spans", "detector", hour): 1,
        ("spans", "agent", hour): 3,
        # The completed run and the failure that used inference; not the Loop run.
        ("detector_runs", "detector", hour): 2,
        ("rca_runs", "agent", hour): 1,
    }


def test_every_record_is_applied(deleted):
    assert deleted.records
    assert {state for _quantity, state in deleted.records.values()} == {"applied"}


def test_the_request_covers_the_users_traces_and_the_agent_traces_derived_from_them(deleted):
    ids = deleted.ids
    run_traces = {run_id.replace("-", "") for run_id in ids.runs.values()}

    assert deleted.request["status"] == "done"
    assert set(deleted.request["trace_ids"]) == {
        ids.t1,
        ids.t2,
        *run_traces,
        *ids.rca_traces,
        ids.follow_up_trace,
    }
    assert deleted.request["finding_ids"] == [ids.finding]
    assert deleted.request["session_ids"] == sorted(ids.sessions)


def test_a_done_request_keeps_nothing_that_identifies_the_user(deleted):
    assert deleted.request["status"] == "done"
    assert (deleted.request["user_id"], deleted.request["user_id_sha256"]) == (None, "")


def test_none_of_the_users_rows_is_left(deleted):
    ids, trace_ids = deleted.ids, deleted.request["trace_ids"]

    left = {table: _rows_left(deleted.admin, ids.project, table, trace_ids) for table in TABLES}
    assert left == dict.fromkeys(TABLES, 0)
    with deleted.conn.cursor() as cur:
        cur.execute(
            """
            SELECT
                (SELECT count(*) FROM detector_rcas WHERE finding_id = %(finding)s),
                (SELECT count(*) FROM detector_rca_executions WHERE finding_id = %(finding)s),
                (SELECT count(*) FROM signal_hits
                 WHERE project_id = %(project)s AND trace_id = ANY(%(traces)s)),
                (SELECT count(*) FROM labels
                 WHERE project_id = %(project)s AND trace_id = ANY(%(traces)s))
            """,
            {"finding": ids.finding, "project": ids.project, "traces": trace_ids},
        )
        assert cur.fetchone() == (0, 0, 0, 0)


def test_the_other_users_rows_and_session_text_are_unchanged(deleted):
    assert deleted.other_before["clickhouse"] == {"traces": 1, "spans": 1}
    assert deleted.other_before["rcas"] and deleted.other_before["messages"]
    assert deleted.other_after == deleted.other_before


def test_the_users_rca_sessions_lose_their_text_and_keep_tokens_and_cost(deleted):
    def usage_columns(rows):
        return [(message_id, *rest) for message_id, _content, _metadata, *rest in rows]

    assert len(deleted.messages_before) == 4
    assert usage_columns(deleted.messages_after) == usage_columns(deleted.messages_before)
    assert {(content, metadata) for _id, content, metadata, *_ in deleted.messages_after} == {
        ("", None)
    }
    assert deleted.sessions_after == [(None, None), (None, None)]


# ---------------------------------------------------------------------------
# Waiting, overlap and an abandoned delete, each in a project of its own
# ---------------------------------------------------------------------------


@dataclass
class Scene:
    admin: Client
    ch: ClickHouseClient
    conn: object
    workspace: str
    project: str


@pytest.fixture()
def scene(clickhouse, monkeypatch) -> Iterator[Scene]:
    monkeypatch.setattr(settings, "database_url", DATABASE_URL)
    with _workspace() as (conn, workspace, project):
        yield Scene(clickhouse, ClickHouseClient(clickhouse), conn, workspace, project)


def test_a_request_waits_while_its_traces_were_written_within_the_settle_time(scene, caplog):
    _seed_user_trace(scene.admin, scene.project, f"{scene.project}-t", "u-recent")
    request_id = _request(scene.conn, scene.workspace, scene.project, "u-recent")
    early = T0 + timedelta(hours=1)

    assert _step(tick(scene.ch, now=early), request_id) == "fixed"
    with caplog.at_level(logging.INFO, logger=JOB_LOGGER):
        assert _step(tick(scene.ch, now=early), request_id) == "settling"

    assert "recent writes" in caplog.text
    row = _request_row(scene.conn, request_id)
    assert (row["status"], row["counted_at"]) == ("pending", None)
    assert _records(scene.conn, request_id) == {}


def test_a_request_waits_while_an_rca_of_its_findings_is_in_flight(scene, caplog):
    trace, finding = f"{scene.project}-t", str(uuid.uuid4())
    _seed_user_trace(scene.admin, scene.project, trace, "u-rca")
    _insert(
        scene.admin,
        "detector_runs",
        [_run_row(scene.project, str(uuid.uuid4()), trace, "det", finding=finding)],
    )
    _insert(scene.admin, "detector_findings", [_finding_row(scene.project, finding, trace)])
    with scene.conn.cursor() as cur:
        _pg_insert(
            cur,
            "detector_rcas",
            id=f"rca-{finding}",
            finding_id=finding,
            project_id=scene.project,
            status="pending",
            create_time=to_utc_naive(T0),
        )
        _pg_insert(
            cur,
            "detector_rca_executions",
            id=f"exec-{finding}",
            finding_id=finding,
            project_id=scene.project,
            attempt=1,
            trace_id=finding.replace("-", ""),
            started_at=to_utc_naive(T0 + timedelta(hours=6, minutes=59)),
        )
    request_id = _request(scene.conn, scene.workspace, scene.project, "u-rca")

    assert _step(tick(scene.ch, now=SETTLED_AT), request_id) == "fixed"
    with caplog.at_level(logging.INFO, logger=JOB_LOGGER):
        assert _step(tick(scene.ch, now=SETTLED_AT), request_id) == "settling"

    assert "RCA in flight" in caplog.text
    assert _request_row(scene.conn, request_id)["status"] == "pending"
    assert _records(scene.conn, request_id) == {}


def test_two_requests_over_the_same_trace_record_its_rows_once(scene):
    """The trace names two users; both requests keep it, and the one counted first records it."""
    trace = f"{scene.project}-shared"
    _insert(
        scene.admin,
        "traces",
        [
            _trace_row(scene.project, trace, T0, user="u-first"),
            # Another start date, so no merge collapses the two rows into one.
            _trace_row(scene.project, trace, T0, user="u-second", started=T0 - timedelta(days=1)),
        ],
    )
    _insert(scene.admin, "spans", [_span_row(scene.project, f"{trace}-s0", trace, T0)])
    assert _rows_left(scene.admin, scene.project, "traces", [trace]) == 2
    now = datetime.now(UTC)
    first = _request(
        scene.conn, scene.workspace, scene.project, "u-first", now - timedelta(seconds=2)
    )
    second = _request(
        scene.conn, scene.workspace, scene.project, "u-second", now - timedelta(seconds=1)
    )

    _run_until_done(scene.ch, scene.conn, [first, second], SETTLED_AT)

    assert _request_row(scene.conn, first)["trace_ids"] == [trace]
    assert _request_row(scene.conn, second)["trace_ids"] == [trace]
    assert _records(scene.conn, second) == {}
    recorded: dict[str, int] = defaultdict(int)
    for (meter, _source, _hour), (quantity, _state) in _records(scene.conn, first).items():
        recorded[meter] += quantity
    assert dict(recorded) == {"traces": 1, "spans": 1}
    left = {t: _rows_left(scene.admin, scene.project, t, [trace]) for t in ("traces", "spans")}
    assert left == {"traces": 0, "spans": 0}


def test_a_request_is_done_only_once_a_trace_it_shares_with_an_open_request_is_gone(scene):
    """Users A and B share a trace; A's other trace keeps getting writes, so A stays open.

    B deletes the shared trace itself, so its done means the user's traces are gone.
    """
    p = scene.project
    shared, busy = f"{p}-shared", f"{p}-busy"
    _insert(
        scene.admin,
        "traces",
        [
            _trace_row(p, shared, T0, user="u-a"),
            # Another start date, so no merge collapses the two rows into one.
            _trace_row(p, shared, T0, user="u-b", started=T0 - timedelta(days=1)),
        ],
    )
    _insert(scene.admin, "spans", [_span_row(p, f"{shared}-s0", shared, T0)])
    made = datetime.now(UTC)
    _seed_user_trace(scene.admin, p, busy, "u-a", at=made)
    # A is fixed first, so it already holds the shared trace when B is fixed.
    a = _request(scene.conn, scene.workspace, p, "u-a", made - timedelta(seconds=2))
    b = _request(scene.conn, scene.workspace, p, "u-b", made - timedelta(seconds=1))

    # Ticks at the wall clock, each after a new write to A's other trace.
    for _ in range(MAX_TICKS):
        now = datetime.now(UTC)
        _write_span(scene.admin, p, busy, now)
        tick(scene.ch, now=now)
        if _request_row(scene.conn, b)["status"] == "done":
            break
        time.sleep(TICK_PAUSE_S)
    else:
        pytest.fail(f"request {b} not done after {MAX_TICKS} ticks")

    # Checked as soon as B is done; nothing writes the shared trace again.
    left = {t: _rows_left(scene.admin, p, t, [shared]) for t in ("traces", "spans")}
    assert left == {"traces": 0, "spans": 0}
    assert _request_row(scene.conn, b)["trace_ids"] == [shared]
    row = _request_row(scene.conn, a)
    assert (row["status"], row["counted_at"], row["trace_ids"]) == ("pending", None, [busy, shared])
    # Only B has counted, so the shared trace is recorded once, by B.
    assert _records(scene.conn, a) == {}
    recorded: dict[str, int] = defaultdict(int)
    for (meter, _source, _hour), (quantity, _state) in _records(scene.conn, b).items():
        recorded[meter] += quantity
    assert dict(recorded) == {"traces": 1, "spans": 1}


def test_requests_that_stay_open_do_not_hold_back_a_newer_one(scene, monkeypatch):
    """Two older requests fill each tick's limit and keep settling; a newer one still gets
    its turns, since each tick takes the requests it looked at longest ago."""
    monkeypatch.setattr(trace_deletion, "MAX_REQUESTS_PER_TICK", 2)
    p, idle = scene.project, f"{scene.project}-idle"
    with scene.conn.cursor() as cur:
        _pg_insert(cur, "projects", id=idle, workspace_id=scene.workspace, name=idle)
    made = datetime.now(UTC)
    busy: dict[str, str] = {}
    for age, user in ((2, "u-busy-1"), (1, "u-busy-2")):
        trace = f"{p}-{user}"
        _seed_user_trace(scene.admin, p, trace, user, at=made)
        busy[_request(scene.conn, scene.workspace, p, user, made - timedelta(seconds=age))] = trace
    # A user with no traces in another project: nothing to wait for, so four steps take
    # its request to done.
    newer = _request(scene.conn, scene.workspace, idle, "u-idle", made)

    # Three requests share two places a tick, so the newer one is taken at least every
    # other tick: eight ticks at most, with room to spare.
    steps: list[dict[str, str]] = []
    for _ in range(12):
        now = datetime.now(UTC)
        # A new write to each older request's trace, so it stays settling.
        for trace in busy.values():
            _write_span(scene.admin, p, trace, now)
        report = tick(scene.ch, now=now)
        assert len(report.requests) <= 2
        steps.append({r.id: r.step for r in report.requests})
        if _request_row(scene.conn, newer)["status"] == "done":
            break

    taken = [s[newer] for s in steps if newer in s]
    assert taken == ["fixed", "counted", "deleting", "done"], steps
    for request_id in busy:
        taken = [s[request_id] for s in steps if request_id in s]
        assert taken[0] == "fixed" and set(taken[1:]) == {"settling"}, steps
        row = _request_row(scene.conn, request_id)
        assert (row["status"], row["counted_at"]) == ("pending", None)


def test_a_killed_delete_is_submitted_again_and_its_records_wait_for_the_rows(scene):
    trace = f"{scene.project}-t"
    _seed_user_trace(scene.admin, scene.project, trace, "u-killed", spans=2)
    request_id = _request(scene.conn, scene.workspace, scene.project, "u-killed")
    _wait_for(lambda: not _running_mutations(scene.admin), "earlier mutations to finish")

    # With merges stopped, the spans delete stays queued until it is killed.
    scene.admin.command("SYSTEM STOP MERGES spans")
    try:
        steps = [_step(tick(scene.ch, now=SETTLED_AT), request_id) for _ in range(3)]
        assert steps == ["fixed", "counted", "deleting"]
        queued = _running_spans_deletes(scene.admin)
        assert len(queued) == 1, f"expected one queued spans delete, found {queued}"
        scene.admin.command(
            "KILL MUTATION WHERE database = currentDatabase() AND table = 'spans' AND NOT is_done"
        )
        _wait_for(lambda: not _running_spans_deletes(scene.admin), "the killed delete to go")
    finally:
        scene.admin.command("SYSTEM START MERGES spans")

    assert _rows_left(scene.admin, scene.project, "spans", [trace]) == 2
    assert _states(scene.conn, request_id, "spans") == {"pending"}
    submitted = _mutation_ids(scene.admin, "spans")

    assert _step(tick(scene.ch, now=SETTLED_AT), request_id) == "deleting"
    assert _mutation_ids(scene.admin, "spans") - submitted, (
        "the spans delete was not submitted again"
    )
    assert _states(scene.conn, request_id, "spans") == {"pending"}

    _run_until_done(scene.ch, scene.conn, [request_id], SETTLED_AT)
    assert _rows_left(scene.admin, scene.project, "spans", [trace]) == 0
    assert _states(scene.conn, request_id, "spans") == {"applied"}


def test_signal_assignments_and_postgres_rows_wait_for_the_detector_runs_delete(scene):
    trace, finding, run = f"{scene.project}-t", str(uuid.uuid4()), str(uuid.uuid4())
    _seed_user_trace(scene.admin, scene.project, trace, "u-order")
    _insert(
        scene.admin,
        "detector_runs",
        [_run_row(scene.project, run, trace, "det", finding=finding)],
    )
    _insert(scene.admin, "detector_findings", [_finding_row(scene.project, finding, trace)])
    _insert(
        scene.admin,
        "signal_assignments",
        [_assignment_row(scene.project, "det", run, trace, "sig")],
    )
    with scene.conn.cursor() as cur:
        _pg_insert(
            cur,
            "detector_rcas",
            id=f"rca-{finding}",
            finding_id=finding,
            project_id=scene.project,
            status="done",
            create_time=to_utc_naive(T0),
        )
    request_id = _request(scene.conn, scene.workspace, scene.project, "u-order")
    _wait_for(lambda: not _running_mutations(scene.admin), "earlier mutations to finish")
    assignment_deletes = _mutation_ids(scene.admin, "signal_assignments")

    def assignments_submitted() -> bool:
        return bool(_mutation_ids(scene.admin, "signal_assignments") - assignment_deletes)

    # With merges stopped, the detector_runs delete stays queued.
    scene.admin.command("SYSTEM STOP MERGES detector_runs")
    try:
        steps = [_step(tick(scene.ch, now=SETTLED_AT), request_id) for _ in range(3)]
        assert steps == ["fixed", "counted", "deleting"]
        queued = [table for table, _id in _running_mutations(scene.admin)]
        assert queued.count("detector_runs") == 1, (
            f"expected a queued detector_runs delete: {queued}"
        )
        # Every other source table's delete finishes, so only detector_runs holds the request.
        others = ("traces", "spans", "detector_findings")
        _wait_for(
            lambda: not any(_rows_left(scene.admin, scene.project, t, [trace]) for t in others),
            "the other tables' deletes",
        )

        held = [_step(tick(scene.ch, now=SETTLED_AT), request_id) for _ in range(2)]

        assert held == ["deleting", "deleting"]
        assert _rows_left(scene.admin, scene.project, "detector_runs", [trace]) == 1
        assert not assignments_submitted()
        assert _rca_count(scene.conn, finding) == 1
        assert _request_row(scene.conn, request_id)["postgres_at"] is None
    finally:
        scene.admin.command("SYSTEM START MERGES detector_runs")

    # After each tick: its step, whether the Postgres rows are deleted, and whether the
    # signal_assignments delete has been submitted.
    seen: list[tuple[str | None, bool, bool]] = []
    for _ in range(MAX_TICKS):
        step = _step(tick(scene.ch, now=SETTLED_AT), request_id)
        seen.append(
            (
                step,
                _request_row(scene.conn, request_id)["postgres_at"] is not None,
                assignments_submitted(),
            )
        )
        if step == "done":
            break
        time.sleep(TICK_PAUSE_S)

    assert seen[-1][0] == "done", f"not done after {MAX_TICKS} ticks; seen {seen[-5:]}"
    first_postgres = next((i for i, (_s, postgres, _a) in enumerate(seen) if postgres), None)
    first_assignments = next((i for i, (_s, _p, assigned) in enumerate(seen) if assigned), None)
    assert first_postgres is not None and first_assignments is not None, seen
    # The tick that deletes the Postgres rows stops there, so the signal_assignments
    # delete goes out on a later tick.
    assert first_postgres < first_assignments, seen
    assert all(postgres for _s, postgres, assigned in seen if assigned), seen
    assert _rca_count(scene.conn, finding) == 0
    left = {t: _rows_left(scene.admin, scene.project, t, [trace]) for t in TABLES}
    assert left == dict.fromkeys(TABLES, 0)


def test_a_set_larger_than_one_batch_is_deleted_over_two_batches_per_table(scene):
    """One more trace than a delete takes at once: each table gets a second delete."""
    traces = [uuid.uuid4().hex for _ in range(DELETE_CHUNK + 1)]
    _insert(
        scene.admin, "traces", [_trace_row(scene.project, t, T0, user="u-many") for t in traces]
    )
    _insert(scene.admin, "spans", [_span_row(scene.project, f"{t}-s0", t, T0) for t in traces])
    request_id = _request(scene.conn, scene.workspace, scene.project, "u-many")
    deletes_before = {t: _mutation_ids(scene.admin, t) for t in ("traces", "spans")}

    # Two batches per table, each waiting for the previous delete to finish.
    _run_until_done(scene.ch, scene.conn, [request_id], SETTLED_AT, max_ticks=2 * MAX_TICKS)

    left = {t: _project_rows(scene.admin, scene.project, t) for t in ("traces", "spans")}
    assert left == {"traces": 0, "spans": 0}
    deletes = {t: len(_mutation_ids(scene.admin, t) - ids) for t, ids in deletes_before.items()}
    assert deletes == {"traces": 2, "spans": 2}
    records = _records(scene.conn, request_id)
    assert {state for _quantity, state in records.values()} == {"applied"}
    recorded: dict[str, int] = defaultdict(int)
    for (meter, _source, _hour), (quantity, _state) in records.items():
        recorded[meter] += quantity
    assert dict(recorded) == {"traces": DELETE_CHUNK + 1, "spans": DELETE_CHUNK + 1}


def test_a_row_written_between_the_count_and_the_postgres_step_is_deleted_unrecorded(
    scene, monkeypatch
):
    # No margin: counted_at is the wall-clock time of the count.
    monkeypatch.setattr(trace_deletion, "COUNT_MARGIN", timedelta(0))
    trace, finding, run = f"{scene.project}-t", str(uuid.uuid4()), str(uuid.uuid4())
    _seed_user_trace(scene.admin, scene.project, trace, "u-late", spans=2)
    _insert(
        scene.admin,
        "detector_runs",
        [_run_row(scene.project, run, trace, "det", finding=finding)],
    )
    _insert(scene.admin, "detector_findings", [_finding_row(scene.project, finding, trace)])
    _insert(
        scene.admin,
        "signal_assignments",
        [_assignment_row(scene.project, "det", run, trace, "sig")],
    )
    request_id = _request(scene.conn, scene.workspace, scene.project, "u-late")
    _wait_for(lambda: not _running_mutations(scene.admin), "earlier mutations to finish")

    # With merges stopped, the detector_runs delete holds the request before its
    # Postgres step.
    scene.admin.command("SYSTEM STOP MERGES detector_runs")
    try:
        steps = [_step(tick(scene.ch, now=SETTLED_AT), request_id) for _ in range(3)]
        assert steps == ["fixed", "counted", "deleting"]
        counted = {
            key: quantity for key, (quantity, _state) in _records(scene.conn, request_id).items()
        }
        _wait_for(
            lambda: not _rows_left(scene.admin, scene.project, "spans", [trace]),
            "the spans delete",
        )
        assert _step(tick(scene.ch, now=SETTLED_AT), request_id) == "deleting"
        row = _request_row(scene.conn, request_id)
        assert row["postgres_at"] is None

        # A late span of the trace, written after the count.
        late_at = row["counted_at"].replace(tzinfo=UTC) + timedelta(milliseconds=100)
        _insert(scene.admin, "spans", [_span_row(scene.project, f"{trace}-late", trace, late_at)])
        assert _rows_left(scene.admin, scene.project, "spans", [trace]) == 1
        # Before the Postgres step, spans count as done against counted_at, so the late
        # span gets no delete yet.
        spans_deletes = _mutation_ids(scene.admin, "spans")
        assert _step(tick(scene.ch, now=SETTLED_AT), request_id) == "deleting"
        assert _mutation_ids(scene.admin, "spans") == spans_deletes
        assert _request_row(scene.conn, request_id)["postgres_at"] is None
        # So the Postgres step's wall-clock stamp is later than the late span.
        time.sleep(1)
    finally:
        scene.admin.command("SYSTEM START MERGES detector_runs")

    _run_until_done(scene.ch, scene.conn, [request_id], SETTLED_AT)

    row = _request_row(scene.conn, request_id)
    assert row["postgres_at"] > row["counted_at"]
    left = {t: _rows_left(scene.admin, scene.project, t, row["trace_ids"]) for t in TABLES}
    assert left == dict.fromkeys(TABLES, 0)
    records = _records(scene.conn, request_id)
    assert {key: quantity for key, (quantity, _state) in records.items()} == counted
    hour = to_utc_naive(HOUR0)
    assert {k: q for k, q in counted.items() if k[0] == "spans"} == {("spans", "user", hour): 2}
    assert {state for _quantity, state in records.values()} == {"applied"}


def test_the_set_is_the_users_traces_stored_when_the_first_tick_fixes_the_request(scene):
    """Membership has no time bound; only what is stored when the request is fixed counts."""
    p, written_at = scene.project, T0 + timedelta(minutes=30)
    inside, outside = f"{p}-inside", f"{p}-outside"
    request_id = _request(scene.conn, scene.workspace, p, "u-snap", at=T0)
    # Written after the request was made, before a tick picks it up.
    _seed_user_trace(scene.admin, p, inside, "u-snap", at=written_at)

    assert _step(tick(scene.ch, now=SETTLED_AT), request_id) == "fixed"
    # Written after the request was fixed: not in the set, so it outlives the request.
    _seed_user_trace(scene.admin, p, outside, "u-snap", at=written_at)
    _run_until_done(scene.ch, scene.conn, [request_id], SETTLED_AT)

    assert _request_row(scene.conn, request_id)["trace_ids"] == [inside]
    left = {
        (trace, table): _rows_left(scene.admin, p, table, [trace])
        for trace in (inside, outside)
        for table in ("traces", "spans")
    }
    assert left == {
        (inside, "traces"): 0,
        (inside, "spans"): 0,
        (outside, "traces"): 1,
        (outside, "spans"): 1,
    }
    recorded: dict[str, int] = defaultdict(int)
    for (meter, _source, _hour), (quantity, _state) in _records(scene.conn, request_id).items():
        recorded[meter] += quantity
    assert dict(recorded) == {"traces": 1, "spans": 1}


# ---------------------------------------------------------------------------
# Agent traces first stored after the count
# ---------------------------------------------------------------------------


def _attempt_trace(finding: str, attempt: int) -> str:
    """An RCA attempt's trace id (executionTraceId in frontend/packages/core/src/rca-executions.ts)."""
    if attempt == 1:
        return finding.replace("-", "")
    return hashlib.sha256(f"{finding}:{attempt}".encode()).hexdigest()[:32]


def _store_agent_trace(scene: Scene, trace_id: str, at: datetime | None = None) -> None:
    """An agent trace with one span, exported to the project at ``at`` (default: now)."""
    at = at or datetime.now(UTC)
    _insert(scene.admin, "traces", [_trace_row(scene.project, trace_id, at, source="agent")])
    _insert(
        scene.admin,
        "spans",
        [_span_row(scene.project, f"{trace_id}-s0", trace_id, at, source="agent")],
    )


def _seed_rca_run_once(scene: Scene, trace: str, finding: str, status: str) -> str:
    """The user's trace, a finding on it, and the finding's RCA, run once long ago with its
    agent trace and its session. Returns the session id."""
    p, first, session = scene.project, _attempt_trace(finding, 1), f"s1-{finding}"
    _seed_user_trace(scene.admin, p, trace, "u-agent")
    _insert(
        scene.admin,
        "detector_runs",
        [_run_row(p, str(uuid.uuid4()), trace, "det", finding=finding)],
    )
    _insert(scene.admin, "detector_findings", [_finding_row(p, finding, trace)])
    _store_agent_trace(scene, first, T0)
    with scene.conn.cursor() as cur:
        _pg_insert(
            cur,
            "detector_rcas",
            id=f"rca-{finding}",
            finding_id=finding,
            project_id=p,
            status=status,
            create_time=to_utc_naive(T0),
        )
        _pg_insert(
            cur,
            "detector_rca_executions",
            id=f"exec1-{finding}",
            finding_id=finding,
            project_id=p,
            attempt=1,
            trace_id=first,
            trace_status="available",
            started_at=to_utc_naive(T0),
        )
        _pg_insert(
            cur,
            "ai_sessions",
            id=session,
            project_id=p,
            workspace_id=scene.workspace,
            execution_id=f"exec1-{finding}",
        )
    return session


def _assert_records_hold_only_the_count(conn, request_id: str, counted: dict) -> None:
    """The traces added after the count were never recorded: the records are what the count
    saw, plus the RCA runs the Postgres step records, and every one is applied."""
    records = _records(conn, request_id)
    assert {k: q for k, (q, _s) in records.items() if k[0] != "rca_runs"} == {
        k: q for k, (q, _s) in counted.items()
    }
    assert {s for _q, s in records.values()} == {"applied"}


def test_an_rca_attempt_started_during_the_count_goes_with_its_agent_trace(scene, monkeypatch):
    """The RCA worker checks for a deletion request holding the finding, then allocates an
    attempt. A job whose check runs before the count commits, and whose attempt is allocated
    after the count read the attempts, is neither skipped nor in the counted set."""
    p, trace, finding = scene.project, f"{scene.project}-t", str(uuid.uuid4())
    first, second = _attempt_trace(finding, 1), _attempt_trace(finding, 2)
    _seed_rca_run_once(scene, trace, finding, status="failed")
    request_id = _request(scene.conn, scene.workspace, p, "u-agent")
    assert _step(tick(scene.ch, now=SETTLED_AT), request_id) == "fixed"

    # The worker, on its own connection, between the count's read of the attempts and its
    # commit (the count runs _event_records in between): isFindingDeleted, then
    # allocateExecution and markFindingRunningIfLatest.
    job = psycopg2.connect(DATABASE_URL)
    held: list = []
    count_records = trace_deletion._event_records

    def rca_job_starts(ch, project_id, ids):
        with job, job.cursor() as cur:
            cur.execute(
                "SELECT id FROM trace_deletions WHERE project_id = %s AND %s = ANY(finding_ids)",
                (p, finding),
            )
            held.extend(cur.fetchall())
            cur.execute("SELECT id FROM detector_rcas WHERE finding_id = %s FOR UPDATE", (finding,))
            _pg_insert(
                cur,
                "detector_rca_executions",
                id=f"exec2-{finding}",
                finding_id=finding,
                project_id=p,
                attempt=2,
                trace_id=second,
                trace_status="pending",
            )
            cur.execute(
                "UPDATE detector_rcas SET status = 'running' WHERE finding_id = %s", (finding,)
            )
        return count_records(ch, project_id, ids)

    try:
        monkeypatch.setattr(trace_deletion, "_event_records", rca_job_starts)
        assert _step(tick(scene.ch, now=SETTLED_AT), request_id) == "counted"
        monkeypatch.setattr(trace_deletion, "_event_records", count_records)
        assert held == []
        assert second not in _request_row(scene.conn, request_id)["trace_ids"]
        counted = _records(scene.conn, request_id)

        # Attempt 2 runs and exports its agent trace; the Postgres step waits for it.
        _store_agent_trace(scene, second)
        steps = []
        for _ in range(MAX_TICKS):
            steps.append(_step(tick(scene.ch, now=SETTLED_AT), request_id))
            if steps[-1] == "deferred":
                break
            time.sleep(TICK_PAUSE_S)
        assert steps[-1] == "deferred", steps
        with job, job.cursor() as cur:
            cur.execute(
                "UPDATE detector_rca_executions SET trace_status = 'available', "
                "finished_at = now() WHERE id = %s",
                (f"exec2-{finding}",),
            )
            cur.execute(
                "UPDATE detector_rcas SET status = 'done', completed_at = now() "
                "WHERE finding_id = %s",
                (finding,),
            )
    finally:
        job.close()
    _run_until_done(scene.ch, scene.conn, [request_id], SETTLED_AT)

    assert second in _request_row(scene.conn, request_id)["trace_ids"]
    assert _rca_count(scene.conn, finding) == 0
    _assert_records_hold_only_the_count(scene.conn, request_id, counted)
    left = {
        (t, table): _rows_left(scene.admin, p, table, [t])
        for t in (trace, first, second)
        for table in ("traces", "spans")
    }
    assert left == dict.fromkeys(left, 0)


def test_a_follow_up_turn_written_after_the_count_goes_with_its_agent_trace(scene):
    """The Postgres step reads the turn's trace id before it blanks the session's messages."""
    p, trace, finding = scene.project, f"{scene.project}-t", str(uuid.uuid4())
    first, follow_up = _attempt_trace(finding, 1), uuid.uuid4().hex
    session = _seed_rca_run_once(scene, trace, finding, status="done")
    request_id = _request(scene.conn, scene.workspace, p, "u-agent")
    steps = [_step(tick(scene.ch, now=SETTLED_AT), request_id) for _ in range(2)]
    assert steps == ["fixed", "counted"]
    counted = _records(scene.conn, request_id)

    # A follow-up turn in the RCA's session: its answer, then its agent trace.
    with scene.conn.cursor() as cur:
        _pg_insert(
            cur,
            "ai_messages",
            id=f"m-{follow_up}",
            workspace_id=scene.workspace,
            session_id=session,
            kind="rca",
            turn_kind="rca_followup",
            role="assistant",
            content="The upstream service was slow.",
            metadata=Json({"traceId": follow_up}),
            model="test-model",
            provider="test-provider",
            is_byok=False,
        )
    _store_agent_trace(scene, follow_up)
    _run_until_done(scene.ch, scene.conn, [request_id], SETTLED_AT)

    assert follow_up in _request_row(scene.conn, request_id)["trace_ids"]
    _assert_records_hold_only_the_count(scene.conn, request_id, counted)
    with scene.conn.cursor() as cur:
        cur.execute("SELECT content, metadata FROM ai_messages WHERE session_id = %s", (session,))
        assert cur.fetchall() == [("", None)]
    left = {
        (t, table): _rows_left(scene.admin, p, table, [t])
        for t in (trace, first, follow_up)
        for table in ("traces", "spans")
    }
    assert left == dict.fromkeys(left, 0)


def test_deleting_a_trace_revokes_only_its_snapshots(scene):
    trace_id = f"{scene.project}-shared"
    other_trace = f"{scene.project}-other"
    _seed_user_trace(scene.admin, scene.project, trace_id, "u-share")
    _seed_user_trace(scene.admin, scene.project, other_trace, "u-other")
    with scene.conn.cursor() as cur:
        for token, trace in [
            (f"{scene.project}-deleted", trace_id),
            (f"{scene.project}-other", other_trace),
        ]:
            cur.execute(
                "INSERT INTO trace_snapshots "
                "(token_hash, project_id, trace_id, snapshot, created_by, expires_at) "
                "VALUES (%s, %s, %s, %s, %s, now() + interval '1 day')",
                (token, scene.project, trace, Json({"spans": []}), "member"),
            )
    request_id = _request(scene.conn, scene.workspace, scene.project, "u-share")
    _run_until_done(scene.ch, scene.conn, [request_id], RUN_AT)
    with scene.conn.cursor() as cur:
        cur.execute(
            "SELECT token_hash FROM trace_snapshots WHERE project_id = %s ORDER BY token_hash",
            (scene.project,),
        )
        assert cur.fetchall() == [(f"{scene.project}-other",)]
