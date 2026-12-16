"""Access-key scope for the public API: parsing, ordering and the 403 refusals."""

from typing import Literal

from fastapi import HTTPException, Request, status

from rest.routers.public.auth_core import AuthResult
from rest.routers.public.oauth_access import is_read_request

# What an access key is allowed to do. Three ordered levels rather than a
# permission matrix, and the vocabulary is the control plane's: these are the
# strings stored in ``access_keys.scope`` and reported by ``validate-api-key``, so
# the two sides cannot drift (frontend/ui/src/lib/api-key-scope.ts).
#
# ``read`` is a key that can read project data but not write it — for exports,
# BI tools, scripts and CI that only need to look: no telemetry, no labels, no
# dataset or evaluation writes. ``ingest`` is the
# credential an instrumented application carries. It travels to wherever that
# application runs — into CI, containers and images — so it may send telemetry
# and read, and nothing else. ``admin`` is everything the project allows,
# including managing the project's keys.
#
# Each level includes the one below it (``read < ingest < admin``); compare them
# with :data:`API_KEY_SCOPE_ORDER`, never by equality.
ApiKeyScope = Literal["read", "ingest", "admin"]

API_KEY_SCOPE_ORDER: dict[str, int] = {"read": 0, "ingest": 1, "admin": 2}


# The body the control plane answers an under-scoped key with, character for
# character (``requireApiKeyProject`` in lib/public-auth.ts). Both layers
# enforce and a caller must not be able to tell which one refused it; a
# difference in wording would be precisely that tell, so this string is asserted
# against the control plane's own source by test_public_key_scope.py.
INSUFFICIENT_SCOPE_DETAIL = (
    "This API key is scoped to telemetry ingestion and cannot manage project settings."
)

# The body for every refusal of a ``read`` key — a write, or an admin route
# (even an admin read such as ``GET /api-keys``). One message, worded to be true
# in both cases; the one above would tell a read-only key holder that their key
# can ingest. Pinned to the control plane's ``read_only`` text (``requireApiKeyProject``
# and ``requireEvalApiKeyProject``) by test_public_key_scope.py, for the same
# reason as the one above.
READ_ONLY_SCOPE_DETAIL = (
    "This API key is read-only: it can read project data but cannot send telemetry, "
    "make changes, or manage project settings."
)

# Sent to ``validate-api-key`` so the control plane knows this build enforces the
# ``read`` scope. A control plane that stores a ``read`` key answers ``valid: false``
# to a caller that does not send it, so a REST image older than ``read`` refuses
# such a key (401) instead of narrowing it to ``ingest`` — which can write.
ACCEPTED_SCOPES = ("read",)


def parse_scope(value: object) -> ApiKeyScope:
    """Narrow a reported scope, failing closed to ``ingest``.

    The Python mirror of ``parseScope()`` in ``lib/api-key-scope.ts``, and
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
    verbatim: :data:`READ_ONLY_SCOPE_DETAIL` for any refused ``read`` key,
    whatever was required, and :data:`INSUFFICIENT_SCOPE_DETAIL` for an
    ``ingest`` key refused an ``admin`` requirement.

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
        # One message for every refusal of a read key, whatever was required:
        # the ingestion message would be false for it.
        detail=READ_ONLY_SCOPE_DETAIL if scope == "read" else INSUFFICIENT_SCOPE_DETAIL,
    )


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
