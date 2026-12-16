"""Tests for the CLI access-JWT authentication path in public/deps.py.

Covers signature verification (real Ed25519 signing), live-session validation,
account- and project-scope authentication, and the security rejections (alg
pinning, audience/issuer/expiry, unknown kid, auth-service fail-closed). The
session-token and API-key paths are covered by test_auth_deps.py /
test_public_dual_auth.py.
"""

import base64
import json
import time
from types import SimpleNamespace

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException
from httpx import Response
from jwt.algorithms import OKPAlgorithm

from rest.routers.public import deps
from rest.routers.public.deps import (
    _is_jwt,
    authenticate_account_caller,
    authenticate_public_caller,
)
from rest.routers.public.jwks_cache import JwksCache, JwksUnavailableError

BASE_URL = "http://localhost:3000"
JWKS_URL = f"{BASE_URL}/api/auth/jwks"
UPA_URL = f"{BASE_URL}/api/internal/user-project-access"
LIVE_URL = f"{BASE_URL}/api/internal/validate-session-live"
KID = "kid-1"


@pytest.fixture
def signer(respx_mock, monkeypatch):
    """A fresh Ed25519 signer + JWKS mock + a cache pointed at it."""
    priv = Ed25519PrivateKey.generate()
    jwk = OKPAlgorithm.to_jwk(priv.public_key(), as_dict=True)
    jwk.update(kid=KID, alg="EdDSA", use="sig")
    respx_mock.get(JWKS_URL).mock(return_value=Response(200, json={"keys": [jwk]}))
    live = respx_mock.post(LIVE_URL).mock(return_value=Response(200, json={"live": True}))
    cache = JwksCache(JWKS_URL)
    monkeypatch.setattr(deps, "get_jwks_cache", lambda: cache)
    return SimpleNamespace(priv=priv, respx=respx_mock, live=live)


def _mint(
    priv,
    *,
    sub="user-1",
    aud="traceroot-api",
    iss="traceroot",
    exp_delta=900,
    iat_delta=0,
    kid=KID,
    sid="sess-1",
    drop=(),
):
    now = int(time.time())
    # sid mirrors the minting session's row id; verification requires it, so
    # every token here carries one just as the issuer's do.
    payload = {
        "sub": sub,
        "aud": aud,
        "iss": iss,
        "iat": now + iat_delta,
        "exp": now + exp_delta,
        "sid": sid,
    }
    for claim in drop:
        payload.pop(claim, None)
    headers = {"kid": kid} if kid else {}
    return jwt.encode(payload, priv, algorithm="EdDSA", headers=headers)


def _mock_project_access(respx_mock):
    return respx_mock.post(UPA_URL).mock(
        return_value=Response(
            200,
            json={
                "valid": True,
                "hasAccess": True,
                "userId": "user-1",
                "role": "ADMIN",
                "workspaceId": "ws-456",
                "billingPlan": "pro",
                "projectId": "proj-123",
            },
        )
    )


class TestIsJwt:
    def test_discrimination(self):
        assert _is_jwt("a.b.c") is True
        assert _is_jwt("opaque-session-token") is False
        assert _is_jwt("a.b") is False
        # Empty signature (e.g. an alg=none token) is NOT treated as a JWT — it
        # routes to the session-token path, which rejects it as a bad session.
        assert _is_jwt("a.b.") is False


class TestJwtHappyPath:
    async def test_project_scope_resolves_membership(self, signer):
        route = _mock_project_access(signer.respx)
        token = _mint(signer.priv)

        result = await authenticate_public_caller(
            authorization=f"Bearer {token}", project_id="proj-123"
        )

        # The verified sub (not any client-supplied value) is forwarded to the
        # internal route, alongside the requested project.
        assert json.loads(route.calls.last.request.content) == {
            "userId": "user-1",
            "projectId": "proj-123",
        }
        assert result.kind == "user"
        assert result.user_id == "user-1"
        assert result.role == "ADMIN"
        assert result.workspace_id == "ws-456"
        assert result.billing_plan == "pro"
        assert result.project_id == "proj-123"
        assert result.ingestion_blocked is True

    async def test_account_scope_checks_live_session(self, signer):
        token = _mint(signer.priv)

        result = await authenticate_account_caller(authorization=f"Bearer {token}")

        assert result.kind == "user"
        assert result.user_id == "user-1"
        assert result.project_id == ""
        assert result.workspace_id == ""
        assert result.ingestion_blocked is True
        assert signer.live.call_count == 1
        assert json.loads(signer.live.calls.last.request.content) == {
            "sessionId": "sess-1",
            "userId": "user-1",
        }

    async def test_project_scope_no_access_is_403(self, signer):
        signer.respx.post(UPA_URL).mock(return_value=Response(403, json={"hasAccess": False}))
        token = _mint(signer.priv)

        with pytest.raises(HTTPException) as exc:
            await authenticate_public_caller(authorization=f"Bearer {token}", project_id="proj-123")
        assert exc.value.status_code == 403

    async def test_project_scope_200_hasaccess_false_is_403(self, signer):
        # Defense-in-depth: a 200 body that explicitly denies access must 403,
        # never be read as a grant (guards against internal-route contract drift).
        signer.respx.post(UPA_URL).mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "hasAccess": False,
                    "userId": "user-1",
                    "role": "ADMIN",
                    "workspaceId": "ws-456",
                    "billingPlan": "pro",
                    "projectId": "proj-123",
                },
            )
        )
        with pytest.raises(HTTPException) as exc:
            await authenticate_public_caller(
                authorization=f"Bearer {_mint(signer.priv)}", project_id="proj-123"
            )
        assert exc.value.status_code == 403


class TestJwtSessionRevocation:
    @pytest.mark.parametrize("project_id", [None, "proj-123"])
    async def test_same_token_is_rejected_after_session_revocation(self, signer, project_id):
        token = _mint(signer.priv)
        authorization = f"Bearer {token}"
        if project_id is None:
            caller = authenticate_account_caller
            kwargs = {"authorization": authorization}
        else:
            _mock_project_access(signer.respx)
            caller = authenticate_public_caller
            kwargs = {"authorization": authorization, "project_id": project_id}

        assert (await caller(**kwargs)).user_id == "user-1"
        assert signer.live.call_count == 1
        assert json.loads(signer.live.calls.last.request.content) == {
            "sessionId": "sess-1",
            "userId": "user-1",
        }

        signer.live.mock(return_value=Response(200, json={"live": False}))

        with pytest.raises(HTTPException) as exc:
            await caller(**kwargs)

        assert exc.value.status_code == 401
        assert exc.value.detail == "Session revoked or expired"
        assert signer.live.call_count == 2

    async def test_session_lookup_network_error_fails_closed(self, signer):
        signer.live.mock(side_effect=httpx.ConnectError("Connection refused"))

        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {_mint(signer.priv)}")

        assert exc.value.status_code == 503
        assert signer.live.call_count == 1

    @pytest.mark.parametrize(
        "response",
        [
            Response(500, json={"error": "database unavailable"}),
            Response(200, content=b"<html>not json</html>"),
            Response(200, json=["not", "a", "dict"]),
            Response(200, json={}),
            Response(200, json={"live": "yes"}),
        ],
    )
    async def test_invalid_session_lookup_response_fails_closed(self, signer, response):
        signer.live.mock(return_value=response)

        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {_mint(signer.priv)}")

        assert exc.value.status_code == 503
        assert signer.live.call_count == 1


class TestJwtRejections:
    @pytest.mark.parametrize(
        "claims",
        [{"sid": None}, {"sid": 123}, {"sid": ""}, {}],
    )
    async def test_missing_or_malformed_sid_rejected(self, signer, claims):
        token = _mint(signer.priv, drop=("sid",))
        if "sid" in claims:
            token = _mint(signer.priv, sid=claims["sid"])

        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")

        assert exc.value.status_code == 401
        assert signer.live.call_count == 0

    async def test_hs256_alg_confusion_rejected(self, signer):
        # A token signed HS256 (the classic public-key-as-HMAC-secret attack)
        # must be rejected by the EdDSA pin, before any key is applied.
        now = int(time.time())
        token = jwt.encode(
            {"sub": "user-1", "aud": "traceroot-api", "iss": "traceroot", "exp": now + 900},
            "attacker-secret",
            algorithm="HS256",
            headers={"kid": KID},
        )
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_attacker_key_with_trusted_kid_rejected(self, signer):
        # A token signed by an attacker's OWN Ed25519 key but carrying our
        # trusted kid must fail signature verification against the real JWKS
        # public key — the core guarantee of offline verification.
        attacker = Ed25519PrivateKey.generate()
        token = _mint(attacker)
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401
        assert signer.live.call_count == 0

    async def test_wrong_audience_rejected(self, signer):
        token = _mint(signer.priv, aud="some-other-api")
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_wrong_issuer_rejected(self, signer):
        token = _mint(signer.priv, iss="evil")
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_expired_rejected(self, signer):
        # Beyond the clock-skew leeway (60s) so this is unambiguously expired,
        # not merely within the tolerated skew window.
        token = _mint(signer.priv, exp_delta=-120)
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_missing_sub_rejected(self, signer):
        token = _mint(signer.priv, drop=("sub",))
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_unknown_kid_rejected(self, signer):
        token = _mint(signer.priv, kid="not-our-kid")
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_no_kid_rejected(self, signer):
        token = _mint(signer.priv, kid=None)
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_non_string_kid_rejected(self, signer):
        # The header is attacker-controlled JSON, and jwt.encode refuses to mint
        # a non-string kid — so hand-craft the token the way an attacker would.
        # A list kid must be a clean 401, never a TypeError-turned-500 from the
        # JWKS lookup (pyjwt's header parse rejects it today; the explicit type
        # guard in _verify_access_jwt keeps that true if pyjwt's behavior moves).
        def b64(part: dict) -> str:
            return base64.urlsafe_b64encode(json.dumps(part).encode()).rstrip(b"=").decode()

        token = b64({"alg": "EdDSA", "kid": ["kid-1"]}) + "." + b64({"sub": "user-1"}) + ".AAAA"
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_forward_clock_skew_within_leeway_is_accepted(self, signer):
        # The mint host stamps iat from its own clock; if it runs ahead of this
        # backend, iat is future-dated and pyjwt rejects with ImmatureSignature
        # at leeway 0. A token issued 30s in the "future" must still verify
        # when the minting session remains live.
        token = _mint(signer.priv, iat_delta=30)
        result = await authenticate_account_caller(authorization=f"Bearer {token}")
        assert result.user_id == "user-1"

    async def test_expiry_within_leeway_is_accepted(self, signer):
        # The other half of the same leeway: a token expired 30s ago (backend
        # clock ahead of the mint host) is still within the 60s tolerance.
        token = _mint(signer.priv, exp_delta=-30)
        result = await authenticate_account_caller(authorization=f"Bearer {token}")
        assert result.user_id == "user-1"

    async def test_non_string_kid_guard_holds_without_pyjwt(self, signer, monkeypatch):
        # Pin OUR guard, not pyjwt's: bypass pyjwt's header validation so the
        # isinstance check is the only thing standing between a list kid and the
        # JWKS lookup. Deleting the guard must fail this test.
        monkeypatch.setattr(
            jwt, "get_unverified_header", lambda _token: {"alg": "EdDSA", "kid": ["kid-1"]}
        )
        token = _mint(signer.priv)
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_jwks_unavailable_fails_closed(self, signer, monkeypatch):
        class _Down:
            async def get_signing_key(self, kid):
                raise JwksUnavailableError("down")

        monkeypatch.setattr(deps, "get_jwks_cache", lambda: _Down())
        token = _mint(signer.priv)

        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 503

    async def test_missing_exp_rejected(self, signer):
        # The require=["exp", "sub"] guard rejects a token with no expiry, before
        # any anonymous/forever-valid token can be accepted.
        token = _mint(signer.priv, drop=("exp",))
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_empty_sub_rejected(self, signer):
        # An empty-string sub passes the require-presence check but is not a usable
        # identity: the `if not sub` guard rejects it.
        token = _mint(signer.priv, sub="")
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_non_string_sub_rejected(self, signer):
        # A non-string sub (the `not isinstance(sub, str)` guard) is likewise rejected.
        token = _mint(signer.priv, sub=123)
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization=f"Bearer {token}")
        assert exc.value.status_code == 401

    async def test_unparseable_jwt_shaped_token(self):
        # "a.b.c" is JWT-shaped (three non-empty segments) so it reaches
        # _verify_access_jwt, whose get_unverified_header raises before any JWKS
        # lookup — a 401, never an uncaught crash. No signer/JWKS needed.
        with pytest.raises(HTTPException) as exc:
            await authenticate_account_caller(authorization="Bearer a.b.c")
        assert exc.value.status_code == 401

    async def test_jwt_project_empty_workspace_fails_closed(self, signer):
        # A verified JWT whose user-project-access 200 carries an empty workspaceId
        # would collapse tenants into one rate-limit bucket → fail closed (503).
        signer.respx.post(UPA_URL).mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "hasAccess": True,
                    "userId": "user-1",
                    "role": "ADMIN",
                    "billingPlan": "pro",
                    "projectId": "proj-123",
                    "workspaceId": "",
                },
            )
        )
        with pytest.raises(HTTPException) as exc:
            await authenticate_public_caller(
                authorization=f"Bearer {_mint(signer.priv)}", project_id="proj-123"
            )
        assert exc.value.status_code == 503
        assert exc.value.detail == "Authentication service error"

    async def test_jwt_project_missing_fields_fails_closed(self, signer):
        # Same path, but the 200 omits required project fields (workspaceId/role/…)
        # → malformed introspection → fail closed (503), never an uncaught 500.
        signer.respx.post(UPA_URL).mock(
            return_value=Response(
                200,
                json={
                    "valid": True,
                    "hasAccess": True,
                    "userId": "user-1",
                    "projectId": "proj-123",
                },
            )
        )
        with pytest.raises(HTTPException) as exc:
            await authenticate_public_caller(
                authorization=f"Bearer {_mint(signer.priv)}", project_id="proj-123"
            )
        assert exc.value.status_code == 503
        assert exc.value.detail == "Authentication service error"


class TestJwtWithoutProject:
    """A project-scoped read without project_id checks the JWT before asking for one."""

    async def test_valid_token_is_told_to_pick_a_project(self, signer):
        route = _mock_project_access(signer.respx)
        with pytest.raises(HTTPException) as e:
            await authenticate_public_caller(
                authorization=f"Bearer {_mint(signer.priv)}", project_id=None
            )
        assert e.value.status_code == 400
        assert "list_projects" in e.value.detail
        # Session liveness is still checked, but project membership is not.
        assert signer.live.call_count == 1
        assert route.call_count == 0

    async def test_revoked_session_is_401_before_asking_for_a_project(self, signer):
        signer.live.mock(return_value=Response(200, json={"live": False}))

        with pytest.raises(HTTPException) as exc:
            await authenticate_public_caller(
                authorization=f"Bearer {_mint(signer.priv)}", project_id=None
            )

        assert exc.value.status_code == 401
        assert exc.value.detail == "Session revoked or expired"
        assert signer.live.call_count == 1

    async def test_token_from_an_unknown_signer_is_401(self, signer):
        with pytest.raises(HTTPException) as e:
            await authenticate_public_caller(
                authorization=f"Bearer {_mint(Ed25519PrivateKey.generate())}", project_id=None
            )
        assert e.value.status_code == 401

    async def test_expired_token_is_401(self, signer):
        with pytest.raises(HTTPException) as e:
            await authenticate_public_caller(
                authorization=f"Bearer {_mint(signer.priv, exp_delta=-600)}", project_id=None
            )
        assert e.value.status_code == 401
