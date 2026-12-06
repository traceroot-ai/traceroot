"""Public read API for Loops, their runs and the project's Loop memory."""

from typing import Literal

from fastapi import APIRouter, Query, Request, Response

from rest.rate_limit import (
    BUCKET_READ,
    is_request_rate_limit_exempt,
    key_read,
    limiter,
    resolve_limit,
)
from rest.routers.loop_read_common import (
    get_loop_detail,
    get_loop_run_detail,
    list_loop_memory_notes,
    list_loop_runs_page,
    list_loops_page,
)
from rest.routers.public.deps import DualStampedAuth
from rest.schemas.public import (
    LoopDetail,
    LoopRun,
    PublicLoopListResponse,
    PublicLoopMemoryResponse,
    PublicLoopRunListResponse,
)

# Mirrors LOOP_RUN_STATUSES in frontend/packages/core/src/loops/contracts.ts.
LoopRunStatus = Literal[
    "pending",
    "running",
    "succeeded",
    "quiet",
    "failed",
    "timed_out",
    "skipped_blocked",
    "skipped_paused",
    "skipped_no_traces",
]

router = APIRouter(prefix="/public", tags=["Loops"])


@router.get("/loops", response_model=PublicLoopListResponse, operation_id="list_loops")
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def list_loops(
    request: Request,
    response: Response,
    auth: DualStampedAuth,
    limit: int = Query(50, ge=1, le=200, description="Items per page"),
    page: int = Query(0, ge=0, le=10_000, description="0-based page index"),
    search_query: str | None = Query(
        None, max_length=200, description="Case-insensitive substring match on the Loop name"
    ),
) -> PublicLoopListResponse:
    """List the Loops in the caller's project (oldest first) with its capacity."""
    return await list_loops_page(auth.project_id, limit, page, search_query)


@router.get("/loops/{loop_id}", response_model=LoopDetail, operation_id="get_loop")
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_loop(
    request: Request,
    response: Response,
    auth: DualStampedAuth,
    loop_id: str,
) -> LoopDetail:
    """Get one Loop of the caller's project with its instructions."""
    return await get_loop_detail(auth.project_id, loop_id)


@router.get(
    "/loops/{loop_id}/runs", response_model=PublicLoopRunListResponse, operation_id="list_loop_runs"
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def list_loop_runs(
    request: Request,
    response: Response,
    auth: DualStampedAuth,
    loop_id: str,
    limit: int = Query(50, ge=1, le=200, description="Items per page"),
    page: int = Query(0, ge=0, le=10_000, description="0-based page index"),
    status: LoopRunStatus | None = Query(None, description="Only runs with this status"),
    signal_id: str | None = Query(None, description="Only runs that recorded this signal"),
) -> PublicLoopRunListResponse:
    """List a Loop's runs (newest first)."""
    return await list_loop_runs_page(auth.project_id, loop_id, limit, page, status, signal_id)


@router.get("/loops/{loop_id}/runs/{run_id}", response_model=LoopRun, operation_id="get_loop_run")
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_loop_run(
    request: Request,
    response: Response,
    auth: DualStampedAuth,
    loop_id: str,
    run_id: str,
) -> LoopRun:
    """Get one run of a Loop of the caller's project."""
    return await get_loop_run_detail(auth.project_id, loop_id, run_id)


@router.get(
    "/loop-memory", response_model=PublicLoopMemoryResponse, operation_id="list_loop_memory"
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def list_loop_memory(
    request: Request,
    response: Response,
    auth: DualStampedAuth,
    include_expired: bool = Query(False, description="Include notes past their expiry"),
    limit: int = Query(50, ge=1, le=200, description="Most notes to return"),
) -> PublicLoopMemoryResponse:
    """List the memory notes the project's Loops share (newest first)."""
    return await list_loop_memory_notes(auth.project_id, include_expired, limit)
