"""End-to-end tests for ``read``-scoped API keys through public routes."""

from unittest.mock import MagicMock

import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from httpx import Response

import rest.routers.public.sql as sql_router
import rest.routers.public.traces_read as traces_read
from rest.main import app
from rest.routers.public.deps import DualStampedAuth, KeyStampedAuth
from rest.routers.public.key_scope import INSUFFICIENT_SCOPE_DETAIL, READ_ONLY_SCOPE_DETAIL
from rest.services.sql.service import SqlColumn, SqlResult
from shared.config import settings

BASE_URL = "http://localhost:3000"
VALIDATE_URL = f"{BASE_URL}/api/internal/validate-api-key"
KEY_HEADER = {"Authorization": "Bearer tr-test-key"}
PREFIX = "/api/v1/public"


@pytest.fixture(autouse=True)
def _control_plane(monkeypatch):
    monkeypatch.setattr(settings, "traceroot_ui_url", BASE_URL)
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")


def _mock_key(scope: str):
    return respx.post(VALIDATE_URL).mock(
        return_value=Response(
            200,
            json={
                "valid": True,
                "projectId": "proj-1",
                "projectName": "Proj",
                "workspaceId": "ws-1",
                "workspaceName": "WS",
                "keyName": "reporting",
                "keyHint": "tr-xxxx",
                "scope": scope,
                "billingPlan": "pro",
                "ingestionBlocked": False,
            },
        )
    )


def _client() -> TestClient:
    return TestClient(app, raise_server_exceptions=False)


@respx.mock
def test_a_read_key_lists_traces(monkeypatch):
    _mock_key("read")
    reader = MagicMock()
    reader.list_traces.return_value = {"data": [], "meta": {"page": 0, "limit": 50, "total": 0}}
    monkeypatch.setattr(traces_read, "get_trace_reader_service", lambda: reader)

    resp = _client().get(f"{PREFIX}/traces", headers=KEY_HEADER)

    assert resp.status_code == 200, resp.text
    assert reader.list_traces.call_args.kwargs["project_id"] == "proj-1"


@respx.mock
def test_a_read_key_runs_a_sql_query(monkeypatch):
    _mock_key("read")
    service = MagicMock()
    service.run.return_value = SqlResult(
        columns=[SqlColumn(name="trace_id", type="String")],
        rows=[["t1"]],
        row_count=1,
        truncated=False,
        elapsed_ms=1,
    )
    monkeypatch.setattr(sql_router, "SqlQueryService", lambda *a, **kw: service)

    resp = _client().post(
        f"{PREFIX}/sql", headers=KEY_HEADER, json={"query": "SELECT trace_id FROM traces"}
    )

    assert resp.status_code == 200, resp.text
    assert service.run.call_args.args[1] == "proj-1"


@respx.mock
def test_a_read_key_reports_itself_as_read():
    _mock_key("read")
    resp = _client().get(f"{PREFIX}/whoami", headers=KEY_HEADER)
    assert resp.status_code == 200, resp.text
    assert resp.json()["key_scope"] == "read"


KEY_WRITES = [
    ("POST", "/traces"),
    ("POST", "/labels"),
    ("POST", "/datasets"),
    ("PATCH", "/datasets/ds_1"),
    ("POST", "/datasets/ds_1/versions"),
    ("POST", "/evaluation-runs"),
    ("POST", "/evaluation-runs/run_1/complete"),
    ("POST", "/evaluation-runs/run_1/results"),
    ("POST", "/evaluation-runs/run_1/results/tc_1/scores"),
]


@respx.mock
@pytest.mark.parametrize("method,path", KEY_WRITES)
def test_a_read_key_is_refused_every_write(method, path):
    _mock_key("read")
    resp = _client().request(method, f"{PREFIX}{path}", headers=KEY_HEADER, json={})
    assert resp.status_code == 403, resp.text
    assert resp.json() == {"detail": READ_ONLY_SCOPE_DETAIL}


@respx.mock
@pytest.mark.parametrize(
    "method,path",
    [
        ("GET", "/api-keys"),
        ("GET", "/trace-deletions/del_1"),
        ("POST", "/api-keys"),
        ("POST", "/trace-deletions"),
    ],
)
def test_a_read_key_on_an_admin_route_gets_the_read_only_message(method, path):
    _mock_key("read")
    resp = _client().request(method, f"{PREFIX}{path}", headers=KEY_HEADER, json={})
    assert resp.status_code == 403, resp.text
    assert resp.json() == {"detail": READ_ONLY_SCOPE_DETAIL}


_FORWARDED_WRITES = [
    ("POST", "/datasets", "/api/public/datasets"),
    ("PATCH", "/datasets/ds_1", "/api/public/datasets/ds_1"),
    ("POST", "/datasets/ds_1/versions", "/api/public/datasets/ds_1/versions"),
    ("POST", "/evaluation-runs/run_1/results/tc_1/scores", None),
]


@respx.mock
@pytest.mark.parametrize("scope", ["ingest", "admin"])
@pytest.mark.parametrize("method,path,upstream", _FORWARDED_WRITES)
def test_ingest_and_admin_keys_still_write(scope, method, path, upstream):
    _mock_key(scope)
    forwarded = respx.route(host="localhost", port=3000).mock(
        return_value=Response(200, json={"ok": True})
    )
    resp = _client().request(method, f"{PREFIX}{path}", headers=KEY_HEADER, json={})
    assert resp.status_code == 200, resp.text
    assert forwarded.called
    request = forwarded.calls.last.request
    assert request.method == method
    if upstream is not None:
        assert request.url.path == upstream


@respx.mock
@pytest.mark.parametrize("scope", ["ingest", "admin"])
def test_ingest_and_admin_keys_still_read(scope, monkeypatch):
    _mock_key(scope)
    reader = MagicMock()
    reader.list_traces.return_value = {"data": [], "meta": {"page": 0, "limit": 50, "total": 0}}
    monkeypatch.setattr(traces_read, "get_trace_reader_service", lambda: reader)
    assert _client().get(f"{PREFIX}/traces", headers=KEY_HEADER).status_code == 200


@respx.mock
def test_an_ingest_key_is_still_refused_admin_routes_as_before():
    _mock_key("ingest")
    resp = _client().get(f"{PREFIX}/api-keys", headers=KEY_HEADER)
    assert resp.status_code == 403
    assert resp.json() == {"detail": INSUFFICIENT_SCOPE_DETAIL}


def _probe_app() -> TestClient:
    probe = FastAPI()

    @probe.post("/key-write")
    async def key_write(auth: KeyStampedAuth) -> dict[str, bool]:
        return {"ok": True}

    @probe.post("/dual-write")
    async def dual_write(auth: DualStampedAuth) -> dict[str, bool]:
        return {"ok": True}

    @probe.get("/dual-read")
    async def dual_read(auth: DualStampedAuth) -> dict[str, bool]:
        return {"ok": True}

    return TestClient(probe, raise_server_exceptions=False)


@respx.mock
@pytest.mark.parametrize(
    "scope,method,path,status_code",
    [
        ("read", "POST", "/key-write", 403),
        ("read", "POST", "/dual-write", 403),
        ("read", "GET", "/dual-read", 200),
        ("ingest", "POST", "/key-write", 200),
        ("ingest", "POST", "/dual-write", 200),
        ("admin", "POST", "/dual-write", 200),
    ],
)
def test_a_new_write_route_refuses_a_read_key_without_opting_in(scope, method, path, status_code):
    _mock_key(scope)
    resp = _probe_app().request(method, path, headers=KEY_HEADER)
    assert resp.status_code == status_code, resp.text
