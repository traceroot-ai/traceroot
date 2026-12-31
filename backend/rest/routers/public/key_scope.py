"""Access-key scope parsing, ordering, and 403 enforcement."""

from fastapi import HTTPException, Request, status

from rest.routers.public.auth_core import (
    ApiKeyScope as ApiKeyScope,
)
from rest.routers.public.auth_core import (
    AuthResult,
    is_read_request,
)

API_KEY_SCOPE_ORDER: dict[ApiKeyScope, int] = {"read": 0, "ingest": 1, "admin": 2}

# Matches control-plane 403 text in frontend/ui/src/lib/public-auth.ts.
INSUFFICIENT_SCOPE_DETAIL = (
    "This API key is scoped to telemetry ingestion and cannot manage project settings."
)

READ_ONLY_SCOPE_DETAIL = (
    "This API key is read-only: it can read project data but cannot send telemetry, "
    "make changes, or manage project settings."
)

# Capability handshake sent to validate-api-key so older backends are refused `read` keys.
ACCEPTED_SCOPES = ("read",)


def parse_scope(value: object) -> ApiKeyScope:
    """Narrow a reported scope, failing closed to ``ingest``."""
    if value == "read":
        return "read"
    if value == "admin":
        return "admin"
    return "ingest"


def require_scope(auth: AuthResult, required: ApiKeyScope) -> None:
    """Raise 403 if an API key's scope does not cover ``required``; non-key credentials pass."""
    if auth.kind != "api_key":
        return
    scope = parse_scope(auth.scope)
    if API_KEY_SCOPE_ORDER[scope] >= API_KEY_SCOPE_ORDER[required]:
        return
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail=READ_ONLY_SCOPE_DETAIL if scope == "read" else INSUFFICIENT_SCOPE_DETAIL,
    )


def enforce_key_scope(request: Request, auth: AuthResult) -> None:
    """Enforce the method-derived key scope floor (``read`` for reads, ``ingest`` otherwise)."""
    require_scope(auth, "read" if is_read_request(request) else "ingest")
