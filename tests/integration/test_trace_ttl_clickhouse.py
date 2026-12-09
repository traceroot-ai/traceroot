"""Live check of the trace TTL sweep against the migrated schema.

Three projects get rows aged 10, 45 and 120 days in every table the sweep covers: one
with a 30-day TTL, one with 90 days, and one with no TTL. After a dry run and a real
sweep, each project keeps exactly the rows inside its TTL, and the spans projection,
which is rebuilt for the rewritten parts, still answers time-window reads correctly.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.services.trace_ttl import TTL_TABLES, UNSWEPT_TABLES, SweepReport, sweep

from .conftest import DATABASE, _insert, _span, _trace

pytestmark = pytest.mark.integration

PROJECT_30 = "proj_ttl_30"
PROJECT_90 = "proj_ttl_90"
PROJECT_NONE = "proj_ttl_none"
PROJECT_EDGE = "proj_ttl_edge"
PROJECT_FUTURE = "proj_ttl_future"
AGES = (10, 45, 120)
PROJECTION = "spans_no_io_by_start_time"


def _rows_for(project: str, age: int, at: datetime) -> dict[str, list[dict]]:
    trace_id = f"{project}-{age}d"
    run_id = f"{trace_id}-run"
    return {
        "traces": [_trace(project, trace_id, at)],
        "spans": [_span(project, f"{trace_id}-s{j}", trace_id, at) for j in range(2)],
        "detector_runs": [
            {
                "run_id": run_id,
                "detector_id": "det-1",
                "project_id": project,
                "trace_id": trace_id,
                "finding_id": f"{trace_id}-f",
                "status": "completed",
                "timestamp": at,
            }
        ],
        "detector_findings": [
            {
                "finding_id": f"{trace_id}-f",
                "project_id": project,
                "trace_id": trace_id,
                "summary": "s",
                "payload": "{}",
                "timestamp": at,
            }
        ],
        "signal_assignments": [
            {
                "project_id": project,
                "detector_id": "det-1",
                "run_id": run_id,
                "trace_id": trace_id,
                "signal_id": "sig-1",
                "embedding": [0.1, 0.2],
                "score": 0.9,
                "criteria_version": 1,
                "assigned_at": at,
            }
        ],
    }


def _ages_left(admin, table: str, column: str, project: str, now: datetime) -> list[int]:
    result = admin.query(
        f"SELECT dateDiff('day', {column}, {{now:DateTime64(3)}}) AS age FROM {table} "
        "WHERE project_id = {project:String} GROUP BY age ORDER BY age",
        parameters={"project": project, "now": now},
    )
    return [int(row[0]) for row in result.result_rows]


def _wait_for_mutations(admin, timeout_s: float = 60.0) -> None:
    deadline = time.monotonic() + timeout_s
    while True:
        pending = admin.query(
            "SELECT table, latest_fail_reason FROM system.mutations "
            "WHERE database = {db:String} AND NOT is_done",
            parameters={"db": DATABASE},
        ).result_rows
        failed = [row for row in pending if row[1]]
        assert not failed, f"mutation failed: {failed}"
        if not pending:
            return
        assert time.monotonic() < deadline, f"mutations still running: {pending}"
        time.sleep(0.2)


@dataclass
class Swept:
    now: datetime
    dry_run: SweepReport
    report: SweepReport


@pytest.fixture(scope="module")
def swept(gateway) -> Swept:
    admin = gateway.admin
    now = datetime.now(UTC).replace(microsecond=0)
    for project in (PROJECT_30, PROJECT_90, PROJECT_NONE):
        for age in AGES:
            for table, rows in _rows_for(project, age, now - timedelta(days=age)).items():
                _insert(admin, table, rows)

    ch = ClickHouseClient(admin)
    project_ttls = [(PROJECT_30, 30), (PROJECT_90, 90)]
    dry_run = sweep(ch, project_ttls, now, dry_run=True)
    report = sweep(ch, project_ttls, now)
    _wait_for_mutations(admin)
    return Swept(now=now, dry_run=dry_run, report=report)


def test_a_dry_run_counts_the_expired_rows_per_project(swept):
    counted = {t.table: t.rows for t in swept.dry_run.tables}

    assert set(counted) == set(TTL_TABLES)
    assert counted["traces"] == {PROJECT_30: 2, PROJECT_90: 1}
    assert counted["spans"] == {PROJECT_30: 4, PROJECT_90: 2}
    for table in ("detector_runs", "detector_findings", "signal_assignments"):
        assert counted[table] == {PROJECT_30: 2, PROJECT_90: 1}


@pytest.mark.parametrize(("table", "column"), list(TTL_TABLES.items()))
def test_each_project_keeps_only_the_rows_inside_its_ttl(gateway, swept, table, column):
    def left(project):
        return _ages_left(gateway.admin, table, column, project, swept.now)

    assert left(PROJECT_30) == [10]
    assert left(PROJECT_90) == [10, 45]
    assert left(PROJECT_NONE) == [10, 45, 120]


def test_every_table_was_submitted(swept):
    assert [(t.table, t.status) for t in swept.report.tables] == [
        (table, "deleting") for table in TTL_TABLES
    ]


def test_the_spans_projection_answers_with_the_rows_that_are_left(gateway, swept):
    # Forced onto the projection: a part whose projection was not rebuilt by the delete
    # would still count the removed spans here.
    result = gateway.admin.query(
        "SELECT project_id, count() FROM spans "
        "WHERE project_id IN {projects:Array(String)} AND span_start_time >= {start:DateTime64(3)} "
        "GROUP BY project_id ORDER BY project_id",
        parameters={
            "projects": [PROJECT_30, PROJECT_90, PROJECT_NONE],
            "start": swept.now - timedelta(days=365),
        },
        settings={
            "preferred_optimize_projection_name": PROJECTION,
            "force_optimize_projection": 1,
        },
    )

    assert dict(result.result_rows) == {PROJECT_30: 2, PROJECT_90: 4, PROJECT_NONE: 6}


def test_the_cutoff_holds_to_the_hour_on_a_host_that_is_not_on_utc(gateway, monkeypatch):
    """A cutoff bound as local time would, west of UTC, delete rows hours early."""
    admin = gateway.admin
    now = datetime.now(UTC).replace(microsecond=0)
    cutoff = now - timedelta(days=30)
    for label, at in (
        ("older", cutoff - timedelta(hours=1)),
        ("newer", cutoff + timedelta(hours=1)),
    ):
        _insert(admin, "traces", [_trace(PROJECT_EDGE, f"{PROJECT_EDGE}-{label}", at)])
    _wait_for_mutations(admin)

    monkeypatch.setenv("TZ", "America/Toronto")
    time.tzset()
    try:
        report = sweep(ClickHouseClient(admin), [(PROJECT_EDGE, 30)], now)
    finally:
        monkeypatch.undo()
        time.tzset()
    _wait_for_mutations(admin)

    assert {t.table: t.status for t in report.tables}["traces"] == "deleting"
    left = admin.query(
        "SELECT trace_id FROM traces WHERE project_id = {project:String}",
        parameters={"project": PROJECT_EDGE},
    ).result_rows
    assert [row[0] for row in left] == [f"{PROJECT_EDGE}-newer"]


def test_a_future_dated_row_still_expires_on_its_ingest_time(gateway):
    """A client with a wrong clock can date a span in the future. Its start is never
    before the cutoff, so without the ingest-time fallback the sweep would keep it
    forever. It should go once it has been stored longer than the TTL, but not before."""
    admin = gateway.admin
    now = datetime.now(UTC).replace(microsecond=0)
    far_future = now + timedelta(days=400)
    for label, created in (
        ("stored_31d", now - timedelta(days=31)),
        ("stored_1d", now - timedelta(days=1)),
    ):
        trace_id = f"{PROJECT_FUTURE}-{label}"
        _insert(
            admin,
            "traces",
            [{**_trace(PROJECT_FUTURE, trace_id, far_future), "ch_create_time": created}],
        )
        _insert(
            admin,
            "spans",
            [
                {
                    **_span(PROJECT_FUTURE, f"{trace_id}-s", trace_id, far_future),
                    "ch_create_time": created,
                }
            ],
        )

    report = sweep(ClickHouseClient(admin), [(PROJECT_FUTURE, 30)], now)
    _wait_for_mutations(admin)

    assert {t.table: t.status for t in report.tables}["traces"] == "deleting"
    for table in ("traces", "spans"):
        left = admin.query(
            f"SELECT DISTINCT trace_id FROM {table} WHERE project_id = {{p:String}} ORDER BY trace_id",
            parameters={"p": PROJECT_FUTURE},
        ).result_rows
        # The row stored 31 days ago is gone; the one stored yesterday stays.
        assert [row[0] for row in left] == [f"{PROJECT_FUTURE}-stored_1d"]


def test_every_project_keyed_table_is_swept_or_listed_as_unswept(gateway):
    tables = {
        row[0]
        for row in gateway.admin.query(
            "SELECT c.table FROM system.columns AS c "
            "INNER JOIN system.tables AS t ON t.database = c.database AND t.name = c.table "
            "WHERE c.database = {db:String} AND c.name = 'project_id' "
            "AND t.engine LIKE '%MergeTree'",
            parameters={"db": DATABASE},
        ).result_rows
    }

    unlisted = tables - set(TTL_TABLES) - set(UNSWEPT_TABLES)
    assert not unlisted, (
        f"{sorted(unlisted)} store project data but the trace TTL sweep does not cover them; "
        "add each to TTL_TABLES with its time column, or to UNSWEPT_TABLES with the reason"
    )
