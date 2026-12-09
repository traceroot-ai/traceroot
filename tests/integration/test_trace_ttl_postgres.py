"""Live check of the trace TTL sweep's Postgres deletes against the migrated schema.

Runs only when ``TRACE_TTL_TEST_DATABASE_URL`` points at a disposable database that
``prisma migrate deploy`` has set up; CI does that in the agent trace contract job.
Every row it writes belongs to one workspace created here and deleted afterwards.
"""

from __future__ import annotations

import os
import uuid
from datetime import UTC, datetime, timedelta

import psycopg2
import pytest
from psycopg2 import sql

from rest.services import trace_ttl
from rest.services.trace_ttl import PG_TTL_TABLES, sweep_postgres
from shared.config import settings

DATABASE = os.environ.get("TRACE_TTL_TEST_DATABASE_URL")
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not DATABASE, reason="requires a disposable, migrated Postgres database"),
]
AGES = (10, 45, 120)


def _seed(cur, workspace: str, project: str, now: datetime) -> None:
    cur.execute(
        "INSERT INTO projects (id, workspace_id, name) VALUES (%s, %s, %s)",
        (project, workspace, project),
    )
    cur.execute(
        "INSERT INTO project_labels (id, project_id, name, created_by) VALUES (%s, %s, 'bad', 'u')",
        (f"{project}-pl", project),
    )
    cur.execute(
        "INSERT INTO signals (id, project_id, detector_id, title, criteria_covers, "
        "criteria_excludes, anchor_text, first_seen_at, last_seen_at, update_time) "
        "VALUES (%s, %s, 'det', 't', 'c', 'e', 'a', %s, %s, %s)",
        (f"{project}-sig", project, now, now, now),
    )
    for age in AGES:
        at = now - timedelta(days=age)
        trace = f"{project}-{age}d"
        finding = f"{trace}-f"
        cur.execute(
            "INSERT INTO labels (id, project_id, trace_id, value, source, create_time) "
            "VALUES (%s, %s, %s, 'bad', 'SDK', %s)",
            (f"{trace}-l", project, trace, at),
        )
        cur.execute(
            "INSERT INTO signal_hits (run_id, signal_id, project_id, detector_id, trace_id, "
            "finding_id, seen_at) VALUES (%s, %s, %s, 'det', %s, %s, %s)",
            (f"{trace}-run", f"{project}-sig", project, trace, finding, at),
        )
        cur.execute(
            "INSERT INTO detector_rcas (id, finding_id, project_id, status, result, create_time) "
            "VALUES (%s, %s, %s, 'done', 'root cause', %s)",
            (f"{trace}-rca", finding, project, at),
        )
        cur.execute(
            "INSERT INTO detector_rca_executions (id, finding_id, project_id, trace_id, attempt) "
            "VALUES (%s, %s, %s, %s, 1)",
            (f"{trace}-exec", finding, project, trace),
        )
        cur.execute(
            "INSERT INTO signal_rcas (signal_id, reopen_seq, finding_id) VALUES (%s, %s, %s)",
            (f"{project}-sig", age, finding),
        )
        # Kept on purpose: the conversation an RCA opened, and the SDK's label receipt.
        cur.execute(
            "INSERT INTO ai_sessions (id, project_id, workspace_id, execution_id) "
            "VALUES (%s, %s, %s, %s)",
            (f"{trace}-session", project, workspace, f"{trace}-exec"),
        )
        cur.execute(
            "INSERT INTO sdk_label_receipts (project_id, idempotency_key, label_id, trace_id, "
            "span_id, value) VALUES (%s, %s, %s, %s, '', 'bad')",
            (project, f"{trace}-key", f"{trace}-l", trace),
        )


@pytest.fixture()
def db(monkeypatch):
    monkeypatch.setattr(settings, "database_url", DATABASE)
    tag = uuid.uuid4().hex[:8]
    workspace = f"ws-ttl-{tag}"
    projects = {"ttl30": f"p30-{tag}", "ttl90": f"p90-{tag}", "none": f"pnone-{tag}"}
    now = datetime.now(UTC).replace(tzinfo=None)
    conn = psycopg2.connect(DATABASE)
    with conn.cursor() as cur:
        cur.execute("INSERT INTO workspaces (id, name) VALUES (%s, %s)", (workspace, workspace))
        for project in projects.values():
            _seed(cur, workspace, project, now)
    conn.commit()
    try:
        yield conn, projects, now
    finally:
        conn.rollback()
        with conn.cursor() as cur:
            # Projects, and every row above through them, go with the workspace.
            cur.execute("DELETE FROM workspaces WHERE id = %s", (workspace,))
        conn.commit()
        conn.close()


def _ages(conn, table: str, column: str, project: str, now: datetime) -> list[int]:
    with conn.cursor() as cur:
        cur.execute(
            sql.SQL("SELECT {col} FROM {table} WHERE project_id = %s ORDER BY {col} DESC").format(
                col=sql.Identifier(column), table=sql.Identifier(table)
            ),
            (project,),
        )
        return [round((now - row[0]).total_seconds() / 86400) for row in cur.fetchall()]


def test_each_project_keeps_only_the_rows_inside_its_ttl(db):
    conn, projects, now = db
    ttls = [(projects["ttl30"], 30), (projects["ttl90"], 90)]

    counted = sweep_postgres(ttls, now, dry_run=True)
    deleted = sweep_postgres(ttls, now)

    expected = {projects["ttl30"]: 2, projects["ttl90"]: 1}
    assert [(t.table, t.status, t.rows) for t in counted] == [
        (table, "counted", expected) for table in PG_TTL_TABLES
    ]
    assert [(t.table, t.status, t.rows) for t in deleted] == [
        (table, "deleted", expected) for table in PG_TTL_TABLES
    ]
    for table, column in PG_TTL_TABLES.items():
        assert _ages(conn, table, column, projects["ttl30"], now) == [10], table
        assert _ages(conn, table, column, projects["ttl90"], now) == [10, 45], table
        assert _ages(conn, table, column, projects["none"], now) == [10, 45, 120], table


def test_an_rca_takes_its_executions_and_signal_links_with_it(db):
    conn, projects, now = db

    sweep_postgres([(projects["ttl30"], 30)], now)

    with conn.cursor() as cur:
        cur.execute(
            "SELECT trace_id FROM detector_rca_executions WHERE project_id = %s",
            (projects["ttl30"],),
        )
        assert [row[0] for row in cur.fetchall()] == [f"{projects['ttl30']}-10d"]
        cur.execute(
            "SELECT reopen_seq FROM signal_rcas WHERE signal_id = %s",
            (f"{projects['ttl30']}-sig",),
        )
        assert [row[0] for row in cur.fetchall()] == [10]
        # The signal itself stays.
        cur.execute("SELECT count(*) FROM signals WHERE project_id = %s", (projects["ttl30"],))
        assert cur.fetchone()[0] == 1
        # So does every RCA's conversation, unlinked from the deleted execution, and every
        # SDK label receipt.
        cur.execute(
            "SELECT id, execution_id FROM ai_sessions WHERE project_id = %s ORDER BY id",
            (projects["ttl30"],),
        )
        assert cur.fetchall() == [
            (f"{projects['ttl30']}-10d-session", f"{projects['ttl30']}-10d-exec"),
            (f"{projects['ttl30']}-120d-session", None),
            (f"{projects['ttl30']}-45d-session", None),
        ]
        cur.execute(
            "SELECT count(*) FROM sdk_label_receipts WHERE project_id = %s", (projects["ttl30"],)
        )
        assert cur.fetchone()[0] == len(AGES)


def test_a_backlog_is_worked_off_in_bounded_batches(db, monkeypatch):
    conn, projects, now = db
    monkeypatch.setattr(trace_ttl, "PG_DELETE_BATCH", 1)
    monkeypatch.setattr(trace_ttl, "PG_MAX_BATCHES", 1)

    first = sweep_postgres([(projects["ttl30"], 30)], now)
    second = sweep_postgres([(projects["ttl30"], 30)], now)

    assert [t.rows for t in first] == [{projects["ttl30"]: 1}] * len(PG_TTL_TABLES)
    assert [t.rows for t in second] == [{projects["ttl30"]: 1}] * len(PG_TTL_TABLES)
    for table, column in PG_TTL_TABLES.items():
        assert _ages(conn, table, column, projects["ttl30"], now) == [10], table


def test_a_row_another_transaction_holds_is_left_for_the_next_sweep(db):
    conn, projects, now = db
    project = projects["ttl30"]
    holder = psycopg2.connect(DATABASE)
    try:
        with holder.cursor() as cur:
            cur.execute(
                "SELECT 1 FROM labels WHERE project_id = %s AND create_time < %s FOR UPDATE",
                (project, now - timedelta(days=100)),
            )
        swept = {t.table: t.rows for t in sweep_postgres([(project, 30)], now)}
    finally:
        holder.rollback()
        holder.close()

    assert swept["labels"] == {project: 1}
    assert _ages(conn, "labels", "create_time", project, now) == [10, 120]
    swept = {t.table: t.rows for t in sweep_postgres([(project, 30)], now)}
    assert swept["labels"] == {project: 1}
    assert _ages(conn, "labels", "create_time", project, now) == [10]


def test_the_sweeps_connections_time_out_well_inside_the_workers_request(monkeypatch):
    monkeypatch.setattr(settings, "database_url", DATABASE)
    real_connect = psycopg2.connect
    timeouts = []

    def connect(*args, **kwargs):
        conn = real_connect(*args, **kwargs)
        with conn.cursor() as cur:
            cur.execute(
                "SELECT name, setting::int FROM pg_settings "
                "WHERE name IN ('statement_timeout', 'lock_timeout')"
            )
            timeouts.append(dict(cur.fetchall()))
        conn.rollback()
        return conn

    monkeypatch.setattr(trace_ttl.psycopg2, "connect", connect)

    trace_ttl.load_project_ttls()
    sweep_postgres([(f"pnone-{uuid.uuid4().hex[:8]}", 30)], datetime.now(UTC))

    assert len(timeouts) == 2
    for ms in timeouts:
        # The detector worker gives up on the sweep's request after 5 minutes.
        assert 0 < ms["statement_timeout"] < 5 * 60_000
        assert 0 < ms["lock_timeout"] < ms["statement_timeout"]


@pytest.fixture()
def plans(monkeypatch):
    """One project with a TTL in a Free workspace and one in a Pro workspace."""
    monkeypatch.setattr(settings, "database_url", DATABASE)
    tag = uuid.uuid4().hex[:8]
    projects = {"free": f"pfree-{tag}", "pro": f"ppro-{tag}"}
    conn = psycopg2.connect(DATABASE)
    with conn.cursor() as cur:
        for plan, project in projects.items():
            cur.execute(
                "INSERT INTO workspaces (id, name, billing_plan) VALUES (%s, %s, %s)",
                (f"ws-{project}", project, plan),
            )
            cur.execute(
                "INSERT INTO projects (id, workspace_id, name, trace_ttl_days) "
                "VALUES (%s, %s, %s, 30)",
                (project, f"ws-{project}", project),
            )
    conn.commit()
    try:
        yield projects
    finally:
        with conn.cursor() as cur:
            cur.execute(
                "DELETE FROM workspaces WHERE id = ANY(%s)",
                ([f"ws-{p}" for p in projects.values()],),
            )
        conn.commit()
        conn.close()


@pytest.mark.parametrize(
    ("enable_billing", "swept"), [("true", {"pro"}), ("false", {"free", "pro"})]
)
def test_free_plan_projects_are_swept_only_while_billing_is_off(
    plans, monkeypatch, enable_billing, swept
):
    monkeypatch.setenv("ENABLE_BILLING", enable_billing)

    loaded = {project for project, _ttl in trace_ttl.load_project_ttls()}

    assert {plan for plan, project in plans.items() if project in loaded} == swept
