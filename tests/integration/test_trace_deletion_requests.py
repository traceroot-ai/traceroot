"""Live check of ``request_deletion`` and ``get_deletion`` against the migrated schema.

Runs only when ``TRACE_DELETION_TEST_DATABASE_URL`` points at a disposable database
that ``prisma migrate deploy`` has set up, and ``SQL_GATEWAY_IT_CLICKHOUSE_HOST`` at a
throwaway ClickHouse server; CI does both in the agent trace contract job. Every
Postgres row it writes belongs to a workspace created here and deleted afterwards.
"""

from __future__ import annotations

import os
import uuid
from datetime import UTC, timedelta

import psycopg2
import pytest

from db.clickhouse.client import ClickHouseClient
from rest.services.trace_deletion_requests import get_deletion, request_deletion
from shared.config import settings

from .conftest import _insert
from .test_trace_deletion import (
    T0,
    _request_row,
    _rows_left,
    _run_until_done,
    _seed_user_trace,
    _trace_row,
    clickhouse,  # noqa: F401  (a fixture)
)

DATABASE = os.environ.get("TRACE_DELETION_TEST_DATABASE_URL")
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not DATABASE, reason="requires a disposable, migrated Postgres database"),
]


@pytest.fixture()
def ch(clickhouse):  # noqa: F811
    return ClickHouseClient(clickhouse)


@pytest.fixture()
def db(monkeypatch):
    monkeypatch.setattr(settings, "database_url", DATABASE)
    tag = uuid.uuid4().hex[:8]
    workspace = f"ws-del-{tag}"
    projects = (f"p1-{tag}", f"p2-{tag}")
    conn = psycopg2.connect(DATABASE)
    with conn.cursor() as cur:
        cur.execute("INSERT INTO workspaces (id, name) VALUES (%s, %s)", (workspace, workspace))
        for project in projects:
            cur.execute(
                "INSERT INTO projects (id, workspace_id, name) VALUES (%s, %s, %s)",
                (project, workspace, project),
            )
    conn.commit()
    conn.autocommit = True
    try:
        yield conn, workspace, projects
    finally:
        conn.rollback()
        with conn.cursor() as cur:
            # Projects, and the requests through them, go with the workspace.
            cur.execute("DELETE FROM workspaces WHERE id = %s", (workspace,))
        conn.commit()
        conn.close()


def _rows(conn, project: str) -> list[tuple]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id, status, requested_at FROM trace_deletions WHERE project_id = %s", (project,)
        )
        return cur.fetchall()


def test_the_first_request_opens_one_pending_row(db, ch):
    conn, workspace, (project, _) = db
    view = request_deletion(project, workspace, "u1", ch)
    rows = _rows(conn, project)
    assert [(r[0], r[1]) for r in rows] == [(view.id, "pending")]
    assert rows[0][2] is not None
    assert view.status == "pending"
    # The set is taken when the request is made; this user has no traces.
    assert view.completed_at is None and view.traces == 0


def test_a_second_request_for_the_same_user_returns_the_open_one(db, ch):
    conn, workspace, (project, _) = db
    first = request_deletion(project, workspace, "u1", ch)
    second = request_deletion(project, workspace, "u1", ch)
    assert second.id == first.id
    assert len(_rows(conn, project)) == 1


def test_another_user_opens_a_second_row(db, ch):
    conn, workspace, (project, _) = db
    first = request_deletion(project, workspace, "u1", ch)
    other = request_deletion(project, workspace, "u2", ch)
    assert other.id != first.id
    assert len(_rows(conn, project)) == 2


def test_a_finished_request_releases_the_user(db, ch):
    conn, workspace, (project, _) = db
    first = request_deletion(project, workspace, "u1", ch)
    # Only the status changes, so the user's hash is still stored: the partial unique
    # index alone lets the same user open a new request once this one is done.
    with conn.cursor() as cur:
        cur.execute("UPDATE trace_deletions SET status = 'done' WHERE id = %s", (first.id,))
    again = request_deletion(project, workspace, "u1", ch)
    assert again.id != first.id
    assert again.status == "pending"
    assert len(_rows(conn, project)) == 2


def test_get_is_scoped_to_the_project(db, ch):
    _, workspace, (project, other_project) = db
    view = request_deletion(project, workspace, "u1", ch)
    assert get_deletion(project, view.id) == view
    assert get_deletion(other_project, view.id) is None


def test_a_user_with_no_traces_opens_a_request_covering_none(db, ch):
    conn, workspace, (project, _) = db
    view = request_deletion(project, workspace, "nobody", ch)
    assert view.traces == 0
    assert _request_row(conn, view.id)["trace_ids"] == []


def test_a_user_id_longer_than_1024_characters_is_captured(db, ch, clickhouse):  # noqa: F811
    conn, workspace, (project, _) = db
    trace = f"{project}-long"
    user = "u" * 1025
    _seed_user_trace(clickhouse, project, trace, user)
    view = request_deletion(project, workspace, user, ch)
    assert view.traces == 1
    assert _request_row(conn, view.id)["trace_ids"] == [trace]


def test_a_trace_rewritten_after_the_request_is_still_deleted(db, ch, clickhouse):  # noqa: F811
    conn, workspace, (project, _) = db
    trace = f"{project}-t1"
    _seed_user_trace(clickhouse, project, trace, "u1")
    view = request_deletion(project, workspace, "u1", ch)
    assert view.traces == 1

    # The trace is rewritten after the request and merged, so the one row left is newer
    # than the request: a rule that kept only traces with a row older than the request
    # would miss it.
    rewritten = view.requested_at + timedelta(minutes=1)
    _insert(
        clickhouse,
        "traces",
        [_trace_row(project, trace, rewritten, user="u1", started=T0)],
    )
    clickhouse.command("OPTIMIZE TABLE traces FINAL")
    stored = clickhouse.query(
        "SELECT ch_create_time FROM traces WHERE project_id = {p:String} AND trace_id = {t:String}",
        parameters={"p": project, "t": trace},
    ).result_rows
    assert len(stored) == 1
    created = stored[0][0]
    created = created.replace(tzinfo=UTC) if created.tzinfo is None else created
    assert created > view.requested_at

    _run_until_done(ch, conn, [view.id], rewritten + timedelta(hours=7))

    row = _request_row(conn, view.id)
    assert trace in row["trace_ids"]
    assert row["user_id"] is None
    assert _rows_left(clickhouse, project, "traces", [trace]) == 0
