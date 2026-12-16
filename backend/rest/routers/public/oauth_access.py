"""Verification of OAuth access tokens issued by the web app's OAuth provider.

These are the credentials an assistant connector (an MCP client) holds after a
user signs in and consents. They are signed with the same key set as the CLI
access JWT but are a different credential class, so they are told apart by issuer
and held to stricter rules than a CLI token:

- the audience must be one of the configured resource URLs (the MCP server), so
  a token minted for another resource is refused;
- the token carries one project (``project_id``) the user chose at consent, and
  that project, not a caller-supplied one, decides what it can read;
- it must carry the ``mcp:read`` scope; nothing here grants a write.

Fail-closed: with no issuer or audience configured, no token is accepted.

Only ``DualStampedAuth`` accepts one (:func:`authenticate_oauth_token`), and only
for reads (:func:`require_oauth_read_only`); every other entry point refuses it
(:func:`refuse_oauth_token`).
"""

import logging
from dataclasses import dataclass
from typing import NoReturn

import jwt
from fastapi import HTTPException, Request, status

from rest.openapi_public import _TOOL_CURATION
from rest.routers.public.auth_core import (
    AuthResult,
    auth_service_error,
    decode_jwks_jwt,
    invalid_token,
    post_internal_auth,
    project_auth_result,
)
from rest.routers.public.jwks_cache import JwksCache
from shared.config import settings

logger = logging.getLogger(__name__)

OAUTH_READ_SCOPE = "mcp:read"


@dataclass(frozen=True)
class OAuthClaims:
    """The verified claims an OAuth access token carries."""

    user_id: str
    project_id: str
    client_id: str
    token_id: str
    # When the token was minted (``iat``, seconds). The grant check accepts it
    # only against a consent that already existed then, so a token issued
    # before a Disconnect stays dead after the user connects again.
    issued_at: int


def configured_audiences() -> list[str]:
    """Return the resource URLs a token may be minted for (empty disables OAuth)."""
    return [a.strip() for a in settings.traceroot_oauth_audiences.split(",") if a.strip()]


def is_oauth_token(token: str) -> bool:
    """Return whether a JWT names the configured OAuth issuer.

    Only routes the token to the right verifier; it proves nothing. The signature
    is checked by :func:`verify_oauth_access_token`.

    Args:
        token (str): A JWT-shaped bearer token.

    Returns:
        bool: ``True`` when the unverified ``iss`` equals the configured issuer.
    """
    issuer = settings.traceroot_oauth_issuer
    if not issuer:
        return False
    try:
        claims = jwt.decode(token, options={"verify_signature": False})
    except jwt.InvalidTokenError:
        return False
    return claims.get("iss") == issuer


async def verify_oauth_access_token(token: str, jwks: JwksCache) -> OAuthClaims:
    """Verify an OAuth access token offline and return its claims.

    Pins ``EdDSA``, the issuer, the audience, expiry, the read scope and the
    presence of the project, client, token-id and issued-at claims.

    Args:
        token (str): The raw JWT. Never logged.
        jwks (JwksCache): The cache holding the web app's public signing keys.

    Returns:
        OAuthClaims: The verified claims.

    Raises:
        HTTPException: 401 for any verification failure; 503 (fail closed) if the
            signing keys cannot be fetched.
    """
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
    """Authenticate an OAuth access token for the project it was granted on.

    The token names one project (chosen at consent). A caller-supplied
    ``project_id`` may only repeat it. Membership and the live consent are
    re-checked per request through the internal ``oauth-grant-access`` route, so
    removing the user from the project or revoking the connection takes effect
    at once rather than when the token expires.

    Args:
        token (str): The raw OAuth access JWT. Never logged.
        project_id (str | None): The caller's ``project_id`` query parameter, if any.
        jwks (JwksCache): The cache holding the web app's public signing keys.

    Returns:
        AuthResult: A ``kind="oauth"`` result for the token's project.

    Raises:
        HTTPException: 401 for an invalid token or revoked grant, 403 when the
            requested project is not the granted one or the user lost access, and
            503 (fail closed) for any JWKS or introspection ambiguity.
    """
    claims = await verify_oauth_access_token(token, jwks)
    # The live grant first, so a revoked token gets 401 whatever project it names.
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


# Operations a read-only credential may call besides GET: the reads whose input
# travels in a POST body, as the tool curation marks them. Anything else that is
# not a GET is refused, so a credential granted for reading can never write,
# whatever route accepts it. Shared by OAuth tokens (here) and read-scoped API
# keys (``key_scope.enforce_key_scope``), so the two read-only credentials agree on
# what a read is.
_READ_ONLY_OPERATIONS = frozenset(
    op_id for op_id, entry in _TOOL_CURATION.items() if entry.get("readOnly") is True
)


def is_read_request(request: Request) -> bool:
    """Return whether a request is a read: a GET/HEAD or a ``readOnly`` operation.

    Args:
        request (Request): The incoming request, routed by the time dependencies run.

    Returns:
        bool: ``True`` for a GET/HEAD, or for an operation the tool curation
            marks ``readOnly``; ``False`` for anything else, including a
            non-GET route with no operation id.
    """
    if request.method in ("GET", "HEAD"):
        return True
    route = request.scope.get("route")
    return getattr(route, "operation_id", None) in _READ_ONLY_OPERATIONS


def require_oauth_read_only(request: Request) -> None:
    """Refuse an OAuth token on anything that is not a read.

    Args:
        request (Request): The incoming request, routed by the time dependencies run.

    Raises:
        HTTPException: 403 unless the request is a GET/HEAD or an operation
            the tool curation marks ``readOnly``.
    """
    if is_read_request(request):
        return
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="OAuth tokens are read-only",
    )


async def refuse_oauth_token(token: str, detail: str, jwks: JwksCache) -> NoReturn:
    """Refuse an OAuth token on a route that takes another credential.

    API-key-only and account routes (the dataset proxy, the detector and
    dashboard writes, workspace discovery) never accept an OAuth token. A token
    that verifies offline gets 403, so an assistant does not take it for an
    expired sign-in and ask the user to connect again; one that does not keeps
    its 401. The live grant is not consulted: the answer is a refusal either
    way, and the credential check on the read surface reports a revoked grant.

    Args:
        token (str): The raw OAuth bearer token. Never logged.
        detail (str): The 403 message, naming the credential the route takes.
        jwks (JwksCache): The cache holding the web app's public signing keys.

    Raises:
        HTTPException: 403 for a token that verifies; the 401 or 503 that
            :func:`verify_oauth_access_token` raises for one that does not.
    """
    await verify_oauth_access_token(token, jwks)
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)
