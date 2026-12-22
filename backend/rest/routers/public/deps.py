"""Shared authentication dependencies for the public API.

Stamped annotations (``KeyStampedAuth``, ``DualStampedAuth``, ``AccountStampedAuth``,
``ProjectWriteAuth``) authenticate the caller, enforce key/OAuth scopes, and stamp
rate-limit identity onto ``request.state``. Routes needing ``admin`` key scope
additionally depend on ``require_admin_key_scope``.
"""

import hashlib
import logging
from typing import Annotated, Literal

import httpx
from fastapi import Depends, Header, HTTPException, Query, Request, status

from rest.rate_limit import clear_request_rate_limit_exempt, set_rate_limit_identity
from rest.routers.public.auth_core import (
    AuthResult,
    auth_service_error,
    decode_jwks_jwt,
    invalid_token,
    post_internal_auth,
    project_auth_result,
)
from rest.routers.public.jwks_cache import get_jwks_cache
from rest.routers.public.key_scope import (
    ACCEPTED_SCOPES,
    enforce_key_scope,
    parse_scope,
    require_scope,
)
from rest.routers.public.oauth_access import (
    authenticate_oauth_token,
    is_oauth_token,
    refuse_oauth_token,
    require_oauth_read_only,
    require_oauth_write,
)
from shared.config import settings

logger = logging.getLogger(__name__)

# Must match frontend/ui/src/app/api/cli/token/route.ts.
_ACCESS_TOKEN_ISSUER = "traceroot"
_ACCESS_TOKEN_AUDIENCE = "traceroot-api"

BearerKind = Literal["api_key", "oauth", "cli_jwt", "session"]

# Writes are rate-limited per person: every write credential is stamped with no
# workspace and this plan, so a user's CLI and their assistants share one bucket
# (see _PLAN_LIMITS_WRITE in shared.config).
_ACCOUNT_BILLING_PLAN = "free"


def _is_api_key_token(token: str) -> bool:
    """Return whether a bearer token is API-key-shaped (``tr-`` prefix, case-insensitive)."""
    return token.strip().lower().startswith("tr-")


def _is_jwt(token: str) -> bool:
    """Return whether a bearer token has three non-empty dot-separated JWT segments."""
    parts = token.split(".")
    return len(parts) == 3 and all(parts)


def _classify_bearer(token: str) -> BearerKind:
    """Classify a bearer token for routing; API-key check runs first so keys stay hashed."""
    if _is_api_key_token(token):
        return "api_key"
    if not _is_jwt(token):
        return "session"
    return "oauth" if is_oauth_token(token) else "cli_jwt"


def _bearer_token(authorization: str | None, placeholder: str = "<token>") -> str:
    """Extract the token from an ``Authorization: Bearer <token>`` header."""
    if not authorization:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Authorization header",
        )

    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Invalid Authorization header format. Expected: Bearer {placeholder}",
        )
    return parts[1]


def _nonempty_bearer_token(authorization: str | None) -> str:
    """Extract a non-blank bearer token, rejecting whitespace-only tokens with 401."""
    token = _bearer_token(authorization)
    if not token.strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid Authorization header. Expected: Bearer <token>",
        )
    return token


async def _verify_access_jwt(token: str) -> str:
    """Verify a CLI access JWT and confirm its minting session is still live."""
    claims = await decode_jwks_jwt(
        token,
        get_jwks_cache(),
        issuer=_ACCESS_TOKEN_ISSUER,
        audience=_ACCESS_TOKEN_AUDIENCE,
        require=["exp", "sub"],
    )

    sub = claims.get("sub")
    if not sub or not isinstance(sub, str):
        raise invalid_token()

    sid = claims.get("sid")
    if not isinstance(sid, str) or not sid:
        raise invalid_token()
    if not await _check_session_live(sid, sub):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session revoked or expired",
        )
    return sub


async def authenticate_api_key(
    authorization: Annotated[str | None, Header()] = None,
) -> AuthResult:
    """Authenticate an API key via ``/api/internal/validate-api-key`` (hashed locally)."""
    api_key = _bearer_token(authorization, "<api_key>")
    if _classify_bearer(api_key) == "oauth":
        await refuse_oauth_token(
            api_key, "This endpoint takes an API key, not an OAuth token", get_jwks_cache()
        )
    return await _validate_api_key(api_key)


async def _validate_api_key(api_key: str) -> AuthResult:
    """Validate a raw API key by SHA-256 hash against the control plane."""
    # SHA256 is appropriate for API keys (high-entropy random UUIDs, not user passwords).
    # codeql[py/weak-sensitive-data-hashing]
    key_hash = hashlib.sha256(api_key.encode()).hexdigest()

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(
                f"{settings.traceroot_ui_url}/api/internal/validate-api-key",
                json={"keyHash": key_hash, "acceptsScopes": list(ACCEPTED_SCOPES)},
                headers={"X-Internal-Secret": settings.internal_api_secret},
            )
    except httpx.RequestError as e:
        logger.error(f"Failed to validate API key: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service unavailable",
        ) from e

    if response.status_code == 401:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication failed",
        )

    if response.status_code != 200:
        logger.error(f"Unexpected response from auth service: {response.status_code}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        )

    try:
        data = response.json()
    except ValueError as e:
        logger.error(f"Malformed JSON from auth service: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        ) from e

    if not isinstance(data, dict):
        logger.error("Auth service returned a non-object JSON body")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        )

    if not data.get("valid"):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=data.get("error", "Invalid API key"),
        )

    try:
        project_id = data["projectId"]
        workspace_id = data["workspaceId"]
        billing_plan = data["billingPlan"]
        ingestion_blocked = data["ingestionBlocked"]
    except KeyError as e:
        logger.error(f"Auth service response missing required field: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        ) from e

    if not workspace_id:
        logger.error("Auth service response has an empty workspaceId")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        )

    # Fail closed so a non-boolean never silently bypasses billing limits.
    if not isinstance(ingestion_blocked, bool):
        logger.error("Auth service returned a non-boolean ingestionBlocked")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        )

    return AuthResult(
        kind="api_key",
        project_id=project_id,
        workspace_id=workspace_id,
        billing_plan=billing_plan,
        ingestion_blocked=ingestion_blocked,
        project_name=data.get("projectName"),
        workspace_name=data.get("workspaceName"),
        key_name=data.get("keyName"),
        key_hint=data.get("keyHint"),
        scope=parse_scope(data.get("scope")),
    )


KeyAuth = Annotated[AuthResult, Depends(authenticate_api_key)]


async def authenticate_and_stamp_identity(request: Request, auth: KeyAuth) -> AuthResult:
    """Enforce key scope floor and stamp workspace/plan rate-limit identity."""
    enforce_key_scope(request, auth)
    clear_request_rate_limit_exempt()
    set_rate_limit_identity(request, auth.workspace_id, auth.billing_plan)
    return auth


KeyStampedAuth = Annotated[AuthResult, Depends(authenticate_and_stamp_identity)]


async def authenticate_user_token(token: str, project_id: str) -> AuthResult:
    """Authenticate a user session token for ``project_id``."""
    data = await post_internal_auth(
        "/api/internal/validate-user-token",
        {"token": token, "projectId": project_id},
        log_label="user token",
        invalid_detail="Invalid token",
        forbidden_detail=f"No access to project '{project_id}'",
    )
    return project_auth_result(data, project_id)


async def authenticate_user_jwt(token: str, project_id: str) -> AuthResult:
    """Authenticate a CLI access JWT for ``project_id``."""
    user_id = await _verify_access_jwt(token)

    data = await post_internal_auth(
        "/api/internal/user-project-access",
        {"userId": user_id, "projectId": project_id},
        log_label="cli access token",
        invalid_detail="Invalid token",
        forbidden_detail=f"No access to project '{project_id}'",
    )
    return project_auth_result(data, project_id, user_id=user_id)


def _account_result_for_user(user_id: str) -> AuthResult:
    """Build an account-scoped AuthResult for ``user_id``."""
    return AuthResult(
        kind="user",
        project_id="",
        workspace_id="",
        billing_plan=_ACCOUNT_BILLING_PLAN,
        ingestion_blocked=True,
        user_id=user_id,
    )


async def _resolve_user_identity(token: str, kind: Literal["cli_jwt", "session"]) -> str:
    """Resolve a user credential to its ``user_id`` without a project scope."""
    if kind == "cli_jwt":
        return await _verify_access_jwt(token)

    data = await post_internal_auth(
        "/api/internal/validate-user-token",
        {"token": token},
        log_label="user token",
        invalid_detail="Invalid token",
    )

    user_id = data.get("userId")
    if not user_id:
        logger.error("Auth service response missing userId for account scope")
        raise auth_service_error()
    return user_id


async def authenticate_public_caller(
    authorization: Annotated[str | None, Header()] = None,
    project_id: Annotated[
        str | None,
        Query(
            description=(
                "Target project for the request. Required when authenticating with a user "
                "session token (a user credential is only meaningful scoped to a project); "
                "for an API key it is optional and, if given, must match the key's project."
            ),
        ),
    ] = None,
) -> AuthResult:
    """Authenticate an API key, OAuth token, CLI JWT, or user session token."""
    token = _nonempty_bearer_token(authorization)
    kind = _classify_bearer(token)

    if kind == "api_key":
        result = await _validate_api_key(token)
        if project_id and project_id != result.project_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="project_id does not match the API key's project",
            )
        return result

    if kind == "oauth":
        return await authenticate_oauth_token(token, project_id, get_jwks_cache())

    # Validate user credential before 400 so revoked/invalid tokens still get 401.
    if not project_id:
        await _resolve_user_identity(token, kind)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                "project_id query parameter is required for user credentials; "
                "call list_projects to find one."
            ),
        )
    if kind == "cli_jwt":
        return await authenticate_user_jwt(token, project_id)
    return await authenticate_user_token(token, project_id)


_DualAuth = Annotated[AuthResult, Depends(authenticate_public_caller)]


async def authenticate_and_stamp_public_caller(request: Request, auth: _DualAuth) -> AuthResult:
    """Enforce OAuth/key read-only scopes and stamp rate-limit identity."""
    if auth.kind == "oauth":
        require_oauth_read_only(request)
    enforce_key_scope(request, auth)
    clear_request_rate_limit_exempt()
    set_rate_limit_identity(
        request,
        auth.workspace_id,
        auth.billing_plan,
        None if auth.kind == "api_key" else auth.user_id,
    )
    return auth


DualStampedAuth = Annotated[AuthResult, Depends(authenticate_and_stamp_public_caller)]


async def authenticate_account_caller(
    authorization: Annotated[str | None, Header()] = None,
) -> AuthResult:
    """Authenticate an account-scoped user credential (rejects API keys and OAuth)."""
    token = _nonempty_bearer_token(authorization)
    kind = _classify_bearer(token)

    if kind == "api_key":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="this operation requires a user login; API keys are project-scoped",
        )
    if kind == "oauth":
        await refuse_oauth_token(
            token, "This endpoint takes a user login, not an OAuth token", get_jwks_cache()
        )

    user_id = await _resolve_user_identity(token, kind)
    return _account_result_for_user(user_id)


_AccountAuth = Annotated[AuthResult, Depends(authenticate_account_caller)]


async def authenticate_and_stamp_account_caller(request: Request, auth: _AccountAuth) -> AuthResult:
    """Stamp a per-user rate-limit identity for account-scoped routes."""
    clear_request_rate_limit_exempt()
    set_rate_limit_identity(request, "", auth.billing_plan, auth.user_id)
    return auth


AccountStampedAuth = Annotated[AuthResult, Depends(authenticate_and_stamp_account_caller)]


async def authenticate_and_stamp_project_writer(
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
) -> AuthResult:
    """Authenticate a caller of an OAuth-writable project write and stamp its write identity.

    Takes what :data:`AccountStampedAuth` takes (a CLI access JWT or a web
    session, resolved to the user; API keys get 403) and also an OAuth token
    whose scope and every live consent row include ``mcp:write``; any other
    OAuth token gets the read-only 403. An OAuth caller is bound to its token's
    project (the body builders refuse any other) and the write service checks
    the role, as for the CLI. Only the routes in ``OAUTH_WRITE_OPERATIONS`` use
    this. It takes no ``project_id`` query, so the published spec is unchanged.

    Args:
        request (Request): Incoming request; the rate-limit identity is stamped on it.
        authorization (str | None): The ``Authorization`` header.

    Returns:
        AuthResult: An account-scope user result, or the OAuth project result.
    """
    token = _nonempty_bearer_token(authorization)
    if _classify_bearer(token) == "oauth":
        auth = await authenticate_oauth_token(token, None, get_jwks_cache())
        require_oauth_write(auth)
    else:
        auth = await authenticate_account_caller(authorization)
    clear_request_rate_limit_exempt()
    set_rate_limit_identity(request, "", _ACCOUNT_BILLING_PLAN, auth.user_id)
    return auth


ProjectWriteAuth = Annotated[AuthResult, Depends(authenticate_and_stamp_project_writer)]


async def _check_session_live(session_id: str, user_id: str) -> bool:
    """Check whether ``session_id`` is live for ``user_id`` (fail-closed 503)."""
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(
                f"{settings.traceroot_ui_url}/api/internal/validate-session-live",
                json={"sessionId": session_id, "userId": user_id},
                headers={"X-Internal-Secret": settings.internal_api_secret},
            )
    except httpx.RequestError as e:
        logger.error(f"Failed to check session liveness: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service unavailable",
        ) from e

    if response.status_code != 200:
        logger.error(f"Unexpected response from auth service: {response.status_code}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        )

    try:
        data = response.json()
    except ValueError as e:
        logger.error(f"Malformed JSON from auth service: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        ) from e

    live = data.get("live") if isinstance(data, dict) else None
    if not isinstance(live, bool):
        logger.error("Auth service returned a session-liveness body without a boolean live")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        )
    return live


async def require_admin_key_scope(auth: KeyAuth) -> None:
    """Require an ``admin``-scoped API key (reuses FastAPI's cached ``KeyAuth``)."""
    require_scope(auth, "admin")
