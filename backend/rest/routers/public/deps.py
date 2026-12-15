"""Shared authentication dependencies for the public API.

Every public route authenticates through one of three flows defined here (not
inside any one endpoint module, so read routes never import from a sibling
endpoint). Authentication is delegated to the Next.js internal routes, which own
the Postgres/Prisma control-plane data. Pick the annotation that matches the
scope the route needs:

- ``KeyStampedAuth`` — API-key, project-scoped. The ingest credential: requires an
  ``Authorization: Bearer tr-<key>`` API key and resolves the key's fixed
  project/workspace. Use for ingestion and any strictly key-only route.
- ``DualStampedAuth`` — key-or-user, project-scoped reads. Accepts either an API
  key or a user session token; a user credential additionally requires a
  ``project_id`` query parameter (a user login is only meaningful once scoped to
  a project, whereas a key already fixes its project). Use for project-scoped
  read endpoints (traces, detectors, sessions).
- ``AccountStampedAuth`` — user-only, account-scoped. Rejects API keys (403) and
  authenticates a user session token WITHOUT a project. Use for the discovery
  surface that answers "which project?" before one is known —
  ``list_workspaces`` / ``list_projects``.


An OAuth access token (an assistant connector's credential) is accepted only by
``DualStampedAuth``, for its one granted project and read-only; see
``routers/public/oauth_access.py``. The key-only and account entry points refuse it.

Each ``*StampedAuth`` annotation stamps the rate-limit identity onto the request
during dependency resolution, so always depend on the stamped variant on a
rate-limited route — never on the unstamped intermediates.

Access-key scope
----------------
An API key additionally carries a scope, one of three ordered levels:
``read < ingest < admin``. The annotation above fixes *which credential* a route
accepts; the scope fixes *what that credential may do*, and the two are
independent, so a route that accepts an API key still has to say which level is
enough.

The floor is decided centrally, in both key-accepting stamp functions
(:func:`enforce_key_scope`), so no route can forget it: a read — a GET/HEAD, or
an operation the tool curation marks ``readOnly`` (``POST /sql``,
``POST /widgets/query``) — needs ``read``; anything else needs ``ingest``. A
``read`` key therefore fails closed on every write, including a write route added
later without a thought for scope. Ingestion, labels, and the evaluation SDK's
dataset and run reporting writes (which the SDK performs with the same key it
sends telemetry with) need ``ingest``.

Key management (``/public/api-keys``) and trace deletion
(``/public/trace-deletions``) require ``admin``: depend on
:func:`require_admin_key_scope` alongside the stamped annotation — see
``routers/public/api_keys.py`` for how. :func:`require_ingest_key_scope` is the
same for ``ingest``, for a route that wants to state its floor explicitly; the
central check already guarantees it.
``tests/rest/test_public_route_scopes.py`` pins the credential and scope of every
public route, so adding one without deciding its scope fails there rather than
shipping unchecked.
"""

import hashlib
import logging
from typing import Annotated, Literal

import httpx
from fastapi import Depends, Header, HTTPException, Query, Request, status

from rest.rate_limit import clear_request_rate_limit_exempt, set_rate_limit_identity
from rest.routers.public.auth_core import (
    API_KEY_SCOPE_ORDER,
    ApiKeyScope,
    AuthResult,
    auth_service_error,
    decode_jwks_jwt,
    invalid_token,
    post_internal_auth,
    project_auth_result,
)
from rest.routers.public.jwks_cache import get_jwks_cache
from rest.routers.public.oauth_access import (
    authenticate_oauth_token,
    is_oauth_token,
    is_read_request,
    refuse_oauth_token,
    require_oauth_read_only,
)
from shared.config import settings

logger = logging.getLogger(__name__)

# The CLI presents a short-lived EdDSA JWT (minted by the Next.js app's jwt()
# plugin at /api/cli/token) as its working bearer. Its signature is verified
# against the app's cached JWKS. These issuer/audience constants MUST match the
# mint route (frontend/ui/src/app/api/cli/token/route.ts).
_ACCESS_TOKEN_ISSUER = "traceroot"
_ACCESS_TOKEN_AUDIENCE = "traceroot-api"

# What a bearer token is, decided once per request from its shape (and, for a
# JWT, its issuer) so each entry point dispatches on one value.
BearerKind = Literal["api_key", "oauth", "cli_jwt", "session"]


def _is_api_key_token(token: str) -> bool:
    """Return whether a bearer token is an API key (not a user session token).

    API keys are ``tr-<uuid>``; user session tokens never carry that prefix. The
    check is the security discriminator that keeps a raw API key off the
    user-token endpoint, so it lives in exactly one place. It is case-insensitive
    and ignores surrounding whitespace, so any key-shaped value (``"TR-…"``, a
    stray-space ``" tr-…"``) routes to the API-key validator — where the raw key
    is hashed before it leaves this process — and never to the user endpoint,
    which would POST the raw key unhashed.

    Args:
        token (str): The raw bearer token, already stripped of the ``Bearer``
            scheme.

    Returns:
        bool: ``True`` if the token is API-key-shaped, ``False`` otherwise.
    """
    return token.strip().lower().startswith("tr-")


def _is_jwt(token: str) -> bool:
    """Return whether a bearer token is a JWT (three non-empty dot-segments).

    A session token is an opaque single string with no dots; a JWT is
    ``header.payload.signature``. Called only after :func:`_is_api_key_token`, so
    a ``tr-`` key never reaches here — this discriminates a CLI access JWT from a
    raw session token so each routes to the right validator.

    Args:
        token (str): The raw bearer token, already stripped of the ``Bearer``
            scheme.

    Returns:
        bool: ``True`` if the token is JWT-shaped, ``False`` otherwise.
    """
    parts = token.split(".")
    return len(parts) == 3 and all(parts)


def _classify_bearer(token: str) -> BearerKind:
    """Return which credential class a bearer token belongs to.

    Routing only: nothing here is trusted. The API-key check comes first, so a
    ``tr-`` key never reaches a JWT or session validator (see
    :func:`_is_api_key_token`); a JWT naming the configured OAuth issuer is an
    OAuth token, any other JWT a CLI token, and anything else a session token.

    Args:
        token (str): The raw bearer token, already stripped of the ``Bearer``
            scheme. Never logged.

    Returns:
        BearerKind: ``"api_key"``, ``"oauth"``, ``"cli_jwt"`` or ``"session"``.
    """
    if _is_api_key_token(token):
        return "api_key"
    if not _is_jwt(token):
        return "session"
    return "oauth" if is_oauth_token(token) else "cli_jwt"


def _bearer_token(authorization: str | None, placeholder: str = "<token>") -> str:
    """Return the token from an ``Authorization: Bearer <token>`` header.

    Args:
        authorization (str | None): The raw header value.
        placeholder (str): What the format error names as the expected token.

    Returns:
        str: Everything after ``Bearer ``.

    Raises:
        HTTPException: 401 for a missing header or one not in bearer format.
    """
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
    """Return a non-blank bearer token, as the user-credential entry points need.

    An empty/whitespace-only token is a malformed credential, not an upstream
    outage — reject it here as 401 rather than letting it reach a validator and
    surface as a misleading 503.

    Args:
        authorization (str | None): The raw header value.

    Returns:
        str: The bearer token.

    Raises:
        HTTPException: 401 for a missing, malformed or blank credential.
    """
    token = _bearer_token(authorization)
    if not token.strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid Authorization header. Expected: Bearer <token>",
        )
    return token


async def _verify_access_jwt(token: str) -> str:
    """Verify a CLI access JWT and require its minting session to remain live.

    The shared decoder checks the signature, issuer, audience and expiry.
    The verified ``sid`` and ``sub`` must identify a live session owned by
    that user, so revocation applies to reads and writes before JWT expiry.

    Args:
        token (str): The raw JWT (already known to be JWT-shaped).

    Returns:
        str: The verified ``sub`` claim (the user id).

    Raises:
        HTTPException: 401 for an invalid token or a revoked/expired session;
            503 (fail closed) if JWKS or session liveness cannot be resolved.
    """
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


# ── Access-key scope ────────────────────────────────────────────────────


# The body the control plane answers an under-scoped key with, character for
# character (``requireApiKeyProject`` in lib/public-auth.ts). Both layers
# enforce and a caller must not be able to tell which one refused it; a
# difference in wording would be precisely that tell, so this string is asserted
# against the control plane's own source by test_public_key_scope.py.
INSUFFICIENT_SCOPE_DETAIL = (
    "This API key is scoped to telemetry ingestion and cannot manage project settings."
)

# The body for a ``read`` key on anything that is not a read. Its own message,
# because the one above would tell a read-only key holder that their key can
# ingest. Pinned to the control plane's ``read_only`` text (``requireApiKeyProject``
# and ``requireEvalApiKeyProject``) by test_public_key_scope.py, for the same
# reason as the one above.
READ_ONLY_SCOPE_DETAIL = "This API key is read-only and cannot send telemetry or make changes."

# Sent to ``validate-api-key`` so the control plane knows this build enforces the
# ``read`` scope. A control plane that stores a ``read`` key answers ``valid: false``
# to a caller that does not send it, so a REST image older than ``read`` refuses
# such a key (401) instead of narrowing it to ``ingest`` — which can write.
ACCEPTED_SCOPES = ("read",)


def parse_scope(value: object) -> ApiKeyScope:
    """Narrow a reported scope, failing closed to ``ingest``.

    The Python mirror of ``parseScope()`` in ``lib/public-auth.ts``, and
    deliberately total: an exact ``"read"`` is ``read``, an exact ``"admin"`` is
    ``admin``, and anything else — a scope this build does not recognise, a
    different casing, a non-string, or the field being absent — resolves to
    ``ingest``, which is what every key could do before scopes were narrowed.

    ``read`` has to be recognised here, and enforced, *before* any key can be
    minted with it. A build that does not know ``read`` narrows it to ``ingest``
    like any other unknown value, and ``ingest`` can write: a read-only key would
    silently become a writing one. That is why this build ships the parser and
    the enforcement on their own, and why it tells the control plane it accepts
    ``read`` (:data:`ACCEPTED_SCOPES`) so an older build is refused such a key.

    Absence is the case that matters, and it is not hypothetical. A control plane
    older than the scope field omits it from every ``validate-api-key`` response,
    which is the steady state of a rolling deploy that updates this service
    first, and of the key-validator stub the contract job runs. Reading that
    silence as ``admin`` would hand full project rights to every key for the
    length of the rollout. Reading it as ``ingest`` refuses an administrative
    call that would otherwise have been allowed — the direction an authorization
    decision has to fail in.

    Args:
        value (object): The ``scope`` field as the control plane reported it, or
            ``None`` when it reported none.

    Returns:
        ApiKeyScope: ``"read"`` for an exact ``"read"``, ``"admin"`` for an
            exact ``"admin"``, ``"ingest"`` for anything else.
    """
    if value == "read":
        return "read"
    if value == "admin":
        return "admin"
    return "ingest"


async def authenticate_api_key(
    authorization: Annotated[str | None, Header()] = None,
) -> AuthResult:
    """Authenticate the request via the Next.js internal validate-api-key route.

    Expects ``Authorization: Bearer <api_key>``. The raw key is hashed before it
    leaves this process; the full token is never forwarded or logged. An OAuth
    token is refused (see :func:`refuse_oauth_token`).
    """
    api_key = _bearer_token(authorization, "<api_key>")
    if _classify_bearer(api_key) == "oauth":
        await refuse_oauth_token(
            api_key, "This endpoint takes an API key, not an OAuth token", get_jwks_cache()
        )
    return await _validate_api_key(api_key)


async def _validate_api_key(api_key: str) -> AuthResult:
    """Resolve an API key to its project through the validate-api-key route.

    Args:
        api_key (str): The raw key. Hashed before it leaves this process; never
            forwarded or logged.

    Returns:
        AuthResult: A ``kind="api_key"`` result for the key's project.

    Raises:
        HTTPException: 401 for an unknown or revoked key, 503 (fail closed) for
            any introspection ambiguity.
    """
    # SHA256 is appropriate for API keys (high-entropy random UUIDs, not user passwords).
    # codeql[py/weak-sensitive-data-hashing]
    key_hash = hashlib.sha256(api_key.encode()).hexdigest()

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(
                f"{settings.traceroot_ui_url}/api/internal/validate-api-key",
                # ``acceptsScopes`` is the capability handshake: without it the
                # control plane refuses a ``read`` key (see ACCEPTED_SCOPES).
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

    # A 200 with a malformed body (non-JSON, or a non-object) is an auth-service
    # error, not a client error — surface a controlled 503, never an uncaught 500.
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

    # A valid:true response missing required fields is also malformed → 503.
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

    # The subscript above rejects an absent workspaceId, but an empty one would
    # still key every such tenant into one shared ingest bucket. Reject it too,
    # so ingest and the dashboard-read path both guarantee a usable workspace.
    if not workspace_id:
        logger.error("Auth service response has an empty workspaceId")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service error",
        )

    # ingestionBlocked gates billing enforcement, so fail closed on a malformed
    # value: a non-bool (or the missing case above) must not be read as "not
    # blocked", which would silently bypass the free-plan ingestion limit.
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
        # Narrowed, never taken as given: an unrecognised value and an absent
        # field both become ``ingest`` rather than a full-access grant. Unlike
        # the fields above, a malformed scope is deliberately NOT a 503 —
        # refusing the whole request would take ingestion down across a rolling
        # deploy, when the narrow scope already denies everything it guards.
        scope=parse_scope(data.get("scope")),
    )


KeyAuth = Annotated[AuthResult, Depends(authenticate_api_key)]


def enforce_key_scope(request: Request, auth: AuthResult) -> None:
    """Refuse an API key below the floor the request's method implies.

    The central, fail-closed scope check both key-accepting stamp functions run,
    so a route needs no opt-in to be protected: a read (see
    :func:`is_read_request`) needs ``read``, anything else ``ingest``. A route
    that needs more states it with :func:`require_admin_key_scope`. User and
    OAuth credentials pass untouched (OAuth has its own read-only rule).

    Args:
        request (Request): The incoming request, routed by the time dependencies run.
        auth (AuthResult): The resolved credential.

    Raises:
        HTTPException: 403 when an API key's scope is below the request's floor.
    """
    require_scope(auth, "read" if is_read_request(request) else "ingest")


async def authenticate_and_stamp_identity(request: Request, auth: KeyAuth) -> AuthResult:
    """Authenticate, enforce the key's scope floor, then stamp the workspace/plan.

    A thin wrapper over the API-key auth so the rate limiter can key the bucket
    by workspace and resolve the plan tier. It runs during dependency resolution
    — before slowapi evaluates the limit — so ``key_func`` sees the identity on
    ``request.state``. Shared by every enforced public route (ingest + reads).
    It refuses a key whose scope is below the request's floor first
    (:func:`enforce_key_scope`).

    Public API-key calls are never the trusted internal service-to-service caller,
    so a clean (non-exempt) baseline is established defensively.

    Args:
        request (Request): Incoming request; its ``state`` is stamped with the
            resolved rate-limit identity.
        auth (KeyAuth): API-key auth dependency resolving the workspace and plan.

    Returns:
        AuthResult: The authenticated result, passed through to the route handler.

    Raises:
        HTTPException: 403 when the key's scope is below the request's floor.
    """
    enforce_key_scope(request, auth)
    clear_request_rate_limit_exempt()
    set_rate_limit_identity(request, auth.workspace_id, auth.billing_plan)
    return auth


KeyStampedAuth = Annotated[AuthResult, Depends(authenticate_and_stamp_identity)]


async def authenticate_user_token(token: str, project_id: str) -> AuthResult:
    """Authenticate a user session token against the internal validate-user-token route.

    The token is a better-auth session token (the CLI's credential), not an API
    key; it is POSTed to the internal route for introspection and is never
    logged. A non-empty ``project_id`` is required — the caller guarantees it.

    Args:
        token (str): The raw user session token to validate. Never logged.
        project_id (str): The project the caller is scoping the request to; sent
            to the internal route so it can check membership and access.

    Returns:
        AuthResult: A ``kind="user"`` result carrying the resolved project,
            workspace, plan, role, and user id. ``ingestion_blocked`` is always
            ``True`` for user credentials.

    Raises:
        HTTPException: 401 for an invalid/expired token, 403 when the token is
            valid but has no access to ``project_id``, and 503 (fail closed) for
            any introspection ambiguity — network error, unexpected status, or a
            malformed/incomplete 200 body.
    """
    data = await post_internal_auth(
        "/api/internal/validate-user-token",
        {"token": token, "projectId": project_id},
        log_label="user token",
        invalid_detail="Invalid token",
        forbidden_detail=f"No access to project '{project_id}'",
    )
    return project_auth_result(data, project_id)


async def authenticate_user_jwt(token: str, project_id: str) -> AuthResult:
    """Authenticate a CLI access JWT for a project-scoped request.

    Shared JWT verification checks identity and session liveness; the
    project-scoped fields a JWT doesn't carry — role, workspace, plan — are then
    resolved for that user id via the internal ``user-project-access`` route. The
    session-token equivalent is :func:`authenticate_user_token`; this returns the
    same ``kind="user"`` project shape.

    Args:
        token (str): The raw JWT (already known to be JWT-shaped). Never logged.
        project_id (str): The project the caller is scoping to.

    Returns:
        AuthResult: A ``kind="user"`` result carrying the resolved project,
            workspace, plan, role, and user id.

    Raises:
        HTTPException: 401 for an invalid token, 403 when the user has no access
            to ``project_id``, and 503 (fail closed) for any JWKS or
            membership-introspection ambiguity.
    """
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
    """Build the account-scope AuthResult for a resolved user id.

    Account scope has no single project/workspace/plan — the user id is the
    identity, project/workspace stay empty, and the plan defaults to free (used
    only for per-user rate-limit keying). Shared by the session-token and JWT
    account paths.

    Args:
        user_id (str): The authenticated user's id.

    Returns:
        AuthResult: The account-scope result carrying the user identity.
    """
    return AuthResult(
        kind="user",
        project_id="",
        workspace_id="",
        billing_plan="free",
        ingestion_blocked=True,
        user_id=user_id,
    )


async def _resolve_user_identity(token: str, kind: Literal["cli_jwt", "session"]) -> str:
    """Resolve a user credential to its user, with no project in view.

    CLI JWTs verify their signature and minting session in the shared path.
    Session tokens are introspected WITHOUT a ``projectId`` (no 403 access
    branch: a live session alone is sufficient). The raw token is never logged.

    Args:
        token (str): The raw user credential. Never logged.
        kind (Literal["cli_jwt", "session"]): Its class, from
            :func:`_classify_bearer`.

    Returns:
        str: The authenticated user id.

    Raises:
        HTTPException: 401 for an invalid/expired credential, and 503 (fail
            closed) for any JWKS or introspection ambiguity.
    """
    if kind == "cli_jwt":
        return await _verify_access_jwt(token)

    data = await post_internal_auth(
        "/api/internal/validate-user-token",
        {"token": token},
        log_label="user token",
        invalid_detail="Invalid token",
    )

    # A valid:true account response must carry the user identity; its absence is
    # malformed → 503 (fail closed rather than authenticating an anonymous user).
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
    """Authenticate a public caller by an API key, a user credential or an OAuth token.

    The unified public-API auth dependency. It classifies the bearer once
    (:func:`_classify_bearer`) and dispatches: an API key to the key validator, an
    OAuth token to its own project, and a user credential (CLI JWT or session
    token) to the project named by ``project_id``.

    Security invariant: a ``tr-``-prefixed value can never reach
    :func:`authenticate_user_token` — it always routes to the API-key validator.
    Conversely a non-``tr-`` value never reaches the key validator.

    Args:
        authorization (str | None): The ``Authorization: Bearer <token>`` header.
        project_id (str | None): Optional ``project_id`` query parameter. For an
            API key it is an optional cross-check; for a user token it is required
            (a user credential is only meaningful scoped to a project).

    Returns:
        AuthResult: The API-key (``kind="api_key"``), user (``kind="user"``) or
            OAuth (``kind="oauth"``) result.

    Raises:
        HTTPException: 401 for a missing/malformed header (or failed auth), 400
            when ``project_id`` is missing for a valid user credential or
            contradicts the API key's project, 403/503 per the delegated
            validators.
    """
    token = _nonempty_bearer_token(authorization)
    kind = _classify_bearer(token)

    if kind == "api_key":
        result = await _validate_api_key(token)
        # An API key already fixes its project; a provided project_id may only
        # confirm it, never override it.
        if project_id and project_id != result.project_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="project_id does not match the API key's project",
            )
        return result

    # An OAuth access token names its own project, so it is handled before the
    # project_id requirement below.
    if kind == "oauth":
        return await authenticate_oauth_token(token, project_id, get_jwks_cache())

    # User path: a user credential is only meaningful scoped to a project. The
    # credential is checked first, so one that is not valid (an unknown or
    # revoked token) gets the 401 that sends a client to sign in again, not a 400
    # telling it to pick a project it could never read.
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
    """Authenticate a public caller, then stamp workspace/plan(/user) for rate limiting.

    The dual-credential analog of :func:`authenticate_and_stamp_identity`: both
    credential kinds carry ``workspace_id`` and ``billing_plan`` for
    project-scoped requests. A user-credential result also carries a
    ``user_id``, which is passed through so the bucket gains a per-user
    dimension (one user's CLI cannot starve a teammate's within the workspace's
    read budget); an API-key result passes ``None`` so its key stays
    byte-identical to before per-user keys existed. It runs during dependency
    resolution — before slowapi evaluates the limit — so ``key_func`` sees the
    identity on ``request.state``. A read-only credential is refused anything
    but a read first: an OAuth token by :func:`require_oauth_read_only`, an API
    key below the request's floor by :func:`enforce_key_scope`.

    Args:
        request (Request): Incoming request; its ``state`` is stamped with the
            resolved rate-limit identity.
        auth (_DualAuth): Dual-credential auth dependency resolving the
            workspace, plan, and (for user credentials) user id.

    Returns:
        AuthResult: The authenticated result, passed through to the route handler.

    Raises:
        HTTPException: 403 for an OAuth token on a write, or an API key whose
            scope is below the request's floor.
    """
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
    """Authenticate an account-scope caller by a user session token only.

    The discovery surface (``list_workspaces`` / ``list_projects``) answers
    "which project?" *before* a project is known, so it cannot require a
    ``project_id`` the way :func:`authenticate_public_caller` does. It is a
    user-credential-only entry point: an API key (``tr-`` prefix) is
    project-scoped and cannot enumerate an account, so it is rejected with 403.

    The token is validated against the internal ``validate-user-token`` route
    WITHOUT a ``projectId`` — the account scope, where a live session alone is
    sufficient and the route returns ``{valid, userId, email}``. The resulting
    :class:`AuthResult` carries the user identity only; workspace/project fields
    are empty because an account has no single one. The raw token is never logged.

    Args:
        authorization (str | None): The ``Authorization: Bearer <token>`` header.

    Returns:
        AuthResult: A ``kind="user"`` result with ``user_id`` set and
            ``project_id``/``workspace_id`` empty. ``ingestion_blocked`` is
            always ``True`` (a user credential must never ingest).

    Raises:
        HTTPException: 401 for a missing/malformed header or an invalid/expired
            token, 403 when an API key or a valid OAuth token is presented
            (account ops take a user login),
            and 503 (fail closed) for any introspection ambiguity — network
            error, unexpected status, or a malformed/incomplete 200 body.
    """
    token = _nonempty_bearer_token(authorization)
    kind = _classify_bearer(token)

    # Account ops are user-credential-only. A key-shaped value (per the shared
    # discriminator) is a project-scoped credential and can never enumerate an
    # account → 403.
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
    """Authenticate an account-scope caller, then stamp a per-user rate-limit id.

    These callers have no workspace resolved at auth time — account ops have
    none at all, and the write routes leave the project's workspace to the
    write service — so the bucket is keyed per user: an empty ``workspace_id``
    plus ``auth.user_id`` in the dedicated user slot of
    :func:`set_rate_limit_identity`, which yields the clean key
    ``rl:{bucket}:{plan}:{user_id}``. The bucket is the route's own — ``read``
    for the account reads, ``write`` for the account and project writes that
    share this stamper. It runs during dependency resolution, before slowapi
    evaluates the limit, so ``key_func`` sees the identity on
    ``request.state``.

    Args:
        request (Request): Incoming request; its ``state`` is stamped with the
            resolved (per-user) rate-limit identity.
        auth (_AccountAuth): Account-scope auth dependency resolving the user id.

    Returns:
        AuthResult: The authenticated result, passed through to the route handler.
    """
    clear_request_rate_limit_exempt()
    # Account-scope ops have no workspace; bucket per user via the user slot.
    set_rate_limit_identity(request, "", auth.billing_plan, auth.user_id)
    return auth


AccountStampedAuth = Annotated[AuthResult, Depends(authenticate_and_stamp_account_caller)]


async def _check_session_live(session_id: str, user_id: str) -> bool:
    """Ask the internal validate-session-live route whether a session is live.

    A dedicated caller rather than :func:`_post_internal_auth` because the
    liveness route speaks a ``{live: boolean}`` envelope with HTTP 200 for both
    verdicts — the shared helper's ``valid``-discriminator handling would read
    every such body as a 401. Fails closed with a 503 on any ambiguity —
    network error, non-200 status, or a body without a boolean ``live`` — so an
    introspection outage can never be read as "still live".

    Args:
        session_id (str): The verified JWT's ``sid`` claim. Never logged.
        user_id (str): The verified JWT's ``sub`` claim; must own the session.

    Returns:
        bool: ``True`` when the session belongs to the user and is still live,
            ``False`` when it is gone or expired.

    Raises:
        HTTPException: 503 (fail closed) on a network error, an unexpected
            status, or a malformed body.
    """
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


def require_scope(auth: AuthResult, required: ApiKeyScope) -> None:
    """Refuse an API key whose scope does not cover ``required``.

    The single rule behind every scope refusal on this service, so 403 is raised
    in exactly one place.

    A user credential always passes. Scope is a property of a key; a signed-in
    member's authority is their project role, which is checked where roles are
    checked. Only a ``kind="api_key"`` result has a scope to check, and
    fabricating the narrow one for a user would turn an admin-scoped route into
    one no person could call.

    Scopes are ordered (``read < ingest < admin``), so a key passes when its
    level is at least ``required``'s.

    403, not 401: the key is genuine, so sending the caller back to
    re-authenticate with a credential that will never work is a worse answer than
    naming what it lacks. The status and the body are the control plane's,
    verbatim: :data:`READ_ONLY_SCOPE_DETAIL` for a ``read`` key refused an
    ``ingest`` requirement, :data:`INSUFFICIENT_SCOPE_DETAIL` for any key
    (``read`` included) refused an ``admin`` one.

    Args:
        auth (AuthResult): The resolved credential.
        required (ApiKeyScope): The scope the route requires.

    Returns:
        None: The request may proceed.

    Raises:
        HTTPException: 403 when an API key's scope does not cover ``required``.
    """
    if auth.kind != "api_key":
        return
    # The control plane's rule (``resolveApiKeyProject``): compare by order. The
    # scope is narrowed again here so a result built without one (None) is read
    # as ``ingest``, never as anything wider.
    scope = parse_scope(auth.scope)
    if API_KEY_SCOPE_ORDER[scope] >= API_KEY_SCOPE_ORDER[required]:
        return
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        # The read-only message is for a read key refused a write. Where admin is
        # required, every lesser key — read included — gets the admin message, so
        # a read key on an admin read (``GET /api-keys``) is not told "read-only"
        # as if that were the reason.
        detail=(
            READ_ONLY_SCOPE_DETAIL
            if scope == "read" and required == "ingest"
            else INSUFFICIENT_SCOPE_DETAIL
        ),
    )


async def require_ingest_key_scope(auth: KeyAuth) -> None:
    """Require an ``ingest``-scoped (or wider) key on a key-only public route.

    Not needed to protect a write: the central :func:`enforce_key_scope`, run by
    both key-accepting stamp functions, already applies the ``ingest`` floor to
    every key request that is not a read. Use this only on a route that must
    require ``ingest`` regardless of method — for example a GET that should stay
    closed to ``read`` keys. Shares the cached inner credential with the stamped
    annotation, like :func:`require_admin_key_scope`.

    Args:
        auth (AuthResult): The resolved API-key credential.

    Returns:
        None: The request may proceed.

    Raises:
        HTTPException: 403 when the key is ``read``-scoped.
    """
    require_scope(auth, "ingest")


async def require_admin_key_scope(auth: KeyAuth) -> None:
    """Require an ``admin``-scoped key on a key-only public route.

    Depend on this alongside :data:`KeyStampedAuth`; both resolve through the same
    inner :func:`authenticate_api_key`, which FastAPI caches per request, so the
    credential costs one round-trip to the control plane rather than two.

    Args:
        auth (AuthResult): The resolved API-key credential, supplied by FastAPI
            via the same inner dependency the stamped annotation uses.

    Returns:
        None: The request may proceed.

    Raises:
        HTTPException: 403 when the key is not ``admin``-scoped.
    """
    require_scope(auth, "admin")
