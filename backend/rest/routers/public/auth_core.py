"""Primitives shared by every public-API credential flow.

The result type, the internal-route introspection call, the project-access
answer → result mapping and the JWKS-backed JWT decode. They sit below both
``deps`` (API keys, CLI tokens, session tokens, dispatch) and ``oauth_access``
(assistant-connector tokens) so neither module imports the other's internals.
"""

import logging
from dataclasses import dataclass
from typing import Any, Literal

import httpx
import jwt
from fastapi import HTTPException, status

from rest.routers.public.jwks_cache import JwksCache, JwksUnavailableError
from shared.config import settings

logger = logging.getLogger(__name__)

# The Next app (which mints every JWT verified here and stamps `iat`/`exp`) and
# this backend run on separate hosts with independent clocks. Without leeway,
# even a small forward skew on the mint host makes `iat` look future-dated and
# pyjwt rejects every token with ImmatureSignatureError. One value for every JWT
# class; it extends a token's effective life by at most this much.
CLOCK_SKEW_LEEWAY_SECONDS = 60

# What an access key is allowed to do. Two values rather than a permission
# matrix, and the vocabulary is the control plane's: these are the strings stored
# in ``access_keys.scope`` and reported by ``validate-api-key``, so the two sides
# cannot drift (frontend/ui/src/lib/public-auth.ts).
#
# ``ingest`` is the credential an instrumented application carries. It travels to
# wherever that application runs — into CI, containers and images — so it may
# send telemetry and read, and nothing else. ``admin`` is everything the project
# allows, including managing the project's keys.
ApiKeyScope = Literal["ingest", "admin"]


@dataclass
class AuthResult:
    """Result of public-API authentication.

    The billing fields drive ingestion gating. The identity fields
    (``project_name``/``workspace_name``/``key_name``/``key_hint``) power the
    ``whoami`` endpoint; they are optional because ``validate-api-key`` may not
    return them, and ingestion does not need them.

    ``kind`` discriminates the credential that produced this result: an API key
    (``"api_key"``, the default so every existing construction stays valid), a
    user session or CLI token (``"user"``), or an assistant connector's OAuth
    token (``"oauth"``, project-scoped and read-only). ``user_id``/``role`` are
    populated only for ``user``/``oauth``; they are ``None`` for API-key results.
    ``scope`` is the mirror image: populated only on the API-key path.

    Which fields are meaningful depends on how the result was constructed:

    - **API key** (``kind="api_key"``): ``project_id``/``workspace_id``/
      ``billing_plan``/``ingestion_blocked`` all resolve to the key's real
      project; the identity fields may be set; ``user_id``/``role`` are ``None``.
    - **User or OAuth, project-scoped**: ``project_id``/``workspace_id``/
      ``billing_plan``/``user_id``/``role`` are real; ``ingestion_blocked`` is
      always ``True`` (a user credential must never ingest).
    - **User, account-scoped** (``kind="user"`` from account discovery): only
      ``user_id`` is real. ``project_id``/``workspace_id`` are fabricated empty
      strings and ``billing_plan`` is a fabricated ``"free"`` (an account has no
      single project/workspace/plan); they exist only to satisfy the rate-limit
      keying, which buckets account ops per user.
    """

    project_id: str
    workspace_id: str
    billing_plan: str
    ingestion_blocked: bool
    project_name: str | None = None
    workspace_name: str | None = None
    key_name: str | None = None
    key_hint: str | None = None
    # What the authenticating key may do, as the control plane reported it and
    # ``parse_scope`` narrowed it. Set only on the API-key path: a user
    # credential has no key scope — its authority is its project role — so this
    # stays None rather than being fabricated as the narrow scope, which a scope
    # check would otherwise read as grounds to refuse a signed-in member.
    scope: ApiKeyScope | None = None
    kind: Literal["api_key", "user", "oauth"] = "api_key"
    user_id: str | None = None
    # The person behind ``user_id``, as the access route reported them. Optional:
    # only attribution reads them, so an older control plane leaves them None.
    user_name: str | None = None
    user_email: str | None = None
    # Reserved for the Epic B guardrails layer (role-based authorization); no
    # consumer reads it yet, so a new reader need not hunt for one.
    role: str | None = None
    # Populated only for JWT credentials (from the token's ``sid`` claim); the
    # write-path liveness dependency (require_live_session) keys on it. Stays
    # None for API keys and for session-token credentials, whose introspection
    # already proved the session live.
    session_id: str | None = None


def auth_service_error() -> HTTPException:
    """Return the fail-closed 503 every introspection ambiguity maps to."""
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Authentication service error",
    )


def invalid_token() -> HTTPException:
    """Return the 401 every JWT verification failure maps to."""
    return HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token")


async def post_internal_auth(
    path: str,
    payload: dict,
    *,
    log_label: str,
    invalid_detail: str,
    forbidden_detail: str | None = None,
) -> dict:
    """POST to an internal auth route and return its validated response body.

    Centralises the fail-closed introspection block shared by the user-token
    flows: it performs the httpx POST with the internal secret and maps every
    failure mode to the same controlled status the callers produced inline — a
    network error or any unexpected/malformed 200 becomes 503 (never an uncaught
    500), a 401 becomes 401, and a ``valid: false`` body becomes 401. The raw
    token lives in ``payload`` and is never logged.

    The API-key flow (``authenticate_api_key``) deliberately keeps its own copy
    and does not route through here, so the key path stays byte-identical.

    Args:
        path (str): Internal route path (appended to the UI base URL), e.g.
            ``"/api/internal/validate-user-token"``.
        payload (dict): JSON body to POST (carries the raw token; never logged).
        log_label (str): Human-readable label for error logs (e.g. ``"user token"``).
        invalid_detail (str): Fallback ``detail`` for the ``valid: false`` 401 when
            the response body carries no ``error`` string.
        forbidden_detail (str | None): When set, a 403 from the route is mapped to
            a 403 with this detail (the project-scoped "no access" case). When
            ``None``, a 403 is treated as an unexpected status → 503.

    Returns:
        dict: The parsed ``valid: true`` response body, for the caller to read
            its scope-specific fields from.

    Raises:
        HTTPException: 401 (auth failed / invalid), 403 (``forbidden_detail``
            when provided), or 503 (fail closed) per the mapping above.
    """
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(
                f"{settings.traceroot_ui_url}{path}",
                json=payload,
                headers={"X-Internal-Secret": settings.internal_api_secret},
            )
    except httpx.RequestError as e:
        logger.error(f"Failed to validate {log_label}: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service unavailable",
        ) from e

    if response.status_code == 401:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication failed",
        )

    # A valid token that simply lacks access to this project — instructive, not a 503.
    if forbidden_detail is not None and response.status_code == 403:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=forbidden_detail,
        )

    if response.status_code != 200:
        logger.error(f"Unexpected response from auth service: {response.status_code}")
        raise auth_service_error()

    # A 200 with a malformed body (non-JSON, or a non-object) is an auth-service
    # error, not a client error — surface a controlled 503, never an uncaught 500.
    try:
        data = response.json()
    except ValueError as e:
        logger.error(f"Malformed JSON from auth service: {e}")
        raise auth_service_error() from e

    if not isinstance(data, dict):
        logger.error("Auth service returned a non-object JSON body")
        raise auth_service_error()

    if not data.get("valid"):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=data.get("error", invalid_detail),
        )

    return data


def project_auth_result(
    data: dict,
    project_id: str,
    *,
    kind: Literal["user", "oauth"] = "user",
    user_id: str | None = None,
    session_id: str | None = None,
) -> AuthResult:
    """Turn a project-access answer into the project-scoped result for a person.

    The one reading of the control plane's ``{hasAccess, projectId, workspaceId,
    billingPlan, role, userId?, userName?, userEmail?}`` body, shared by the
    session-token, CLI-token and OAuth flows.

    Args:
        data (dict): The ``valid: true`` body from :func:`post_internal_auth`.
        project_id (str): The project the access route was asked about; named in
            the 403.
        kind (Literal["user", "oauth"]): The credential class of the result.
        user_id (str | None): The verified user id. ``None`` reads it from the
            body (the session-token route reports it).
        session_id (str | None): The CLI token's ``sid`` claim, if any.

    Returns:
        AuthResult: A project-scoped, ingestion-blocked result.

    Raises:
        HTTPException: 403 when the body denies access, 503 (fail closed) when a
            required field is missing or the workspace is empty.
    """
    # Defense-in-depth: a 200 body that explicitly denies access is a contract
    # violation (the route should 403 instead) — never read it as a grant.
    if data.get("hasAccess") is False:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"No access to project '{project_id}'",
        )

    try:
        resolved_project_id = data["projectId"]
        workspace_id = data["workspaceId"]
        billing_plan = data["billingPlan"]
        role = data["role"]
        if user_id is None:
            user_id = data["userId"]
    except KeyError as e:
        logger.error(f"Auth service response missing required field: {e}")
        raise auth_service_error() from e

    # An empty workspaceId would key every such tenant into one shared rate-limit
    # bucket (parity with the API-key path).
    if not workspace_id:
        logger.error("Auth service response has an empty workspaceId")
        raise auth_service_error()

    return AuthResult(
        kind=kind,
        project_id=resolved_project_id,
        workspace_id=workspace_id,
        billing_plan=billing_plan,
        # A user credential must never ingest. Block it defensively even though
        # no route wires user auth to ingest, so the invariant holds regardless
        # of future route wiring.
        ingestion_blocked=True,
        role=role,
        user_id=user_id,
        user_name=data.get("userName"),
        user_email=data.get("userEmail"),
        session_id=session_id,
    )


async def decode_jwks_jwt(
    token: str,
    jwks: JwksCache,
    *,
    issuer: str,
    audience: str | list[str],
    require: list[str],
) -> dict[str, Any]:
    """Verify a JWT signed by the web app's key set and return its claims.

    Pins ``EdDSA`` (rejecting ``alg=none``/HS*/RS* and any algorithm
    confusion), resolves the signing key by ``kid`` from the cached JWKS, and
    validates issuer, audience, expiry and the required claims with
    :data:`CLOCK_SKEW_LEEWAY_SECONDS` of leeway. Claim-specific checks stay with
    each credential's verifier.

    Args:
        token (str): The raw JWT. Never logged.
        jwks (JwksCache): The cache holding the web app's public signing keys.
        issuer (str): The ``iss`` the token must carry.
        audience (str | list[str]): The ``aud`` (or any of them) it must carry.
        require (list[str]): Claims that must be present.

    Returns:
        dict[str, Any]: The verified claims.

    Raises:
        HTTPException: 401 for any verification failure (bad signature, expired,
            wrong issuer/audience, missing claims, unknown/absent/malformed
            ``kid``); 503 (fail closed) if the JWKS cannot be fetched.
    """
    try:
        header = jwt.get_unverified_header(token)
    except jwt.InvalidTokenError:
        raise invalid_token() from None

    # The header is attacker-controlled JSON, so pin the type too: a non-string
    # kid (e.g. a list) would raise inside the JWKS lookup and turn a bad token
    # into a 500 on the public auth path instead of a 401.
    kid = header.get("kid")
    if not kid or not isinstance(kid, str):
        raise invalid_token()

    try:
        signing_key = await jwks.get_signing_key(kid)
    except JwksUnavailableError as e:
        logger.error(f"JWKS unavailable while verifying a token: {e}")
        raise auth_service_error() from e

    # An unknown kid means the token was signed by a key not in our JWKS — an
    # untrusted signer, not an outage.
    if signing_key is None:
        raise invalid_token()

    try:
        return jwt.decode(
            token,
            signing_key.key,
            algorithms=["EdDSA"],
            audience=audience,
            issuer=issuer,
            leeway=CLOCK_SKEW_LEEWAY_SECONDS,
            options={"require": require},
        )
    except jwt.InvalidTokenError:
        raise invalid_token() from None
