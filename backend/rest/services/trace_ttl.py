"""Delete a project's trace data once it is older than the project's ``trace_ttl_days``.

A project with ``trace_ttl_days`` set keeps its traces for that many days; after that
they are deleted from every ClickHouse table that stores them. Projects without the
setting are never touched here: their plan only limits how far back reads can go
(``rest.retention``).

One sweep submits at most one ``ALTER TABLE ... DELETE`` per table, covering every
project at once, so the number of mutations stays flat however many projects have
the setting. A mutation rewrites the parts that hold matching rows, so the data is
physically gone once it finishes, rather than hidden until a later merge. The sweep
does not wait for that: ClickHouse runs the mutation in the background, and a table
whose earlier mutation is still running is skipped until the next sweep. A retry that
overlaps a slow sweep can still submit a second mutation, which deletes only the rows
between the two cutoffs. A table whose mutation keeps failing is
reported as ``failing``, with ClickHouse's reason in the log, rather than waited on in
silence.

Postgres rows derived from one trace (its RCA, its signal hits, its labels) are
deleted against the same cutoffs, in bounded batches; what a sweep leaves, the next
one takes. Each row goes by its own time (when the RCA or label was made, when the
hit was seen), so a label added to an old trace stays until it is that old too.

Billing counts usage from these rows, so while billing is on, projects in Free-plan
workspaces are not swept: Free usage is counted over every row ever stored, and
deleting rows would hand back usage the workspace has already used. For every other
project, deletion never starts before ``MIN_TTL_DAYS``, which keeps it out of a paid
billing period of up to 30 days; signal assignment also treats a recent detector run
with no assignment row as still waiting. A setting below the floor deletes at the
floor. Until usage is counted apart from these rows, a 31-day period can lose its
first day, and a row written more than 30 days after it started can be counted and
then deleted.
"""

from __future__ import annotations

import logging
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Literal

import psycopg2
from psycopg2 import sql

from db.clickhouse.client import ClickHouseClient
from ee.license import is_billing_enabled
from rest.services.date_presets import as_utc
from rest.sql_utils import to_utc_naive
from shared.config import settings

logger = logging.getLogger(__name__)

MIN_TTL_DAYS = 30

# The plan whose usage billing counts over all time (usageMetering.ts).
FREE_PLAN = "free"

# Each table that stores a project's trace data, and the column its age is read from.
TTL_TABLES: dict[str, str] = {
    "traces": "trace_start_time",
    "spans": "span_start_time",
    "detector_runs": "timestamp",
    "detector_findings": "timestamp",
    "signal_assignments": "assigned_at",
}

# Tables whose age column is a timestamp the SDK sends, so a client with a wrong clock
# can date a row in the future. A future start is never before the cutoff, so the sweep
# would keep the row forever and the project would hold it past its retention. These
# tables also carry the ingest time, so the sweep falls back to it: a row is expired
# once it has been stored longer than the TTL, whatever its start says. The server-set
# columns of the other tables cannot be future-dated, so they need no fallback.
INGEST_TIME_COLUMN: dict[str, str] = {
    "traces": "ch_create_time",
    "spans": "ch_create_time",
}

# Tables keyed by project_id that the sweep leaves alone on purpose, with the reason.
# A test fails when a new project-keyed table is in neither list.
UNSWEPT_TABLES: dict[str, str] = {
    "spans_old": "the copy of spans that 005 set aside before rebuilding it; nothing reads or writes it",
    "usage_log": (
        "the append-only record of ingested trace and span ids, kept so that deleting trace data "
        "doesn't change billed usage; its own TTL expires its rows"
    ),
}

# Postgres tables whose rows each belong to one trace, and the column their age is
# read from. Deleting an RCA also deletes its executions and the signal links to it
# (ON DELETE CASCADE); a chat session it opened stays, unlinked. Signals keep their
# hit count and first/last seen times, which still include deleted hits until a merge
# or a moved hit recounts them from the hits that are left.
PG_TTL_TABLES: dict[str, str] = {
    "detector_rcas": "create_time",
    "signal_hits": "seen_at",
    "labels": "create_time",
}
PG_DELETE_BATCH = 5_000
# At most this many batches per table and expiry group in one sweep, so a large backlog
# is worked off over several days instead of in one long request.
PG_MAX_BATCHES = 20
# Each statement gives up after 60 seconds, well inside the detector worker's 5-minute
# request timeout. A sweep that outlasts the request keeps going while the worker
# retries; SKIP LOCKED keeps the two on different rows.
PG_CONNECT_OPTIONS: dict[str, Any] = {
    "connect_timeout": 5,
    "options": "-c statement_timeout=60s -c lock_timeout=5s",
}

TableStatus = Literal["deleting", "busy", "failing", "counted", "deleted"]


@dataclass(frozen=True)
class ExpiryGroup:
    """Projects that share a TTL, and the time before which their rows are deleted."""

    days: int
    # Timezone-aware UTC on purpose: clickhouse-connect binds a naive datetime as the
    # host's local time, which would move the cutoff by the host's UTC offset.
    cutoff: datetime
    project_ids: tuple[str, ...]


@dataclass
class TableSweep:
    table: str
    status: TableStatus
    # Rows that would be deleted per project in a dry run, or that were deleted from a
    # Postgres table. ClickHouse deletes run in the background, so they report none.
    rows: dict[str, int] = field(default_factory=dict)


@dataclass
class SweepReport:
    projects: int
    dry_run: bool
    tables: list[TableSweep] = field(default_factory=list)


def expiry_groups(project_ttls: Iterable[tuple[str, int]], now: datetime) -> list[ExpiryGroup]:
    """Group projects by the number of days their rows are kept.

    Args:
        project_ttls: ``(project_id, trace_ttl_days)`` pairs.
        now: The time the cutoffs are measured from.

    Returns:
        list[ExpiryGroup]: One group per distinct effective TTL, shortest first, with
        UTC-aware cutoffs; a naive ``now`` is taken to be UTC. A TTL below
        ``MIN_TTL_DAYS`` counts as ``MIN_TTL_DAYS``.
    """
    by_days: dict[int, list[str]] = defaultdict(list)
    for project_id, ttl_days in project_ttls:
        by_days[max(ttl_days, MIN_TTL_DAYS)].append(project_id)
    now = as_utc(now)
    return [
        ExpiryGroup(days=days, cutoff=now - timedelta(days=days), project_ids=tuple(ids))
        for days, ids in sorted(by_days.items())
    ]


def expired_rows_filter(
    column: str, groups: list[ExpiryGroup], backstop_column: str | None = None
) -> tuple[str, dict[str, Any]]:
    """Build the ``WHERE`` condition matching every group's expired rows in one table.

    Args:
        column: The table's time column.
        groups: The expiry groups; must not be empty.
        backstop_column: An ingest-time column, for a table whose ``column`` the SDK
            sends. A row is expired when either column is before the cutoff, so a
            future-dated row still expires on its ingest time.

    Returns:
        tuple[str, dict[str, Any]]: The condition, with server-side parameter bindings,
        and the values to bind.
    """
    clauses: list[str] = []
    parameters: dict[str, Any] = {}
    for i, group in enumerate(groups):
        if backstop_column:
            age = f"({column} < {{cutoff_{i}:DateTime64(3)}} OR {backstop_column} < {{cutoff_{i}:DateTime64(3)}})"
        else:
            age = f"{column} < {{cutoff_{i}:DateTime64(3)}}"
        clauses.append(f"(project_id IN {{projects_{i}:Array(String)}} AND {age})")
        parameters[f"projects_{i}"] = list(group.project_ids)
        parameters[f"cutoff_{i}"] = group.cutoff
    return " OR ".join(clauses), parameters


def load_project_ttls() -> list[tuple[str, int]]:
    """Read every project to sweep: those with ``trace_ttl_days`` set, deleted ones included.

    A deleted project's rows stay, so they expire like any other. While
    billing is on, projects in Free-plan workspaces are left out (see the module
    docstring).
    """
    conn = psycopg2.connect(settings.database_url, **PG_CONNECT_OPTIONS)
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT p.id, p.trace_ttl_days, w.billing_plan FROM projects p "
                "JOIN workspaces w ON w.id = p.workspace_id "
                "WHERE p.trace_ttl_days IS NOT NULL AND p.trace_ttl_days > 0"
            )
            rows = cur.fetchall()
    finally:
        conn.close()
    skip_free = is_billing_enabled()
    project_ttls = [
        (project_id, ttl_days)
        for project_id, ttl_days, plan in rows
        if not (skip_free and plan == FREE_PLAN)
    ]
    if skipped := len(rows) - len(project_ttls):
        logger.info("trace TTL: %d Free-plan projects with a TTL are not swept", skipped)
    return project_ttls


def busy_tables(ch: ClickHouseClient, tables: list[str]) -> dict[str, str]:
    """Tables that still have a mutation running, from any job.

    Returns:
        dict[str, str]: Each such table, with the reason its last attempt failed, or an
        empty string while it is only still running.
    """
    result = ch.query(
        "SELECT table, max(latest_fail_reason) FROM system.mutations "
        "WHERE database = currentDatabase() AND NOT is_done "
        "AND table IN {tables:Array(String)} GROUP BY table",
        parameters={"tables": tables},
    )
    return {row[0]: row[1] for row in result.result_rows}


def sweep(
    ch: ClickHouseClient,
    project_ttls: list[tuple[str, int]],
    now: datetime,
    dry_run: bool = False,
) -> SweepReport:
    """Delete, or with ``dry_run`` count, every ClickHouse row older than its project's TTL.

    Args:
        ch: A ClickHouse client allowed to run ``ALTER TABLE ... DELETE``.
        project_ttls: ``(project_id, trace_ttl_days)`` for every project with a TTL.
        now: The time the cutoffs are measured from.
        dry_run: Count the rows that would be deleted, per table and project, and
            delete nothing.

    Returns:
        SweepReport: What happened to each table. Empty when no project has a TTL.
    """
    report = SweepReport(projects=len(project_ttls), dry_run=dry_run)
    groups = expiry_groups(project_ttls, now)
    if not groups:
        return report

    busy = {} if dry_run else busy_tables(ch, list(TTL_TABLES))
    for table, column in TTL_TABLES.items():
        condition, parameters = expired_rows_filter(column, groups, INGEST_TIME_COLUMN.get(table))
        if dry_run:
            result = ch.query(
                f"SELECT project_id, count() FROM {table} WHERE {condition} GROUP BY project_id",
                parameters=parameters,
            )
            rows = {row[0]: int(row[1]) for row in result.result_rows}
            report.tables.append(TableSweep(table=table, status="counted", rows=rows))
            continue
        if table in busy:
            if fail_reason := busy[table]:
                logger.error(
                    "trace TTL: %s has a mutation that keeps failing, so it is not swept "
                    "until that clears: %s",
                    table,
                    fail_reason,
                )
                report.tables.append(TableSweep(table=table, status="failing"))
            else:
                logger.warning(
                    "trace TTL: %s still has a mutation running; it is swept next time", table
                )
                report.tables.append(TableSweep(table=table, status="busy"))
            continue
        ch.command(f"ALTER TABLE {table} DELETE WHERE {condition}", parameters=parameters)
        report.tables.append(TableSweep(table=table, status="deleting"))

    logger.info(
        "trace TTL sweep: %d projects, %s",
        len(project_ttls),
        ", ".join(f"{t.table}={t.status}" for t in report.tables),
    )
    return report


def _pg_table_sweep(
    cur, table: str, column: str, groups: list[ExpiryGroup], dry_run: bool
) -> TableSweep:
    where = sql.SQL("project_id = ANY(%s) AND {} < %s").format(sql.Identifier(column))
    count_by_project = sql.SQL(
        "SELECT project_id, count(*) FROM {} WHERE {} GROUP BY project_id"
    ).format(sql.Identifier(table), where)
    # A row another transaction holds (a signal write, say) is left for the next sweep
    # instead of waited on.
    delete = sql.SQL(
        "DELETE FROM {table} WHERE ctid IN "
        "(SELECT ctid FROM {table} WHERE {where} LIMIT %s FOR UPDATE SKIP LOCKED) "
        "RETURNING project_id"
    ).format(table=sql.Identifier(table), where=where)
    rows: dict[str, int] = defaultdict(int)
    for group in groups:
        # These columns are timestamps without a time zone, holding UTC.
        params = (list(group.project_ids), to_utc_naive(group.cutoff))
        if dry_run:
            cur.execute(count_by_project, params)
            for project_id, count in cur.fetchall():
                rows[project_id] += int(count)
            continue
        for _ in range(PG_MAX_BATCHES):
            cur.execute(delete, (*params, PG_DELETE_BATCH))
            deleted = cur.fetchall()
            cur.connection.commit()
            for (project_id,) in deleted:
                rows[project_id] += 1
            if len(deleted) < PG_DELETE_BATCH:
                break
    return TableSweep(table=table, status="counted" if dry_run else "deleted", rows=dict(rows))


def sweep_postgres(
    project_ttls: list[tuple[str, int]], now: datetime, dry_run: bool = False
) -> list[TableSweep]:
    """Delete, or with ``dry_run`` count, the Postgres rows of traces past their TTL.

    Args:
        project_ttls: ``(project_id, trace_ttl_days)`` for every project with a TTL.
        now: The time the cutoffs are measured from.
        dry_run: Count the rows that would be deleted and delete nothing.

    Returns:
        list[TableSweep]: One entry per table, with the rows deleted (or counted) per
        project. Empty when no project has a TTL.
    """
    groups = expiry_groups(project_ttls, now)
    if not groups:
        return []
    conn = psycopg2.connect(settings.database_url, **PG_CONNECT_OPTIONS)
    try:
        with conn.cursor() as cur:
            tables = [
                _pg_table_sweep(cur, table, column, groups, dry_run)
                for table, column in PG_TTL_TABLES.items()
            ]
    finally:
        # Closing discards whatever a failed batch left open. A rollback first would
        # raise on a broken connection, hiding the real error and skipping the close.
        conn.close()
    logger.info(
        "trace TTL Postgres sweep: %d projects, %s",
        len(project_ttls),
        ", ".join(f"{t.table}={t.status} {sum(t.rows.values())}" for t in tables),
    )
    return tables
