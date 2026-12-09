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
from rest.services.trace_ttl import PG_CONNECT_OPTIONS
from shared.config import settings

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
        ch = object()
        with (
            patch("rest.routers.public.trace_deletions.request_deletion", return_value=view) as m,
            patch("rest.routers.public.trace_deletions.get_clickhouse_client", return_value=ch),
        ):
            response = client.post(PATH, json={"user_id": "u1"}, headers=HEADERS)
        assert response.status_code == 202
        assert response.json() == {
            "id": "tdel_1",
            "status": "pending",
            "requested_at": "2026-12-01T09:30:00Z",
        }
        m.assert_called_once_with("proj-A", "ws-1", "u1", ch)

    def test_post_accepts_a_user_id_of_any_length(self, client):
        view = DeletionView("tdel_1", "pending", REQUESTED, None, None)
        user_id = "u" * 1025
        with (
            patch("rest.routers.public.trace_deletions.request_deletion", return_value=view) as m,
            patch(
                "rest.routers.public.trace_deletions.get_clickhouse_client", return_value=object()
            ),
        ):
            response = client.post(PATH, json={"user_id": user_id}, headers=HEADERS)
        assert response.status_code == 202
        assert m.call_args.args[2] == user_id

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

    @pytest.mark.parametrize(
        "body", [{"user_id": "u1", "trace_id": "t1"}, {"user_id": "u1", "dry_run": True}]
    )
    def test_post_rejects_a_field_it_does_not_know(self, client, body):
        """Ignoring it would still delete every one of the user's traces."""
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


SNAPSHOT = "rest.services.trace_deletion_requests.snapshot_user_traces"
CH = object()


class TestService:
    def test_opens_a_request_holding_the_snapshot_and_no_user_id(self):
        row = ("tdel_1", "pending", naive(REQUESTED), None, 2)
        conn = FakeConn([None, row])
        with (
            patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn),
            patch(SNAPSHOT, return_value=["t1", "t2"]) as snapshot,
        ):
            view = request_deletion("proj-A", "ws-1", "u1", CH)
        snapshot.assert_called_once_with(CH, "proj-A", "u1")
        kinds = [sql.split()[0] for sql, _ in conn.statements]
        assert kinds == ["SELECT", "INSERT"]
        sql, params = conn.statements[1]
        assert "VALUES (%s, %s, %s, NULL, %s, 'pending', %s, %s, %s, %s, %s)" in sql
        assert "ON CONFLICT (project_id, user_id_sha256) WHERE status <> 'done' DO NOTHING" in sql
        assert "RETURNING id, status, requested_at, completed_at, trace_count" in sql
        _id, project, workspace, digest, ids, count, requested, fixed, updated = params
        assert (project, workspace, ids, count) == ("proj-A", "ws-1", ["t1", "t2"], 2)
        assert len(digest) == 64 and "u1" not in params
        assert requested == fixed == updated
        assert view == DeletionView("tdel_1", "pending", REQUESTED, None, 2)
        assert conn.committed and conn.closed

    def test_an_open_request_is_returned_without_taking_a_snapshot(self):
        row = ("tdel_0", "deleting", naive(REQUESTED), None, 3)
        conn = FakeConn([row])
        with (
            patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn),
            patch(SNAPSHOT) as snapshot,
        ):
            view = request_deletion("proj-A", "ws-1", "u1", CH)
        snapshot.assert_not_called()
        assert [sql.split()[0] for sql, _ in conn.statements] == ["SELECT"]
        assert "status <> 'done'" in conn.statements[0][0]
        assert view.id == "tdel_0" and view.traces == 3

    def test_a_conflicting_insert_returns_the_request_that_won(self):
        row = ("tdel_0", "pending", naive(REQUESTED), None, 1)
        conn = FakeConn([None, None, row])
        with (
            patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn),
            patch(SNAPSHOT, return_value=["t1"]),
        ):
            view = request_deletion("proj-A", "ws-1", "u1", CH)
        assert [sql.split()[0] for sql, _ in conn.statements] == ["SELECT", "INSERT", "SELECT"]
        assert view.id == "tdel_0"

    def test_raises_when_nothing_can_be_opened_or_found(self):
        conn = FakeConn([None, None, None, None])
        with (
            patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn),
            patch(SNAPSHOT, return_value=[]),
            pytest.raises(RuntimeError, match="trace deletion request"),
        ):
            request_deletion("proj-A", "ws-1", "u1", CH)
        assert conn.closed

    def test_get_is_scoped_to_the_project(self):
        conn = FakeConn([("tdel_1", "done", naive(REQUESTED), naive(DONE), 5)])
        with patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn):
            view = get_deletion("proj-A", "tdel_1")
        sql, params = conn.statements[0]
        assert "id = %s AND project_id = %s" in sql
        assert params == ("tdel_1", "proj-A")
        assert view == DeletionView("tdel_1", "done", REQUESTED, DONE, 5)

    def test_both_calls_connect_with_the_statement_and_lock_timeouts(self):
        row = ("tdel_1", "pending", naive(REQUESTED), None, 2)
        with patch.object(
            trace_deletion_requests.psycopg2, "connect", return_value=FakeConn([row])
        ) as connect:
            request_deletion("proj-A", "ws-1", "u1", CH)
        connect.assert_called_once_with(settings.database_url, **PG_CONNECT_OPTIONS)
        with patch.object(
            trace_deletion_requests.psycopg2, "connect", return_value=FakeConn([row])
        ) as connect:
            get_deletion("proj-A", "tdel_1")
        connect.assert_called_once_with(settings.database_url, **PG_CONNECT_OPTIONS)

    def test_get_returns_none_when_missing(self):
        conn = FakeConn([None])
        with patch.object(trace_deletion_requests.psycopg2, "connect", return_value=conn):
            assert get_deletion("proj-A", "nope") is None
        assert conn.closed
