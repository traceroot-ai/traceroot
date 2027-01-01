"""Project-scoped public Loop writes, proxied to the Next.js write service."""

from typing import Any

from fastapi import APIRouter, Request, Response
from pydantic import ValidationError

from rest.rate_limit import (
    BUCKET_WRITE,
    is_request_rate_limit_exempt,
    key_write,
    limiter,
    resolve_limit,
)
from rest.routers.loop_read_common import loop_detail_from_internal, loop_run_from_internal
from rest.routers.public.account_write import (
    _WRITE_ERROR_RESPONSES,
    DeleteProjectId,
    DeleteReason,
    _camel,
    _deleted,
    _envelope,
    _patch_body,
    _resource_path,
    _send_internal_write,
    _write_service_error,
)
from rest.routers.public.deps import AccountStampedAuth
from rest.routers.public.request_body import CappedBodyRoute
from rest.schemas.eval import ErrorResponse
from rest.schemas.public_write import (
    CreateLoopRequest,
    CreateLoopResponse,
    DeleteLoopResponse,
    LoopScheduleRequest,
    LoopStatusRequest,
    RunLoopRequest,
    RunLoopResponse,
    UpdateLoopRequest,
    UpdateLoopResponse,
)

router = APIRouter(prefix="/public", tags=["Loops"], route_class=CappedBodyRoute)


def _schedule_body(schedule: LoopScheduleRequest) -> dict[str, Any]:
    """Map a schedule to the write service's camelCase shape (only the kind's keys)."""
    return {_camel(name): value for name, value in schedule.model_dump(exclude_none=True).items()}


def _loop_update_response(data: dict[str, Any]) -> UpdateLoopResponse:
    """Translate an internal Loop update envelope (edit or status) to the public response."""
    try:
        return UpdateLoopResponse(
            updated=data["updated"],
            changed=data["changed"],
            loop=loop_detail_from_internal(data["loop"]),
        )
    except (KeyError, TypeError, ValidationError, AttributeError) as e:
        raise _write_service_error() from e


@router.post(
    "/loops",
    operation_id="create_loop",
    response_model=CreateLoopResponse,
    responses={
        **_WRITE_ERROR_RESPONSES,
        409: {
            "model": ErrorResponse,
            "description": (
                "Name already in use, the project has reached its Loop limit, "
                "or the Loop was deleted during the write"
            ),
        },
    },
    summary="Create a Loop",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_WRITE, key_func=key_write, exempt_when=is_request_rate_limit_exempt
)
async def create_loop(
    request: Request,
    response: Response,
    auth: AccountStampedAuth,
    payload: CreateLoopRequest,
) -> CreateLoopResponse:
    """Create a Loop in a project the authenticated user can write to (MEMBER or higher)."""
    body = _envelope(
        auth,
        projectId=payload.project_id,
        name=payload.name,
        instructions=payload.instructions,
        schedule=_schedule_body(payload.schedule),
    )
    # Unset optionals stay out of the body, as on create_detector.
    optionals = {
        "dryRun": payload.dry_run,
        "lookbackHours": payload.lookback_hours,
        "model": payload.model,
        "provider": payload.provider,
        "source": payload.source,
    }
    body.update({key: value for key, value in optionals.items() if value is not None})
    data = await _send_internal_write("POST", "/api/internal/write/loops", body)
    try:
        return CreateLoopResponse(
            created=data["created"], loop=loop_detail_from_internal(data["loop"])
        )
    except (KeyError, TypeError, ValidationError, AttributeError) as e:
        raise _write_service_error() from e


@router.patch(
    "/loops/{loop_id}",
    operation_id="update_loop",
    response_model=UpdateLoopResponse,
    responses={
        **_WRITE_ERROR_RESPONSES,
        409: {
            "model": ErrorResponse,
            "description": "Name already in use, or the Loop was deleted during the write",
        },
    },
    summary="Edit a Loop",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_WRITE, key_func=key_write, exempt_when=is_request_rate_limit_exempt
)
async def update_loop(
    request: Request,
    response: Response,
    auth: AccountStampedAuth,
    loop_id: str,
    payload: UpdateLoopRequest,
) -> UpdateLoopResponse:
    """Edit a Loop; fields left out are untouched."""
    body = _patch_body(auth, payload)
    if "schedule" in body:
        body["schedule"] = _schedule_body(payload.schedule)
    data = await _send_internal_write("PATCH", _resource_path("loops", loop_id), body)
    return _loop_update_response(data)


@router.patch(
    "/loops/{loop_id}/status",
    operation_id="set_loop_status",
    response_model=UpdateLoopResponse,
    responses={
        **_WRITE_ERROR_RESPONSES,
        409: {"model": ErrorResponse, "description": "The Loop was deleted during the write"},
    },
    summary="Pause or resume a Loop",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_WRITE, key_func=key_write, exempt_when=is_request_rate_limit_exempt
)
async def set_loop_status(
    request: Request,
    response: Response,
    auth: AccountStampedAuth,
    loop_id: str,
    payload: LoopStatusRequest,
) -> UpdateLoopResponse:
    """Pause or resume a Loop; setting the status it already has changes nothing."""
    data = await _send_internal_write(
        "PATCH", _resource_path("loops", loop_id, "/status"), _patch_body(auth, payload)
    )
    return _loop_update_response(data)


@router.delete(
    "/loops/{loop_id}",
    operation_id="delete_loop",
    response_model=DeleteLoopResponse,
    responses=_WRITE_ERROR_RESPONSES,
    summary="Delete a Loop",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_WRITE, key_func=key_write, exempt_when=is_request_rate_limit_exempt
)
async def delete_loop(
    request: Request,
    response: Response,
    auth: AccountStampedAuth,
    loop_id: str,
    project_id: DeleteProjectId,
    reason: DeleteReason,
) -> DeleteLoopResponse:
    """Delete a Loop and its runs; its hidden detector and signals stay."""
    data = await _send_internal_write(
        "DELETE",
        _resource_path("loops", loop_id),
        _envelope(auth, projectId=project_id, reason=reason),
    )
    try:
        return DeleteLoopResponse(
            deleted=data["deleted"], reason=data["reason"], loop=_deleted(data["loop"])
        )
    except (KeyError, TypeError, ValidationError, AttributeError) as e:
        raise _write_service_error() from e


@router.post(
    "/loops/{loop_id}/runs",
    operation_id="run_loop",
    response_model=RunLoopResponse,
    responses={
        **_WRITE_ERROR_RESPONSES,
        409: {
            "model": ErrorResponse,
            "description": (
                "A run is already in progress, the Loop is paused, "
                "or the Free plan's Loop runs are used up"
            ),
        },
    },
    summary="Run a Loop now",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_WRITE, key_func=key_write, exempt_when=is_request_rate_limit_exempt
)
async def run_loop(
    request: Request,
    response: Response,
    auth: AccountStampedAuth,
    loop_id: str,
    payload: RunLoopRequest,
) -> RunLoopResponse:
    """Queue a run of a Loop now."""
    data = await _send_internal_write(
        "POST",
        _resource_path("loops", loop_id, "/runs"),
        _envelope(auth, projectId=payload.project_id),
    )
    try:
        return RunLoopResponse(created=data["created"], run=loop_run_from_internal(data["run"]))
    except (KeyError, TypeError, ValidationError, AttributeError) as e:
        raise _write_service_error() from e
