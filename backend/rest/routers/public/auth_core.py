"""Shared primitives for public-API authentication."""

import logging
from dataclasses import dataclass
from typing import Any, Literal

import httpx
import jwt
from fastapi import HTTPException, Request, status

from rest.openapi_public import _TOOL_CURATION
from rest.routers.public.jwks_cache import JwksCache, JwksUnavailableError
from shared.config import settings

logger = logging.getLogger(__name__)

# Tolerate minor clock skew between the Next.js mint host and this backend.
CLOCK_SKEW_LEEWAY_SECONDS = 60

ApiKeyScope = Literal["read", "ingest", "admin"]

_READ_ONLY_OPERATIONS = frozenset(
    op_id for op_id, entry in _TOOL_CURATION.items() if entry.get("readOnly") is True
)


def is_read_request(request: Request) -> bool:
    """Return whether a request is a GET/HEAD or a curated ``readOnly`` operation."""
    if request.method in ("GET", "HEAD"):
        return True
    route = request.scope.get("route")
    return getattr(route, "operation_id", None) in _READ_ONLY_OPERATIONS


@dataclass
class AuthResult:
    """Resolved public-API credential (API key, user session/CLI JWT, or OAuth token)."""

    project_id: str
    workspace_id: str
    billing_plan: str
    ingestion_blocked: bool
    project_name: str | None = None
    workspace_name: str | None = None
    key_name: str | None = None
    key_hint: str | None = None
    # Populated only for API keys; stays None for user/OAuth credentials.
    scope: ApiKeyScope | None = None
    kind: Literal["api_key", "user", "oauth"] = "api_key"
    user_id: str | None = None
    role: str | None = None
    # OAuth only: the assistant's client, from the verified token.
    oauth_client_id: str | None = None
    # OAuth only: the token's scope and every live consent row include mcp:write.
    # The role is separate; the write service checks it.
    write_granted: bool = False


def auth_service_error() -> HTTPException:
    """Return the fail-closed 503 for introspection ambiguities."""
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Authentication service error",
    )


def invalid_token() -> HTTPException:
    """Return the 401 for JWT verification failures."""
    return HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token")


async def post_internal_auth(
    path: str,
    payload: dict,
    *,
    log_label: str,
    invalid_detail: str,
    forbidden_detail: str | None = None,
) -> dict:
    """POST to an internal auth route and return its ``valid: true`` body (fail-closed)."""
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

    if forbidden_detail is not None and response.status_code == 403:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=forbidden_detail,
        )

    if response.status_code != 200:
        logger.error(f"Unexpected response from auth service: {response.status_code}")
        raise auth_service_error()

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
) -> AuthResult:
    """Map a project-access introspection response into a project-scoped AuthResult."""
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

    # Reject empty workspaceId so tenants never collapse into one rate-limit bucket.
    if not workspace_id:
        logger.error("Auth service response has an empty workspaceId")
        raise auth_service_error()

    return AuthResult(
        kind=kind,
        project_id=resolved_project_id,
        workspace_id=workspace_id,
        billing_plan=billing_plan,
        # User/OAuth credentials must never ingest.
        ingestion_blocked=True,
        role=role,
        user_id=user_id,
    )


async def decode_jwks_jwt(
    token: str,
    jwks: JwksCache,
    *,
    issuer: str,
    audience: str | list[str],
    require: list[str],
) -> dict[str, Any]:
    """Verify an EdDSA JWT against the cached JWKS and return its claims."""
    try:
        header = jwt.get_unverified_header(token)
    except jwt.InvalidTokenError:
        raise invalid_token() from None

    # Validate kid type so a non-string attacker header returns 401 instead of 500.
    kid = header.get("kid")
    if not kid or not isinstance(kid, str):
        raise invalid_token()

    try:
        signing_key = await jwks.get_signing_key(kid)
    except JwksUnavailableError as e:
        logger.error(f"JWKS unavailable while verifying a token: {e}")
        raise auth_service_error() from e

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
