"""Public whoami endpoint: resolve an API key to its project/workspace identity.

Powers the CLI's `login` (validate + confirm) and `status` commands. Returns
identity plus both hosts so the CLI stays single-host: ``host`` is the API host
the client reached, ``ui_base_url`` is where trace links point.

It also reports the key's scope. Scope is otherwise only discoverable by being
refused, which is the right answer for a route and the wrong one for a decision
taken before any route is called — a client deciding whether to write a key into
a file that outlives the run should not have to exercise a privileged endpoint to
find out whether it is privileged. Reporting it to the key's own holder discloses
nothing they could not already establish that way.

``/check`` is the MCP server's credential probe: it takes every credential the
tools take, answers whether the backend accepts it, and names its holder (the
person's name and email, looked up on this call only, or the API key's name) and
its project (name and UI link).
"""

from typing import Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel

from rest.rate_limit import (
    BUCKET_READ,
    is_request_rate_limit_exempt,
    key_read,
    limiter,
    resolve_limit,
)
from rest.routers.public.auth_core import post_internal_auth
from rest.routers.public.deps import DualStampedAuth, KeyStampedAuth
from rest.routers.public.key_scope import parse_scope
from rest.schemas.public import WhoamiResponse
from rest.url_utils import build_project_url, build_workspace_integrations_url
from shared.config import settings
from shared.enums import MemberRole

router = APIRouter(prefix="/public/whoami", tags=["Whoami"])


@router.get("", response_model=WhoamiResponse, operation_id="whoami")
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def whoami(request: Request, response: Response, auth: KeyStampedAuth) -> WhoamiResponse:
    """Return the identity the authenticated API key maps to."""
    ui_base_url = settings.traceroot_public_ui_url.rstrip("/")
    # `host` reflects the request's Host header (the API host the client
    # reached). It is only echoed back, never used server-side — but it is
    # client-controllable unless a trusted proxy validates Host, so consumers
    # should treat it as informational.
    return WhoamiResponse(
        project_id=auth.project_id,
        project_name=auth.project_name,
        workspace_id=auth.workspace_id,
        workspace_name=auth.workspace_name,
        key_name=auth.key_name,
        key_hint=auth.key_hint,
        # Narrowed through the same function the enforcement path uses, rather
        # than reported raw. The two must agree: a holder told `admin` and then
        # refused as `ingest` is worse than either answer alone. This route is
        # key-only, so `auth.scope` is always populated — routing it through
        # `parse_scope` costs nothing and means a credential that somehow
        # carries none is reported as what it would in fact be allowed, not as
        # a 500. (A user credential carries no scope; were this route ever to
        # accept one, it would need an answer of its own rather than this.)
        key_scope=parse_scope(auth.scope),
        host=str(request.base_url).rstrip("/"),
        ui_base_url=ui_base_url,
        integrations_url=build_workspace_integrations_url(ui_base_url, auth.workspace_id),
    )


class CredentialIdentity(BaseModel):
    """Who holds an accepted credential, as far as the backend knows; unknowns are null.

    A person (``user``/``oauth``) is named by ``user_id``/``name``/``email``; an
    API key, which records no creator, only by ``api_key_name``.
    """

    user_id: str | None
    name: str | None
    email: str | None
    api_key_name: str | None


class CredentialCheckResponse(BaseModel):
    """An accepted credential's class, the project it resolved to and its holder.

    ``project_name`` is null when the backend could not learn it; ``project_url``
    is the project's page in the app, for a person to open. ``can_write`` is
    whether an MCP connection may make the changes the server offers: an OAuth
    token whose scope and every live consent allow it, held by a MEMBER or
    higher. It is false for every other credential.
    """

    kind: Literal["api_key", "user", "oauth"]
    project_id: str
    project_name: str | None
    project_url: str
    identity: CredentialIdentity
    can_write: bool


# The roles the write services let make the changes an MCP connection offers.
_WRITER_ROLES = frozenset({MemberRole.MEMBER.value, MemberRole.ADMIN.value})


# Not in the public spec: a contract with the MCP server, not a tool.
@router.get("/check", response_model=CredentialCheckResponse, include_in_schema=False)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def check_credential(
    request: Request, response: Response, auth: DualStampedAuth
) -> CredentialCheckResponse:
    """Report whether the backend accepts a credential, and who holds it.

    The answer is the read routes' answer, so it is about the credential alone:
    401 when it is invalid, expired or revoked (an OAuth grant is checked live),
    403 when it is genuine but has no access, 400 when a user credential names
    no ``project_id``. For a person's credential, their name and email are
    looked up here, not carried in every access answer, together with the
    project's name (an API key's answer already carries it); a person who no
    longer exists is 401. ``can_write`` tells the MCP server whether to offer
    its writes on this connection.

    Args:
        request (Request): The incoming request (rate-limit bookkeeping).
        response (Response): The outgoing response (rate-limit headers).
        auth (DualStampedAuth): The resolved credential.

    Returns:
        CredentialCheckResponse: The credential's class, project, holder and
            whether an MCP connection can write.
    """
    person: dict = {}
    if auth.user_id:
        person = await post_internal_auth(
            "/api/internal/user-identity",
            {"userId": auth.user_id, "projectId": auth.project_id},
            log_label="user identity",
            invalid_detail="Invalid token",
        )
    return CredentialCheckResponse(
        kind=auth.kind,
        project_id=auth.project_id,
        project_name=auth.project_name or person.get("projectName"),
        project_url=build_project_url(settings.traceroot_public_ui_url, auth.project_id),
        identity=CredentialIdentity(
            user_id=auth.user_id,
            name=person.get("name"),
            email=person.get("email"),
            api_key_name=auth.key_name,
        ),
        can_write=auth.kind == "oauth" and auth.write_granted and auth.role in _WRITER_ROLES,
    )
