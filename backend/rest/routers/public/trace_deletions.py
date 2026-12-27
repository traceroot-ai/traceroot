"""Delete one user's trace data in the authenticating key's project.

``POST /api/v1/public/trace-deletions`` requests it and ``GET
/api/v1/public/trace-deletions/{deletion_id}`` reports its progress. Both need an
``admin``-scoped key. The deletion runs in the background
(``rest/services/trace_deletion.py``).
"""

import asyncio
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field

from db.clickhouse.client import get_clickhouse_client
from rest.rate_limit import (
    BUCKET_READ,
    BUCKET_WRITE,
    is_request_rate_limit_exempt,
    key_read,
    key_write,
    limiter,
    resolve_limit,
)
from rest.routers.public.deps import KeyStampedAuth, require_admin_key_scope
from rest.routers.public.request_body import CappedBodyRoute
from rest.schemas.eval import ErrorResponse
from rest.services.trace_deletion_requests import get_deletion, request_deletion

router = APIRouter(prefix="/public/trace-deletions", tags=["Traces"], route_class=CappedBodyRoute)

AdminScope = Annotated[None, Depends(require_admin_key_scope)]

_FORBIDDEN = {"model": ErrorResponse, "description": "The API key is not admin-scoped"}

DeletionStatus = Literal["pending", "deleting", "done"]

DESCRIPTION = """\
Request the deletion of one user's trace data in this project. Needs an `admin` API key.

The request covers only the user's traces stored when it is made, including any that are
rewritten later, with their spans, detector runs and findings, signal assignments, RCAs,
signal hits and labels. It also deletes the agent traces of the detectors and RCAs that
ran on those traces, and of the follow-up turns in those RCAs' chat sessions. The turns
themselves stay, with their text blanked.

Nothing is deleted until the traces have had nothing written to them for 6 hours and no
detector or RCA work on them is pending. Usage that was already counted stays counted by
the hour: a period that starts and ends on the hour, after the last write to these traces,
reads the same as before, and any other period can read lower afterwards. Two rare cases
can read higher: data sent for these traces after deletion starts, and a trace id that
another project in the workspace also stores.

The request leaves this data in place:

- Raw ingest batches. By default, batches under `events/ingest/` expire after 7 days and
  failed ones under `events/failed/` after 30. Batches that older versions stored under
  `events/otel/` are kept.
- Attachments.
- `spans_old`.
- `usage_log`, which keeps each span's project, source, trace id and span id for about
  62 days (it expires a whole UTC day at a time), with no user id or content, so that usage
  already counted stays counted.
- Signal titles, criteria and anchor text taken from the user's hits.
- Dataset test cases copied from the user's traces.
- Chat sessions, Loop runs and memories, and their agent traces.
- The digest's agent trace.
- SDK label receipts.

If a request for the same user is already open, the response is that request. Traces
sent after a request is made are not covered by it. Once it is done, make a new request
for them.

Only a hash of the user id is kept, and it is cleared once the request is done.

The response is `202 Accepted`. Poll `GET /api/v1/public/trace-deletions/{id}` for progress.\
"""


class TraceDeletionRequest(BaseModel):
    # An unknown field, a trace id say, is refused rather than ignored: ignoring it
    # would still delete every trace of the user.
    model_config = ConfigDict(extra="forbid")

    user_id: str = Field(
        min_length=1,
        description="The user id your traces carry, set with the SDK's user id. Sent in the body, never the URL.",
    )


class TraceDeletionAccepted(BaseModel):
    id: str = Field(description="The request id. Use it to read the request's progress.")
    status: DeletionStatus = Field(
        description="`pending` until the deletion starts, `deleting` while it runs, `done` once it has finished."
    )
    requested_at: datetime = Field(description="When the request was made, in UTC.")


class TraceDeletion(TraceDeletionAccepted):
    completed_at: datetime | None = Field(
        default=None, description="When the deletion finished, in UTC; null until then."
    )
    traces: int | None = Field(
        default=None,
        description="How many of the user's traces the request covers; null until they are found.",
    )


@router.post(
    "",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=TraceDeletionAccepted,
    responses={403: _FORBIDDEN},
    operation_id="request_trace_deletion",
    summary="Request deletion of a user's traces",
    description=DESCRIPTION,
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_WRITE, key_func=key_write, exempt_when=is_request_rate_limit_exempt
)
async def request_trace_deletion(
    request: Request,
    response: Response,
    body: TraceDeletionRequest,
    auth: KeyStampedAuth,
    _scope: AdminScope,
) -> TraceDeletionAccepted:
    view = await asyncio.to_thread(
        request_deletion, auth.project_id, auth.workspace_id, body.user_id, get_clickhouse_client()
    )
    return TraceDeletionAccepted(id=view.id, status=view.status, requested_at=view.requested_at)


@router.get(
    "/{deletion_id}",
    response_model=TraceDeletion,
    responses={
        403: _FORBIDDEN,
        404: {
            "model": ErrorResponse,
            "description": "No such deletion in this project",
        },
    },
    operation_id="get_trace_deletion",
    summary="Get the progress of a trace deletion",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_trace_deletion(
    request: Request,
    response: Response,
    deletion_id: str,
    auth: KeyStampedAuth,
    _scope: AdminScope,
) -> TraceDeletion:
    """Report a deletion request's status and how many traces it covers. Needs an `admin` API key."""
    view = await asyncio.to_thread(get_deletion, auth.project_id, deletion_id)
    if view is None:
        raise HTTPException(status_code=404, detail="Trace deletion not found")
    return TraceDeletion(
        id=view.id,
        status=view.status,
        requested_at=view.requested_at,
        completed_at=view.completed_at,
        traces=view.traces,
    )
