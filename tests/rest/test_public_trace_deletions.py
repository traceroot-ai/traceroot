"""Tests for the public trace deletion endpoints and the request service.

The routes need an ``admin``-scoped key. The service tests run against a fake
Postgres connection that records the statements it is sent.
"""

from datetime import UTC, datetime
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from rest.routers.public.deps import AuthResult, authenticate_api_key
from rest.services import trace_deletion_requests
from rest.services.trace_deletion_requests import DeletionView, get_deletion, request_deletion

PATH = "/api/v1/public/trace-deletions"
HEADERS = {"Authorization": "Bearer tr-caller"}
REQUESTED = datetime(2026, 12, 1, 9, 30, tzinfo=UTC)
DONE = datetime(2026, 12, 2, 10, 0, tzinfo=UTC)


def make_auth(scope: str = "admin") -> AuthResult:
    return AuthResult(
        project_id="proj-A",
        workspace_id="ws-1",
        billing_plan="enterprise",
        ingestion_blocked=False,
        scope=scope,
    )


def make_client(scope: str = "admin"):
    app.dependency_overrides[authenticate_api_key] = lambda: make_auth(scope)
    return TestClient(app)


@pytest.fixture()
def client():
    with make_client() as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture()
def ingest_client():
    with make_client("ingest") as c:
        yield c
    app.dependency_overrides.clear()


class TestRoutes:
    def test_post_accepts_and_passes_the_key_project(self, client):
        view = DeletionView("tdel_1", "pending", REQUESTED, None, None)
        with patch("rest.routers.public.trace_deletions.request_deletion", return_value=view) as m:
            response = client.post(PATH, json={"user_id": "u1"}, headers=HEADERS)
        assert response.status_code == 202
        assert response.json() == {
            "id": "tdel_1",
            "status": "pending",
            "requested_at": "2026-12-01T09:30:00Z",
        }
        m.assert_called_once_with("proj-A", "ws-1", "u1")

    def test_post_with_an_ingest_key_is_forbidden(self, ingest_client):
        with patch("rest.routers.public.trace_deletions.request_deletion") as m:
            response = ingest_client.post(PATH, json={"user_id": "u1"}, headers=HEADERS)
        assert response.status_code == 403
        m.assert_not_called()

    @pytest.mark.parametrize("body", [{"user_id": ""}, {}])
    def test_post_rejects_an_empty_or_missing_user_id(self, client, body):
        with patch("rest.routers.public.trace_deletions.request_deletion") as m:
            response = client.post(PATH, json=body, headers=HEADERS)
        assert response.status_code == 422
        m.assert_not_called()

    def test_get_returns_progress(self, client):
        view = DeletionView("tdel_1", "done", REQUESTED, DONE, 12)
        with patch("rest.routers.public.trace_deletions.get_deletion", return_value=view) as m:
            response = client.get(f"{PATH}/tdel_1", headers=HEADERS)
        assert response.status_code == 200
        assert response.json() == {
            "id": "tdel_1",
            "status": "done",
            "requested_at": "2026-12-01T09:30:00Z",
            "completed_at": "2026-12-02T10:00:00Z",
            "traces": 12,
        }
        m.assert_called_once_with("proj-A", "tdel_1")

    def test_get_unknown_or_other_project_is_404(self, client):
        with patch("rest.routers.public.trace_deletions.get_deletion", return_value=None):
            response = client.get(f"{PATH}/tdel_x", headers=HEADERS)
        assert response.status_code == 404

    def test_get_with_an_ingest_key_is_forbidden(self, ingest_client):
        with patch("rest.routers.public.trace_deletions.get_deletion") as m:
            response = ingest_client.get(f"{PATH}/tdel_1", headers=HEADERS)
        assert response.status_code == 403
        m.assert_not_called()


class FakeConn:
    """Records statements; ``fetches`` are returned by successive ``fetchone`` calls."""

    def __init__(self, fetches):
        self.statements = []
        self.fetches = list(fetches)
        self.committed = False
        self.closed = False
        conn = self

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def execute(self, sql, params=None):
                conn.statements.append((sql, params))

            def fetchone(self):
                return conn.fetches.pop(0)

        self._cursor = Cursor()

    def cursor(self):
        return self._cursor

    def commit(self):
        self.committed = True

    def close(self):
        self.closed = True


def naive(dt):
    return dt.replace(tzinfo=None)


class TestService:
    def test_inserts_with_on_conflict_do_nothing(self):
        row = ("tdel_1", "pending", naive(REQUESTED), None, None)
        conn = FakeConn([row])
        with patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn):
            view = request_deletion("proj-A", "ws-1", "u1")
        assert len(conn.statements) == 1
        sql, params = conn.statements[0]
        assert sql.startswith("INSERT INTO trace_deletions")
        assert "ON CONFLICT (project_id, user_id_sha256) WHERE status <> 'done' DO NOTHING" in sql
        assert "RETURNING id, status, requested_at, completed_at, trace_count" in sql
        assert params[1:4] == ("proj-A", "ws-1", "u1")
        assert len(params[4]) == 64
        assert view == DeletionView("tdel_1", "pending", REQUESTED, None, None)
        assert conn.committed and conn.closed

    def test_returns_the_open_request_when_the_insert_conflicts(self):
        row = ("tdel_0", "deleting", naive(REQUESTED), None, 3)
        conn = FakeConn([None, row])
        with patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn):
            view = request_deletion("proj-A", "ws-1", "u1")
        assert len(conn.statements) == 2
        select_sql, select_params = conn.statements[1]
        assert select_sql.startswith("SELECT id, status")
        assert "status <> 'done'" in select_sql
        assert select_params == ("proj-A", conn.statements[0][1][4])
        assert view.id == "tdel_0" and view.traces == 3

    def test_retries_the_insert_when_the_open_request_finished_in_between(self):
        row = ("tdel_2", "pending", naive(REQUESTED), None, None)
        conn = FakeConn([None, None, row])
        with patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn):
            view = request_deletion("proj-A", "ws-1", "u1")
        kinds = [sql.split()[0] for sql, _ in conn.statements]
        assert kinds == ["INSERT", "SELECT", "INSERT"]
        assert view.id == "tdel_2"

    def test_raises_when_nothing_can_be_opened_or_found(self):
        conn = FakeConn([None, None, None, None])
        with (
            patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn),
            pytest.raises(RuntimeError, match="trace deletion request"),
        ):
            request_deletion("proj-A", "ws-1", "u1")
        assert conn.closed and not conn.committed

    def test_get_is_scoped_to_the_project(self):
        conn = FakeConn([("tdel_1", "done", naive(REQUESTED), naive(DONE), 5)])
        with patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn):
            view = get_deletion("proj-A", "tdel_1")
        sql, params = conn.statements[0]
        assert "id = %s AND project_id = %s" in sql
        assert params == ("tdel_1", "proj-A")
        assert view == DeletionView("tdel_1", "done", REQUESTED, DONE, 5)

    def test_get_returns_none_when_missing(self):
        conn = FakeConn([None])
        with patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn):
            assert get_deletion("proj-A", "nope") is None
        assert conn.closed
