"""Tests for access-key scope parsing, propagation, and 403 refusals."""

import json
from pathlib import Path

import pytest
import respx
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient
from httpx import Response

from rest.routers.public.deps import AuthResult, authenticate_api_key, require_admin_key_scope
from rest.routers.public.key_scope import (
    INSUFFICIENT_SCOPE_DETAIL,
    READ_ONLY_SCOPE_DETAIL,
    parse_scope,
    require_scope,
)

BASE_URL = "http://localhost:3000"
VALIDATE_URL = f"{BASE_URL}/api/internal/validate-api-key"

CONTROL_PLANE_AUTH = (
    Path(__file__).resolve().parents[2] / "frontend" / "ui" / "src" / "lib" / "public-auth.ts"
)


def _mock_validate(**extra):
    body = {
        "valid": True,
        "projectId": "proj-123",
        "workspaceId": "ws-456",
        "billingPlan": "pro",
        "ingestionBlocked": False,
    }
    body.update(extra)
    return respx.post(VALIDATE_URL).mock(return_value=Response(200, json=body))


def _key_auth(scope) -> AuthResult:
    return AuthResult(
        project_id="proj-123",
        workspace_id="ws-456",
        billing_plan="pro",
        ingestion_blocked=False,
        kind="api_key",
        scope=scope,
    )


def _user_auth() -> AuthResult:
    return AuthResult(
        kind="user",
        project_id="proj-123",
        workspace_id="ws-456",
        billing_plan="pro",
        ingestion_blocked=True,
        user_id="user-789",
        role="ADMIN",
    )


@pytest.mark.parametrize(
    "reported,expected",
    [
        ("read", "read"),
        ("admin", "admin"),
        ("ingest", "ingest"),
        ("Admin", "ingest"),
        ("ADMIN", "ingest"),
        ("admin ", "ingest"),
        ("READ", "ingest"),
        ("Read", "ingest"),
        (" read", "ingest"),
        ("readonly", "ingest"),
        ("owner", "ingest"),
        ("", "ingest"),
        (None, "ingest"),
        (True, "ingest"),
        (0, "ingest"),
        (1, "ingest"),
        (["admin"], "ingest"),
        (["read"], "ingest"),
        ({"scope": "admin"}, "ingest"),
    ],
)
def test_parse_scope_narrows_to_a_known_scope(reported, expected):
    assert parse_scope(reported) == expected


@respx.mock
async def test_reported_admin_scope_reaches_the_auth_result():
    _mock_validate(scope="admin")
    assert (await authenticate_api_key("Bearer tr-key")).scope == "admin"


@respx.mock
async def test_reported_ingest_scope_reaches_the_auth_result():
    _mock_validate(scope="ingest")
    assert (await authenticate_api_key("Bearer tr-key")).scope == "ingest"


@respx.mock
async def test_reported_read_scope_reaches_the_auth_result():
    _mock_validate(scope="read")
    assert (await authenticate_api_key("Bearer tr-key")).scope == "read"


@respx.mock
async def test_validation_declares_that_this_build_enforces_read():
    route = _mock_validate(scope="read")
    await authenticate_api_key("Bearer tr-key")
    sent = json.loads(route.calls.last.request.content)
    assert sent["acceptsScopes"] == ["read"]
    assert set(sent) == {"keyHash", "acceptsScopes"}


@respx.mock
async def test_a_control_plane_refusing_a_read_key_is_a_401():
    respx.post(VALIDATE_URL).mock(
        return_value=Response(200, json={"valid": False, "error": "not supported"})
    )
    with pytest.raises(HTTPException) as exc_info:
        await authenticate_api_key("Bearer tr-key")
    assert exc_info.value.status_code == 401


@respx.mock
async def test_an_absent_scope_is_ingest_not_admin():
    _mock_validate()
    assert (await authenticate_api_key("Bearer tr-key")).scope == "ingest"


@respx.mock
async def test_an_absent_scope_does_not_fail_the_request():
    _mock_validate()
    result = await authenticate_api_key("Bearer tr-key")
    assert result.project_id == "proj-123"
    assert result.ingestion_blocked is False


@respx.mock
@pytest.mark.parametrize("reported", ["owner", "", None, 7, ["admin"]])
async def test_an_unrecognised_scope_is_never_read_as_admin(reported):
    _mock_validate(scope=reported)
    assert (await authenticate_api_key("Bearer tr-key")).scope == "ingest"


@respx.mock
async def test_a_key_predating_scoping_keeps_full_access():
    _mock_validate(scope="admin")
    result = await authenticate_api_key("Bearer tr-key")
    assert result.scope == "admin"
    assert require_scope(result, "admin") is None


def test_a_user_credential_carries_no_scope():
    assert _user_auth().scope is None


def test_admin_key_passes_an_admin_requirement():
    assert require_scope(_key_auth("admin"), "admin") is None


def test_ingest_key_is_refused_an_admin_requirement():
    with pytest.raises(HTTPException) as exc_info:
        require_scope(_key_auth("ingest"), "admin")
    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == INSUFFICIENT_SCOPE_DETAIL


def test_a_key_with_no_reported_scope_is_refused_an_admin_requirement():
    with pytest.raises(HTTPException) as exc_info:
        require_scope(_key_auth(None), "admin")
    assert exc_info.value.status_code == 403


@pytest.mark.parametrize("scope", ["ingest", "admin", None])
def test_every_key_passes_an_ingest_requirement(scope):
    assert require_scope(_key_auth(scope), "ingest") is None


@pytest.mark.parametrize(
    "scope,required",
    [
        ("read", "read"),
        ("ingest", "read"),
        ("admin", "read"),
        (None, "read"),
        ("ingest", "ingest"),
        ("admin", "ingest"),
        ("admin", "admin"),
    ],
)
def test_scopes_are_ordered(scope, required):
    assert require_scope(_key_auth(scope), required) is None


def test_a_read_key_is_refused_ingest_as_read_only():
    with pytest.raises(HTTPException) as exc_info:
        require_scope(_key_auth("read"), "ingest")
    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == READ_ONLY_SCOPE_DETAIL


def test_a_read_key_is_refused_admin_with_the_read_only_message():
    with pytest.raises(HTTPException) as exc_info:
        require_scope(_key_auth("read"), "admin")
    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == READ_ONLY_SCOPE_DETAIL


@pytest.mark.parametrize("required", ["read", "ingest", "admin"])
def test_a_user_credential_is_not_scope_checked(required):
    assert require_scope(_user_auth(), required) is None


def test_refusal_is_403_not_401():
    with pytest.raises(HTTPException) as exc_info:
        require_scope(_key_auth("ingest"), "admin")
    assert exc_info.value.status_code != 401


def test_refusal_details_match_the_control_plane():
    """Keep 403 messages identical across Python and Next.js auth layers."""
    source = CONTROL_PLANE_AUTH.read_text(encoding="utf-8")
    assert INSUFFICIENT_SCOPE_DETAIL in source
    assert READ_ONLY_SCOPE_DETAIL in source


def test_refusal_body_is_the_detail_shape_the_public_api_speaks():
    app = FastAPI()

    @app.get("/needs-admin", dependencies=[Depends(require_admin_key_scope)])
    async def needs_admin() -> dict[str, bool]:
        return {"ok": True}

    app.dependency_overrides[authenticate_api_key] = lambda: _key_auth("ingest")
    resp = TestClient(app, raise_server_exceptions=False).get("/needs-admin")
    assert resp.status_code == 403
    assert resp.json() == {"detail": INSUFFICIENT_SCOPE_DETAIL}


def _app_with(dependency, inner, auth: AuthResult) -> TestClient:
    app = FastAPI()

    @app.get("/needs-admin", dependencies=[Depends(dependency)])
    async def needs_admin() -> dict[str, bool]:
        return {"ok": True}

    app.dependency_overrides[inner] = lambda: auth
    return TestClient(app, raise_server_exceptions=False)


@pytest.mark.parametrize("scope,status_code", [("admin", 200), ("ingest", 403), (None, 403)])
def test_require_admin_key_scope_gates_a_key_only_route(scope, status_code):
    client = _app_with(require_admin_key_scope, authenticate_api_key, _key_auth(scope))
    assert client.get("/needs-admin").status_code == status_code


def test_scope_dependencies_share_the_credential_they_check():
    """Reuses ``authenticate_api_key`` so FastAPI caches it to one control-plane hop."""
    auth = require_admin_key_scope.__annotations__["auth"]
    assert auth.__metadata__[0].dependency is authenticate_api_key
