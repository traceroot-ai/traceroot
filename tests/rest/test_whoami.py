"""Unit tests for the public whoami endpoint (GET /api/v1/public/whoami)."""

import json
from typing import get_args, get_type_hints

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from httpx import Response

from rest.main import app
from rest.routers.public.deps import (
    AuthResult,
    authenticate_api_key,
    authenticate_public_caller,
)
from rest.routers.public.key_scope import ApiKeyScope
from rest.schemas.public import WhoamiResponse

BASE_URL = "http://localhost:3000"

# A user credential's project-access answer from the control plane.
USER_ACCESS = {
    "valid": True,
    "userId": "user-1",
    "role": "MEMBER",
    "workspaceId": "ws-456",
    "billingPlan": "pro",
    "projectId": "proj-123",
}


def make_identity_auth(scope=None) -> AuthResult:
    """An AuthResult carrying the resolved identity fields whoami surfaces."""
    return AuthResult(
        project_id="proj-123",
        workspace_id="ws-456",
        billing_plan="pro",
        ingestion_blocked=False,
        project_name="My Project",
        workspace_name="My Workspace",
        key_name="CI key",
        key_hint="tr_ab…yz",
        scope=scope,
    )


class TestWhoami:
    def test_valid_key_returns_identity(self):
        """A valid key resolves to project/workspace identity + hosts."""
        app.dependency_overrides[authenticate_api_key] = lambda: make_identity_auth()
        client = TestClient(app)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr_secrettoken"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["project_id"] == "proj-123"
        assert data["project_name"] == "My Project"
        assert data["workspace_id"] == "ws-456"
        assert data["workspace_name"] == "My Workspace"
        assert data["key_name"] == "CI key"
        assert data["key_hint"] == "tr_ab…yz"

    @pytest.mark.parametrize("scope", ["read", "ingest", "admin"])
    def test_reports_the_keys_scope(self, scope):
        """A key holder can ask what their key is allowed to do."""
        app.dependency_overrides[authenticate_api_key] = lambda: make_identity_auth(scope)
        client = TestClient(app)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr_secrettoken"},
        )
        assert resp.status_code == 200
        assert resp.json()["key_scope"] == scope

    def test_a_key_predating_scoping_reports_the_scope_it_is_treated_as(self):
        """A key from before scoping existed answers with what it actually gets.

        Such a key was backfilled to ``admin`` by the migration that added the
        column, so that is what it is treated as and that is what it reports —
        not a guess, and not an omission the caller has to interpret.
        """
        app.dependency_overrides[authenticate_api_key] = lambda: make_identity_auth("admin")
        client = TestClient(app)
        data = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr_secrettoken"},
        ).json()
        assert data["key_scope"] == "admin"

    def test_the_scope_is_present_even_when_the_credential_carries_none(self):
        """The field is never absent and never null, whatever reached the route.

        A credential resolved without a scope — an older control plane, which
        reports no such field — must still produce a well-formed response. It
        reports the narrow scope, which is what enforcement would decide for it,
        so the answer a holder gets and the answer a route gives cannot differ.
        """
        app.dependency_overrides[authenticate_api_key] = lambda: make_identity_auth(None)
        client = TestClient(app)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr_secrettoken"},
        )
        assert resp.status_code == 200
        assert resp.json()["key_scope"] == "ingest"

    @respx.mock
    def test_scope_survives_the_whole_authentication_path(self):
        """End to end: what the control plane reports is what whoami answers.

        The tests above override the credential, so they would still pass if the
        scope never came off the validate response. This one goes through
        ``authenticate_api_key`` for real against a mocked control plane.
        """
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": "proj-123",
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                    "scope": "admin",
                },
            )
        )
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr-key"},
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["key_scope"] == "admin"

    @respx.mock
    def test_an_older_control_plane_still_yields_a_well_formed_response(self):
        """A validate response with no scope field is not an error for this route.

        This is the deployment where the control plane predates the field. A
        current client must keep working against it, so the response is complete
        and the scope reads as the narrow one.
        """
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": "proj-123",
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                },
            )
        )
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr-key"},
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["key_scope"] == "ingest"

    def test_reporting_the_scope_needs_no_extra_permission(self):
        """No new credential and no new route: the same key, the same endpoint.

        A key reads its own scope. If this ever required more than the key that
        whoami already accepts, a holder could not ask the question the field
        exists to answer.
        """
        app.dependency_overrides[authenticate_api_key] = lambda: make_identity_auth("ingest")
        client = TestClient(app)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr_secrettoken"},
        )
        assert resp.status_code == 200
        assert resp.json()["key_scope"] == "ingest"

    def test_names_hint_and_ui_base_url_present(self):
        """whoami must surface human-readable names, the key hint, and ui_base_url."""
        app.dependency_overrides[authenticate_api_key] = lambda: make_identity_auth()
        client = TestClient(app)
        data = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr_secrettoken"},
        ).json()
        for field in (
            "project_name",
            "workspace_name",
            "key_hint",
            "key_scope",
            "ui_base_url",
            "host",
        ):
            assert field in data
        assert data["ui_base_url"]  # non-empty

    def test_ui_links_use_public_setting(self, monkeypatch):
        """UI links use the configured public host and preserve its path prefix."""
        from shared.config import settings

        monkeypatch.setattr(settings, "traceroot_ui_url", "http://web:3000")
        monkeypatch.setattr(
            settings, "traceroot_public_ui_url", "https://ui.example.test/traceroot/"
        )
        app.dependency_overrides[authenticate_api_key] = lambda: make_identity_auth()
        client = TestClient(app)
        data = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr_secrettoken"},
        ).json()
        assert data["ui_base_url"] == "https://ui.example.test/traceroot"
        assert (
            data["integrations_url"]
            == "https://ui.example.test/traceroot/workspaces/ws-456/settings/integrations"
        )

    def test_does_not_return_full_token(self):
        """The full API token must never appear in the response."""
        app.dependency_overrides[authenticate_api_key] = lambda: make_identity_auth()
        client = TestClient(app)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr_secrettoken"},
        )
        assert resp.status_code == 200
        body = resp.text
        assert "tr_secrettoken" not in body
        assert "Bearer" not in body

    def test_missing_auth_header_returns_401(self):
        """No Authorization header is rejected at the HTTP layer before any auth call."""
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.get("/api/v1/public/whoami")
        assert resp.status_code == 401

    @respx.mock
    def test_invalid_key_returns_401(self):
        """An invalid key (validate-api-key says invalid) yields 401."""
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(200, json={"valid": False, "error": "Invalid API key"})
        )
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer bad-key"},
        )
        assert resp.status_code == 401

    @respx.mock
    def test_auth_service_unavailable_returns_503(self):
        """If the auth service is unreachable, whoami returns 503."""
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            side_effect=httpx.ConnectError("Connection refused")
        )
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer some-key"},
        )
        assert resp.status_code == 503


def test_whoami_route_is_registered_with_the_limiter():
    """whoami shares the per-workspace `read` budget — it must be wired in.

    Importing ``rest.main`` registers the decorated endpoint on the module-level
    limiter regardless of whether enforcement is enabled in this env.
    """
    from rest.rate_limit import limiter

    assert "rest.routers.public.whoami.whoami" in limiter._dynamic_route_limits


def test_whoami_success_returns_200_with_headers_when_limiter_enabled(monkeypatch):
    """With the limiter enabled (cloud), a successful whoami must still 200 and
    carry X-RateLimit-* headers — i.e. the route declares the ``response`` param
    slowapi needs for header injection (missing it 500s every call).
    """
    import rest.rate_limit as rate_limit
    from rest.routers.public.deps import authenticate_api_key

    monkeypatch.setattr(rate_limit.limiter, "enabled", True)
    app.dependency_overrides[authenticate_api_key] = make_identity_auth
    try:
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.get("/api/v1/public/whoami", headers={"Authorization": "Bearer x"})
        assert resp.status_code == 200, resp.text
        assert "X-RateLimit-Limit" in resp.headers
    finally:
        app.dependency_overrides.clear()


def test_reported_scopes_are_the_auth_layers_scopes():
    """The response's scope values must be the ones the auth layer resolves.

    ``WhoamiResponse`` spells the two values out rather than importing
    ``ApiKeyScope``, to keep the schemas module from reaching into a router. That
    is only safe while the two cannot disagree, which is what this asserts.
    """
    reported = get_args(get_type_hints(WhoamiResponse)["key_scope"])
    assert reported == get_args(ApiKeyScope)


class TestCredentialCheck:
    """GET /api/v1/public/whoami/check: the MCP server's credential probe."""

    PATH = "/api/v1/public/whoami/check"

    @pytest.fixture(autouse=True)
    def _public_ui_url(self, monkeypatch):
        from shared.config import settings

        monkeypatch.setattr(settings, "traceroot_public_ui_url", "http://localhost:3000")

    @respx.mock
    def test_an_api_key_is_accepted_with_its_project_and_name(self):
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": "proj-123",
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                    "keyName": "CI key",
                    "projectName": "Checkout agent",
                },
            )
        )
        resp = TestClient(app).get(self.PATH, headers={"Authorization": "Bearer tr-key"})
        assert resp.status_code == 200
        assert resp.json() == {
            "kind": "api_key",
            "project_id": "proj-123",
            "project_name": "Checkout agent",
            "project_url": "http://localhost:3000/projects/proj-123/home",
            "identity": {"user_id": None, "name": None, "email": None, "api_key_name": "CI key"},
        }

    @respx.mock
    def test_an_api_key_answer_without_a_key_name_is_accepted(self):
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": "proj-123",
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                },
            )
        )
        resp = TestClient(app).get(self.PATH, headers={"Authorization": "Bearer tr-key"})
        assert resp.status_code == 200
        assert resp.json()["identity"]["api_key_name"] is None
        assert resp.json()["project_name"] is None

    @respx.mock
    def test_a_user_session_reports_the_person(self):
        respx.post(f"{BASE_URL}/api/internal/validate-user-token").mock(
            return_value=Response(200, json=USER_ACCESS)
        )
        identity = respx.post(f"{BASE_URL}/api/internal/user-identity").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "name": "Ada",
                    "email": "ada@example.com",
                    "projectName": "Checkout agent",
                },
            )
        )
        resp = TestClient(app).get(
            self.PATH,
            params={"project_id": "proj-123"},
            headers={"Authorization": "Bearer session-token"},
        )
        assert resp.status_code == 200
        assert resp.json() == {
            "kind": "user",
            "project_id": "proj-123",
            "project_name": "Checkout agent",
            "project_url": "http://localhost:3000/projects/proj-123/home",
            "identity": {
                "user_id": "user-1",
                "name": "Ada",
                "email": "ada@example.com",
                "api_key_name": None,
            },
        }
        assert json.loads(identity.calls.last.request.content) == {
            "userId": "user-1",
            "projectId": "proj-123",
        }

    @respx.mock
    def test_an_api_key_needs_no_person_lookup(self):
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": "proj-123",
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                },
            )
        )
        identity = respx.post(f"{BASE_URL}/api/internal/user-identity")
        resp = TestClient(app).get(self.PATH, headers={"Authorization": "Bearer tr-key"})
        assert resp.status_code == 200
        assert not identity.called

    @respx.mock
    @pytest.mark.parametrize("status,expected", [(401, 401), (500, 503)])
    def test_a_person_lookup_that_fails_refuses_the_check(self, status, expected):
        respx.post(f"{BASE_URL}/api/internal/validate-user-token").mock(
            return_value=Response(200, json=USER_ACCESS)
        )
        respx.post(f"{BASE_URL}/api/internal/user-identity").mock(
            return_value=Response(status, json={"valid": False})
        )
        resp = TestClient(app).get(
            self.PATH,
            params={"project_id": "proj-123"},
            headers={"Authorization": "Bearer session-token"},
        )
        assert resp.status_code == expected

    @respx.mock
    def test_an_oauth_token_reports_its_kind_and_person(self):
        app.dependency_overrides[authenticate_public_caller] = lambda: AuthResult(
            kind="oauth",
            project_id="proj-123",
            workspace_id="ws-456",
            billing_plan="pro",
            ingestion_blocked=True,
            user_id="user-1",
        )
        respx.post(f"{BASE_URL}/api/internal/user-identity").mock(
            return_value=Response(
                200, json={"valid": True, "name": None, "email": "ada@example.com"}
            )
        )
        resp = TestClient(app).get(self.PATH, headers={"Authorization": "Bearer x"})
        assert resp.status_code == 200
        assert resp.json() == {
            "kind": "oauth",
            "project_id": "proj-123",
            "project_name": None,
            "project_url": "http://localhost:3000/projects/proj-123/home",
            "identity": {
                "user_id": "user-1",
                "name": None,
                "email": "ada@example.com",
                "api_key_name": None,
            },
        }

    @respx.mock
    def test_a_refused_credential_is_401(self):
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(401, json={"valid": False})
        )
        resp = TestClient(app).get(self.PATH, headers={"Authorization": "Bearer tr-revoked"})
        assert resp.status_code == 401

    @respx.mock
    def test_the_project_link_uses_the_public_ui_url(self, monkeypatch):
        from shared.config import settings

        monkeypatch.setattr(settings, "traceroot_public_ui_url", "https://app.example.com/")
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": "proj/1",
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                },
            )
        )
        resp = TestClient(app).get(self.PATH, headers={"Authorization": "Bearer tr-key"})
        assert resp.json()["project_url"] == "https://app.example.com/projects/proj%2F1/home"

    @respx.mock
    def test_wrong_typed_user_identity_fields_return_503(self):
        app.dependency_overrides[authenticate_public_caller] = lambda: AuthResult(
            kind="user",
            project_id="proj-123",
            workspace_id="ws-456",
            billing_plan="pro",
            ingestion_blocked=True,
            role="MEMBER",
            user_id="user-1",
        )
        try:
            respx.post(f"{BASE_URL}/api/internal/user-identity").mock(
                return_value=Response(200, json={"valid": True, "name": 123})
            )
            resp = TestClient(app, raise_server_exceptions=False).get(
                self.PATH,
                headers={"Authorization": "Bearer session-tok"},
            )
            assert resp.status_code == 503
        finally:
            app.dependency_overrides.pop(authenticate_public_caller, None)

    @respx.mock
    def test_non_string_error_from_user_identity_falls_back_to_invalid_detail(self):
        app.dependency_overrides[authenticate_public_caller] = lambda: AuthResult(
            kind="user",
            project_id="proj-123",
            workspace_id="ws-456",
            billing_plan="pro",
            ingestion_blocked=True,
            role="MEMBER",
            user_id="user-1",
        )
        try:
            respx.post(f"{BASE_URL}/api/internal/user-identity").mock(
                return_value=Response(200, json={"valid": False, "error": {"code": "BAD"}})
            )
            resp = TestClient(app, raise_server_exceptions=False).get(
                self.PATH,
                headers={"Authorization": "Bearer session-tok"},
            )
            assert resp.status_code == 401
            assert resp.json() == {"detail": "Invalid token"}
        finally:
            app.dependency_overrides.pop(authenticate_public_caller, None)

    @respx.mock
    def test_blank_error_from_user_identity_falls_back_to_invalid_detail(self):
        app.dependency_overrides[authenticate_public_caller] = lambda: AuthResult(
            kind="user",
            project_id="proj-123",
            workspace_id="ws-456",
            billing_plan="pro",
            ingestion_blocked=True,
            role="MEMBER",
            user_id="user-1",
        )
        try:
            respx.post(f"{BASE_URL}/api/internal/user-identity").mock(
                return_value=Response(200, json={"valid": False, "error": "   "})
            )
            resp = TestClient(app, raise_server_exceptions=False).get(
                self.PATH,
                headers={"Authorization": "Bearer session-tok"},
            )
            assert resp.status_code == 401
            assert resp.json() == {"detail": "Invalid token"}
        finally:
            app.dependency_overrides.pop(authenticate_public_caller, None)

    @respx.mock
    def test_wrong_typed_whoami_identity_field_returns_503(self):
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": "proj-123",
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                    "keyName": 123,
                },
            )
        )
        resp = TestClient(app, raise_server_exceptions=False).get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr-key"},
        )
        assert resp.status_code == 503

    @respx.mock
    def test_wrong_typed_workspace_id_in_whoami_returns_503(self):
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": "proj-123",
                    "workspaceId": 123,
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                },
            )
        )
        resp = TestClient(app, raise_server_exceptions=False).get(
            "/api/v1/public/whoami",
            headers={"Authorization": "Bearer tr-key"},
        )
        assert resp.status_code == 503

    @respx.mock
    def test_wrong_typed_project_id_in_credential_check_returns_503(self):
        respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "projectId": 123,
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "ingestionBlocked": False,
                },
            )
        )
        resp = TestClient(app, raise_server_exceptions=False).get(
            self.PATH,
            headers={"Authorization": "Bearer tr-key"},
        )
        assert resp.status_code == 503


@pytest.mark.parametrize(
    "override",
    [
        {"projectId": ""},
        {"projectId": "   "},
        {"projectId": 123},
        {"workspaceId": ""},
        {"workspaceId": "   "},
        {"workspaceId": 123},
        {"billingPlan": ""},
        {"billingPlan": "   "},
        {"billingPlan": 123},
        {"role": ""},
        {"role": "   "},
        {"role": 123},
        {"userId": ""},
        {"userId": "   "},
        {"userId": 123},
    ],
)
def test_project_auth_result_rejects_non_string_or_empty_required_fields(override):
    from fastapi import HTTPException

    from rest.routers.public.auth_core import project_auth_result

    payload = dict(USER_ACCESS)
    payload.update(override)
    with pytest.raises(HTTPException) as exc:
        project_auth_result(payload, "proj-123")
    assert exc.value.status_code == 503
