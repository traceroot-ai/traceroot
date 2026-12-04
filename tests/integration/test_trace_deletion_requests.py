"""Live check of ``request_deletion`` and ``get_deletion`` against the migrated schema.

Runs only when ``TRACE_DELETION_TEST_DATABASE_URL`` points at a disposable database
that ``prisma migrate deploy`` has set up; CI does that in the agent trace contract
job. Every row it writes belongs to workspaces created here and deleted afterwards.
"""

from __future__ import annotations

import os
import uuid

import psycopg2
import pytest

from rest.services.trace_deletion_requests import get_deletion, request_deletion
from shared.config import settings

DATABASE = os.environ.get("TRACE_DELETION_TEST_DATABASE_URL")
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not DATABASE, reason="requires a disposable, migrated Postgres database"),
]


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


def test_the_first_request_opens_one_pending_row(db):
    conn, workspace, (project, _) = db
    view = request_deletion(project, workspace, "u1")
    rows = _rows(conn, project)
    assert [(r[0], r[1]) for r in rows] == [(view.id, "pending")]
    assert rows[0][2] is not None
    assert view.status == "pending"
    assert view.completed_at is None and view.traces is None


def test_a_second_request_for_the_same_user_returns_the_open_one(db):
    conn, workspace, (project, _) = db
    first = request_deletion(project, workspace, "u1")
    second = request_deletion(project, workspace, "u1")
    assert second.id == first.id
    assert len(_rows(conn, project)) == 1


def test_another_user_opens_a_second_row(db):
    conn, workspace, (project, _) = db
    first = request_deletion(project, workspace, "u1")
    other = request_deletion(project, workspace, "u2")
    assert other.id != first.id
    assert len(_rows(conn, project)) == 2


def test_a_finished_request_releases_the_user(db):
    conn, workspace, (project, _) = db
    first = request_deletion(project, workspace, "u1")
    # Only the status changes, so the user's hash is still stored: the partial unique
    # index alone lets the same user open a new request once this one is done.
    with conn.cursor() as cur:
        cur.execute("UPDATE trace_deletions SET status = 'done' WHERE id = %s", (first.id,))
    conn.commit()
    again = request_deletion(project, workspace, "u1")
    assert again.id != first.id
    assert again.status == "pending"
    assert len(_rows(conn, project)) == 2


def test_get_is_scoped_to_the_project(db):
    _, workspace, (project, other_project) = db
    view = request_deletion(project, workspace, "u1")
    assert get_deletion(project, view.id) == view
    assert get_deletion(other_project, view.id) is None
