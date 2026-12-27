"""Member-authorized detector replay submission and bounded result reads."""

import asyncio

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import ValidationError

from rest.rate_limit import (
    BUCKET_READ,
    BUCKET_WRITE,
    is_request_rate_limit_exempt,
    key_read,
    key_write,
    limiter,
    resolve_limit,
)
from rest.routers.public.account_write import (
    _WRITE_ERROR_RESPONSES,
    _envelope,
    _send_internal_write,
    _write_service_error,
)
from rest.routers.public.deps import AccountStampedAuth
from rest.routers.public.request_body import CappedBodyRoute
from rest.schemas.detector_replay import (
    CreateDetectorReplayRequest,
    CreateDetectorReplayResponse,
    ReadDetectorReplayResponse,
)
from shared.config import settings

router = APIRouter(prefix="/public", tags=["Detectors"], route_class=CappedBodyRoute)


async def enqueue_replay(replay_id: str) -> None:
    """The committed replay is the durable source; retrying POST repairs a lost enqueue."""
    from bullmq import Queue

    queue = Queue("detector-replay", {"connection": settings.redis.url})
    try:
        async with asyncio.timeout(5):
            await queue.add(
                "replay",
                {"replayId": replay_id},
                {"jobId": replay_id, "attempts": 1, "removeOnComplete": 1000, "removeOnFail": True},
            )
    finally:
        try:
            async with asyncio.timeout(2):
                await queue.close()
        except (TimeoutError, ConnectionError):
            pass


@router.post(
    "/detector-replays",
    operation_id="create_detector_replay",
    status_code=202,
    response_model=CreateDetectorReplayResponse,
    responses=_WRITE_ERROR_RESPONSES,
    summary="Replay a detector judgment on a frozen trace dataset",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_WRITE, key_func=key_write, exempt_when=is_request_rate_limit_exempt
)
async def create_detector_replay(
    request: Request,
    response: Response,
    auth: AccountStampedAuth,
    payload: CreateDetectorReplayRequest,
) -> CreateDetectorReplayResponse:
    """Requires member account authorization; SDK ingest keys cannot launch inference."""
    data = await _send_internal_write(
        "POST",
        "/api/internal/write/detector-replays",
        _envelope(
            auth,
            projectId=payload.project_id,
            detectorId=payload.detector_id,
            datasetVersionId=payload.dataset_version_id,
            idempotencyKey=payload.idempotency_key,
        ),
    )
    try:
        result = CreateDetectorReplayResponse.model_validate(data)
    except ValidationError as exc:
        raise _write_service_error() from exc
    if result.status == "queued":
        try:
            await enqueue_replay(result.replay_id)
        except Exception as exc:
            raise HTTPException(
                status_code=503,
                detail="Replay retained but enqueue unavailable; retry with the same idempotency key",
            ) from exc
    return result


@router.get(
    "/detector-replays/{replay_id}",
    operation_id="read_detector_replay",
    response_model=ReadDetectorReplayResponse,
    responses=_WRITE_ERROR_RESPONSES,
    summary="Read a detector replay without rerunning it",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def read_detector_replay(
    request: Request,
    response: Response,
    auth: AccountStampedAuth,
    replay_id: str,
    project_id: str = Query(min_length=1, max_length=128),
    limit: int = Query(default=50, ge=1, le=100),
    cursor: str | None = Query(default=None, max_length=128),
) -> ReadDetectorReplayResponse:
    """Returns source-linked decisions and explicit failures, never expected labels."""
    if not replay_id or len(replay_id) > 128:
        raise HTTPException(status_code=404, detail="Replay not found")
    data = await _send_internal_write(
        "POST",
        "/api/internal/write/detector-replays/read",
        _envelope(auth, projectId=project_id, replayId=replay_id, limit=limit, cursor=cursor),
    )
    try:
        return ReadDetectorReplayResponse.model_validate(data)
    except ValidationError as exc:
        raise _write_service_error() from exc
