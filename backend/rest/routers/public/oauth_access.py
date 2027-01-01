"""Verification of OAuth access tokens issued by the web app's OAuth provider."""

import logging
from dataclasses import dataclass
from typing import NoReturn

import jwt
from fastapi import HTTPException, Request, status

from rest.routers.public.auth_core import (
    AuthResult,
    auth_service_error,
    decode_jwks_jwt,
    invalid_token,
    is_read_request,
    post_internal_auth,
    project_auth_result,
)
from rest.routers.public.jwks_cache import JwksCache
from shared.config import settings

logger = logging.getLogger(__name__)

OAUTH_READ_SCOPE = "mcp:read"


@dataclass(frozen=True)
class OAuthClaims:
    """Verified claims from an OAuth access token."""

    user_id: str
    project_id: str
    client_id: str
    token_id: str
    # Mint time (`iat`, seconds) checked against live consent so disconnected tokens stay dead.
    issued_at: int


def configured_audiences() -> list[str]:
    """Return configured resource URLs (empty disables OAuth)."""
    return [a.strip() for a in settings.traceroot_oauth_audiences.split(",") if a.strip()]


def is_oauth_token(token: str) -> bool:
    """Return whether an unverified JWT's ``iss`` matches the configured OAuth issuer."""
    issuer = settings.traceroot_oauth_issuer
    if not issuer:
        return False
    try:
        claims = jwt.decode(token, options={"verify_signature": False})
    except jwt.InvalidTokenError:
        return False
    return claims.get("iss") == issuer


async def verify_oauth_access_token(token: str, jwks: JwksCache) -> OAuthClaims:
    """Verify an OAuth access token offline and return its claims."""
    audiences = configured_audiences()
    if not settings.traceroot_oauth_issuer or not audiences:
        raise invalid_token()

    claims = await decode_jwks_jwt(
        token,
        jwks,
        issuer=settings.traceroot_oauth_issuer,
        audience=audiences,
        require=["exp", "iat", "sub", "iss", "aud", "jti"],
    )

    scope = claims.get("scope")
    if not isinstance(scope, str) or OAUTH_READ_SCOPE not in scope.split():
        raise invalid_token()

    values = {k: claims.get(k) for k in ("sub", "project_id", "client_id", "jti")}
    if not all(isinstance(v, str) and v for v in values.values()):
        raise invalid_token()
    issued_at = claims.get("iat")
    if not isinstance(issued_at, int) or isinstance(issued_at, bool):
        raise invalid_token()
    return OAuthClaims(
        user_id=values["sub"],
        project_id=values["project_id"],
        client_id=values["client_id"],
        token_id=values["jti"],
        issued_at=issued_at,
    )


async def authenticate_oauth_token(
    token: str, project_id: str | None, jwks: JwksCache
) -> AuthResult:
    """Authenticate an OAuth access token and verify live grant + membership."""
    claims = await verify_oauth_access_token(token, jwks)
    # Check live grant first so a revoked token gets 401 regardless of project_id.
    data = await post_internal_auth(
        "/api/internal/oauth-grant-access",
        {
            "userId": claims.user_id,
            "projectId": claims.project_id,
            "clientId": claims.client_id,
            "issuedAt": claims.issued_at,
        },
        log_label="oauth access token",
        invalid_detail="Invalid token",
        forbidden_detail=f"No access to project '{claims.project_id}'",
    )
    if project_id and project_id != claims.project_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"No access to project '{project_id}'",
        )

    result = project_auth_result(data, claims.project_id, kind="oauth", user_id=claims.user_id)
    if result.project_id != claims.project_id:
        logger.error("Auth service response names another project")
        raise auth_service_error()
    return result


def require_oauth_read_only(request: Request) -> None:
    """Raise 403 if an OAuth token is used on a non-read request."""
    if is_read_request(request):
        return
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="OAuth tokens are read-only",
    )


async def refuse_oauth_token(token: str, detail: str, jwks: JwksCache) -> NoReturn:
    """Return 403 for a valid OAuth token on an unsupported route (401/503 if invalid)."""
    await verify_oauth_access_token(token, jwks)
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)
