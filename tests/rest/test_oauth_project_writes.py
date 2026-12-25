"""OAuth tokens on the project writes an MCP connection may make.

``set_signal_status``, ``create_detector`` and ``create_widget`` accept an
OAuth token when its scope has ``mcp:write``, every live consent row for the
connection has it too, and the body names the token's project; the write
service then decides the role exactly as for the CLI. Every other write keeps
refusing OAuth. These run the real dependency chain over HTTP: tokens are
signed with a real Ed25519 key, and the live grant check and the internal
write routes are mocked with respx.
"""

import json
import time

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import Request
from fastapi.testclient import TestClient
from httpx import Response
from jwt.algorithms import OKPAlgorithm

from rest import rate_limit
from rest.main import app
from rest.routers.public import deps
from rest.routers.public.jwks_cache import JwksCache
from rest.routers.public.oauth_access import OAUTH_READ_ONLY_DETAIL
from shared.config import settings

BASE_URL = "http://localhost:3000"
JWKS_URL = f"{BASE_URL}/api/auth/jwks"
GRANT_URL = f"{BASE_URL}/api/internal/oauth-grant-access"
USER_TOKEN_URL = f"{BASE_URL}/api/internal/validate-user-token"
SESSION_LIVE_URL = f"{BASE_URL}/api/internal/validate-session-live"
DETECTOR_WRITE_URL = f"{BASE_URL}/api/internal/write/detectors"
WIDGET_WRITE_URL = f"{BASE_URL}/api/internal/write/widgets"
SIGNAL_WRITE_URL = f"{BASE_URL}/api/internal/write/signals/sig-1/status"
ISSUER = "http://localhost:3000/api/auth"
RESOURCE = "http://localhost:8200/mcp"
KID = "kid-oauth-write"

WRITE_SCOPE = "mcp:read mcp:write offline_access"
READ_SCOPE = "mcp:read offline_access"
WRITE_CONSENT = ["mcp:read", "mcp:write", "offline_access"]
READ_CONSENT = ["mcp:read", "offline_access"]

DETECTOR_BODY = {
    "project_id": "proj-123",
    "name": "Latency spikes",
    "template": "custom",
    "prompt": "Find traces with slow spans",
}
QUERY_SPEC = {
    "view": "traces",
    "filters": [],
    "metric": {"measure": "count", "agg": "count"},
    "breakdown": None,
    "display": {"type": "number"},
}
WIDGET_BODY = {
    "project_id": "proj-123",
    "dashboard_id": "dash-1",
    "title": "Cost",
    "type": "query",
    "spec": QUERY_SPEC,
}
SIGNAL_BODY = {"project_id": "proj-123", "status": "resolved", "reason": "fixed_by_pr"}

DETECTOR_ROW = {
    "id": "det-new",
    "name": "Latency spikes",
    "projectId": "proj-123",
    "enabled": True,
    "sampleRate": 25,
}
WIDGET_ROW = {"id": "wid-new", "dashboardId": "dash-1", "title": "Cost", "type": "query"}
SIGNAL_ROW = {
    "id": "sig-1",
    "projectId": "proj-123",
    "detectorId": "det-1",
    "title": "Invokes a tool with an invalid date input",
    "status": "resolved",
    "resolvedAt": "2026-10-14T08:00:00.000Z",
    "reopenCount": 1,
}

# (name, method, public path, public body, internal URL, internal answer)
OAUTH_WRITES = [
    (
        "create_detector",
        "POST",
        "/api/v1/public/detectors",
        DETECTOR_BODY,
        DETECTOR_WRITE_URL,
        {"created": True, "detector": DETECTOR_ROW},
    ),
    (
        "create_widget",
        "POST",
        "/api/v1/public/widgets",
        WIDGET_BODY,
        WIDGET_WRITE_URL,
        {"created": True, "widget": WIDGET_ROW},
    ),
    (
        "set_signal_status",
        "PATCH",
        "/api/v1/public/signals/sig-1/status",
        SIGNAL_BODY,
        SIGNAL_WRITE_URL,
        {"updated": True, "changed": ["status"], "signal": SIGNAL_ROW},
    ),
]
WRITE_IDS = [row[0] for row in OAUTH_WRITES]


@pytest.fixture
def signer(respx_mock, monkeypatch):
    priv = Ed25519PrivateKey.generate()
    jwk = OKPAlgorithm.to_jwk(priv.public_key(), as_dict=True)
    jwk.update(kid=KID, alg="EdDSA", use="sig")
    respx_mock.get(JWKS_URL).mock(return_value=Response(200, json={"keys": [jwk]}))
    monkeypatch.setattr(deps, "get_jwks_cache", lambda: JwksCache(JWKS_URL))
    monkeypatch.setattr(settings, "traceroot_oauth_issuer", ISSUER)
    monkeypatch.setattr(settings, "traceroot_oauth_audiences", RESOURCE)
    return priv


def _mint(priv, scope=WRITE_SCOPE):
    now = int(time.time())
    payload = {
        "sub": "user-1",
        "iss": ISSUER,
        "aud": RESOURCE,
        "iat": now,
        "exp": now + 900,
        "jti": "tok-1",
        "client_id": "client-1",
        "scope": scope,
        "project_id": "proj-123",
    }
    return jwt.encode(payload, priv, algorithm="EdDSA", headers={"kid": KID})


def _cli_token(priv, *, sub):
    """A CLI access JWT, signed by the same key set, for the unchanged-path cases."""
    now = int(time.time())
    payload = {
        "sub": sub,
        "aud": "traceroot-api",
        "iss": "traceroot",
        "iat": now,
        "exp": now + 900,
        "sid": "sess-1",
    }
    return jwt.encode(payload, priv, algorithm="EdDSA", headers={"kid": KID})


def _grant(respx_mock, *, role="MEMBER", consent=WRITE_CONSENT, status=200):
    body = {
        "valid": True,
        "hasAccess": True,
        "userId": "user-1",
        "role": role,
        "workspaceId": "ws-456",
        "billingPlan": "pro",
        "projectId": "proj-123",
    }
    if consent is not None:
        body["consentScopes"] = consent
    return respx_mock.post(GRANT_URL).mock(return_value=Response(status, json=body))


def _mock_write(respx_mock, method, url, answer, status=200):
    return respx_mock.request(method, url).mock(return_value=Response(status, json=answer))


def _send(method, path, body, token):
    return TestClient(app, raise_server_exceptions=False).request(
        method, path, json=body, headers={"Authorization": f"Bearer {token}"}
    )


def _sent(route) -> dict:
    return json.loads(route.calls.last.request.content)


# ── accepted ────────────────────────────────────────────────────────────


def test_the_read_only_refusal_starts_with_the_sentence_the_mcp_server_matches():
    # frontend/mcp matches this first sentence (READ_ONLY_REFUSAL) to add how
    # to allow changes; the rest of the detail may change freely.
    assert OAUTH_READ_ONLY_DETAIL.startswith("This connection is read-only. ")


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
def test_a_write_grant_makes_the_write_as_mcp_with_the_tokens_client(
    signer, respx_mock, name, method, path, body, url, answer
):
    _grant(respx_mock)
    write = _mock_write(respx_mock, method, url, answer)

    resp = _send(method, path, body, _mint(signer))

    assert resp.status_code == 200, resp.text
    sent = _sent(write)
    # The actor, the project and the client come from the verified token.
    assert sent["actorUserId"] == "user-1"
    assert sent["projectId"] == "proj-123"
    assert sent["transport"] == "mcp"
    assert sent["oauthClientId"] == "client-1"


@pytest.mark.parametrize("role", ["MEMBER", "ADMIN"])
def test_the_role_is_the_write_services_not_the_dependencys(signer, respx_mock, role):
    _grant(respx_mock, role=role)
    write = _mock_write(
        respx_mock, "POST", DETECTOR_WRITE_URL, {"created": True, "detector": DETECTOR_ROW}
    )
    resp = _send("POST", "/api/v1/public/detectors", DETECTOR_BODY, _mint(signer))
    assert resp.status_code == 200
    assert write.called


@pytest.mark.parametrize("credential", ["oauth", "cli"])
async def test_every_credential_stamps_the_same_per_user_write_bucket(
    signer, respx_mock, credential
):
    """MCP and the CLI share one write budget per person: ``rl:write:free:{user}``."""
    _grant(respx_mock)
    respx_mock.post(SESSION_LIVE_URL).mock(return_value=Response(200, json={"live": True}))
    token = _mint(signer) if credential == "oauth" else _cli_token(signer, sub="user-1")
    request = Request({"type": "http", "headers": [], "state": {}})

    await deps.authenticate_and_stamp_project_writer(request, authorization=f"Bearer {token}")

    assert rate_limit.key_write(request) == "rl:write:free:user-1"


# ── refused before any write ────────────────────────────────────────────


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
@pytest.mark.parametrize(
    "token_scope,consent",
    [
        (READ_SCOPE, WRITE_CONSENT),  # the token was minted read-only
        (WRITE_SCOPE, READ_CONSENT),  # the consent no longer carries write
        (WRITE_SCOPE, None),  # an answer without the field counts as no write
        (WRITE_SCOPE, ["mcp:read"]),  # one of two rows lacked it (the web answers the overlap)
    ],
    ids=["read-token", "read-consent", "no-consent-field", "one-row-lacks-write"],
)
def test_without_a_write_grant_the_write_is_refused_as_read_only(
    signer, respx_mock, name, method, path, body, url, answer, token_scope, consent
):
    _grant(respx_mock, consent=consent)
    write = _mock_write(respx_mock, method, url, answer)

    resp = _send(method, path, body, _mint(signer, scope=token_scope))

    assert resp.status_code == 403
    assert resp.json()["detail"] == OAUTH_READ_ONLY_DETAIL
    assert not write.called


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
def test_another_project_in_the_body_is_refused(
    signer, respx_mock, name, method, path, body, url, answer
):
    # The user may belong to proj-other too; the token's binding still decides.
    _grant(respx_mock)
    write = _mock_write(respx_mock, method, url, answer)

    resp = _send(method, path, {**body, "project_id": "proj-other"}, _mint(signer))

    assert resp.status_code == 403
    assert resp.json()["detail"] == "No access to project 'proj-other'"
    assert not write.called


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
def test_a_project_id_query_cannot_redirect_the_write(
    signer, respx_mock, name, method, path, body, url, answer
):
    # None of the three reads a project_id query; the body's project, checked
    # against the token's, is the only one that travels.
    _grant(respx_mock)
    write = _mock_write(respx_mock, method, url, answer)

    resp = _send(method, f"{path}?project_id=proj-other", body, _mint(signer))

    assert resp.status_code == 200, resp.text
    assert _sent(write)["projectId"] == "proj-123"


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
def test_a_revoked_grant_is_401_not_read_only(
    signer, respx_mock, name, method, path, body, url, answer
):
    respx_mock.post(GRANT_URL).mock(return_value=Response(401, json={"valid": False}))
    write = _mock_write(respx_mock, method, url, answer)
    assert _send(method, path, body, _mint(signer)).status_code == 401
    assert not write.called


# ── the write service's answers pass through, as for the CLI ────────────


@pytest.mark.parametrize(
    "method,path,body,url,error",
    [
        ("POST", "/api/v1/public/widgets", WIDGET_BODY, WIDGET_WRITE_URL, "Dashboard not found"),
        (
            "PATCH",
            "/api/v1/public/signals/sig-1/status",
            SIGNAL_BODY,
            SIGNAL_WRITE_URL,
            "Signal not found",
        ),
    ],
    ids=["widget-on-another-projects-dashboard", "another-projects-signal"],
)
def test_a_resource_from_another_project_is_404_as_for_the_cli(
    signer, respx_mock, method, path, body, url, error
):
    # The service looks the resource up inside the forwarded project, which is
    # the token's own, so another project's id is simply not found.
    _grant(respx_mock)
    write = _mock_write(respx_mock, method, url, {"error": error}, status=404)

    resp = _send(method, path, body, _mint(signer))

    assert resp.status_code == 404
    assert resp.json()["detail"] == error
    assert _sent(write)["projectId"] == "proj-123"


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
def test_a_viewer_with_a_write_grant_gets_the_services_403(
    signer, respx_mock, name, method, path, body, url, answer
):
    _grant(respx_mock, role="VIEWER")
    _mock_write(respx_mock, method, url, {"error": "Requires MEMBER role or higher"}, status=403)

    resp = _send(method, path, body, _mint(signer))

    assert resp.status_code == 403
    assert resp.json()["detail"] == "Requires MEMBER role or higher"


# ── every other write still refuses OAuth ───────────────────────────────

OTHER_WRITES = [
    ("POST", "/api/v1/public/dashboards", {"project_id": "proj-123", "name": "Spend"}),
    ("PATCH", "/api/v1/public/detectors/det-1", {"project_id": "proj-123", "name": "Renamed"}),
    ("DELETE", "/api/v1/public/widgets/wid-1?project_id=proj-123&reason=cleanup", None),
    ("PATCH", "/api/v1/public/alerts/alr-1/status", {"project_id": "proj-123", "status": "PAUSED"}),
    ("POST", "/api/v1/public/loops/loop-1/runs", {"project_id": "proj-123"}),
    ("POST", "/api/v1/public/workspaces", {"name": "Acme"}),
]


@pytest.mark.parametrize("method,path,body", OTHER_WRITES)
def test_every_other_write_refuses_even_a_write_grant(signer, respx_mock, method, path, body):
    grant = _grant(respx_mock)
    resp = _send(method, path, body, _mint(signer))
    assert resp.status_code == 403
    assert resp.json()["detail"] == "This endpoint takes a user login, not an OAuth token"
    assert not grant.called


# ── other credentials, unchanged ────────────────────────────────────────


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
def test_an_api_key_is_still_refused(signer, respx_mock, name, method, path, body, url, answer):
    key = respx_mock.post(f"{BASE_URL}/api/internal/validate-api-key")
    write = _mock_write(respx_mock, method, url, answer)
    resp = _send(method, path, body, "tr-any-scope-key")
    assert resp.status_code == 403
    assert resp.json()["detail"] == (
        "this operation requires a user login; API keys are project-scoped"
    )
    assert not key.called and not write.called


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
def test_a_cli_token_writes_as_public_api_without_a_client(
    signer, respx_mock, name, method, path, body, url, answer
):
    cli_token = _cli_token(signer, sub="user-cli")
    respx_mock.post(SESSION_LIVE_URL).mock(return_value=Response(200, json={"live": True}))
    grant = respx_mock.post(GRANT_URL)
    write = _mock_write(respx_mock, method, url, answer)

    resp = _send(method, path, body, cli_token)

    assert resp.status_code == 200, resp.text
    sent = _sent(write)
    assert sent["actorUserId"] == "user-cli"
    assert sent["transport"] == "public-api"
    assert "oauthClientId" not in sent
    assert not grant.called


@pytest.mark.parametrize("name,method,path,body,url,answer", OAUTH_WRITES, ids=WRITE_IDS)
def test_a_user_session_writes_as_public_api_without_a_client(
    respx_mock, name, method, path, body, url, answer
):
    respx_mock.post(USER_TOKEN_URL).mock(
        return_value=Response(200, json={"valid": True, "userId": "u1"})
    )
    write = _mock_write(respx_mock, method, url, answer)

    resp = _send(method, path, body, "user-session-token")

    assert resp.status_code == 200, resp.text
    sent = _sent(write)
    assert sent["actorUserId"] == "u1"
    assert sent["transport"] == "public-api"
    assert "oauthClientId" not in sent


# ── whoami/check reports what the connection can do ─────────────────────


@pytest.mark.parametrize(
    "token_scope,consent,role,can_write",
    [
        (WRITE_SCOPE, WRITE_CONSENT, "MEMBER", True),
        ("mcp:write", ["mcp:write"], "ADMIN", True),  # write alone also reads
        (READ_SCOPE, WRITE_CONSENT, "MEMBER", False),
        (WRITE_SCOPE, READ_CONSENT, "MEMBER", False),
        (WRITE_SCOPE, None, "MEMBER", False),
        (WRITE_SCOPE, WRITE_CONSENT, "VIEWER", False),
    ],
    ids=["granted", "write-only-admin", "read-token", "read-consent", "no-field", "viewer"],
)
def test_the_credential_check_reports_can_write(
    signer, respx_mock, monkeypatch, token_scope, consent, role, can_write
):
    monkeypatch.setattr(settings, "traceroot_public_ui_url", BASE_URL)
    _grant(respx_mock, role=role, consent=consent)
    respx_mock.post(f"{BASE_URL}/api/internal/user-identity").mock(
        return_value=Response(200, json={"valid": True, "name": None, "email": None})
    )

    resp = _send("GET", "/api/v1/public/whoami/check", None, _mint(signer, scope=token_scope))

    assert resp.status_code == 200, resp.text
    assert resp.json()["kind"] == "oauth"
    assert resp.json()["project_id"] == "proj-123"
    assert resp.json()["can_write"] is can_write
