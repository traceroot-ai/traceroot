"""Loop reads via the Next.js internal routes, plus mappers the write proxies reuse."""

import logging
from typing import Any

from fastapi import HTTPException
from pydantic import ValidationError

from rest.routers.internal_read_proxy import post_internal_read, service_error
from rest.schemas.common import PaginationMeta
from rest.schemas.public import (
    LoopCapacity,
    LoopDetail,
    LoopListMeta,
    LoopMemoryNote,
    LoopRun,
    LoopRunModel,
    LoopSchedule,
    LoopSummary,
    PublicLoopListResponse,
    PublicLoopMemoryResponse,
    PublicLoopRunListResponse,
)

logger = logging.getLogger(__name__)

_SERVICE = "Loop"
_LOOPS_PATH = "/api/internal/project-loops"
_RUNS_PATH = "/api/internal/project-loop-runs"
_MEMORY_PATH = "/api/internal/project-loop-memory"

# Everything a malformed upstream item can raise while being mapped.
_MALFORMED = (KeyError, TypeError, ValidationError, AttributeError)


def _loop_service_error() -> HTTPException:
    """Build the controlled 503 for an ambiguous Loop service response."""
    return service_error(_SERVICE)


def loop_run_from_internal(run: Any) -> LoopRun:
    """Build the public run from one camelCase run (``runToPublic``)."""
    model_used = run["modelUsed"]
    return LoopRun(
        id=run["id"],
        loop_id=run["loopId"],
        seq=run["seq"],
        trigger=run["trigger"],
        slot_at=run["slotAt"],
        status=run["status"],
        attempts=run["attempts"],
        started_at=run["startedAt"],
        finished_at=run["finishedAt"],
        summary=run["summary"],
        finding_keys=run["findingKeys"],
        traces_read=run["tracesRead"],
        tool_calls=run["toolCalls"],
        agent_status=run["agentStatus"],
        model_used=None
        if model_used is None
        else LoopRunModel(
            model=model_used.get("model"),
            provider=model_used.get("provider"),
            source=model_used.get("source"),
        ),
        cost_usd=run["costUsd"],
        error=run["error"],
        create_time=run["createTime"],
    )


def _summary_fields(loop: Any) -> dict[str, Any]:
    """Map one camelCase Loop from an internal route to :class:`LoopSummary` kwargs."""
    schedule = loop["schedule"]
    last_run = loop["lastRun"]
    return {
        "id": loop["id"],
        "name": loop["name"],
        "template": loop["template"],
        "schedule": LoopSchedule(
            kind=schedule["kind"],
            interval_hours=schedule.get("intervalHours"),
            hour=schedule.get("hour"),
            weekday=schedule.get("weekday"),
            timezone=schedule.get("timezone"),
        ),
        "status": loop["status"],
        "dry_run": loop["dryRun"],
        "model": loop["model"],
        "provider": loop["provider"],
        "source": loop["source"],
        "lookback_hours": loop["lookbackHours"],
        "detector_id": loop["detectorId"],
        "next_run_at": loop["nextRunAt"],
        "last_run_at": loop["lastRunAt"],
        "failure_streak": loop["failureStreak"],
        "create_time": loop["createTime"],
        "update_time": loop["updateTime"],
        "last_run": None if last_run is None else loop_run_from_internal(last_run),
        "run_count": loop["runCount"],
        "avg_cost_usd": loop["avgCostUsd"],
        "signal_count": loop["signalCount"],
    }


def loop_detail_from_internal(loop: Any) -> LoopDetail:
    """Build the public detail from one camelCase Loop (reads and write receipts)."""
    return LoopDetail(**_summary_fields(loop), instructions=loop["instructions"])


async def list_loops_page(
    project_id: str, limit: int, page: int, search_query: str | None
) -> PublicLoopListResponse:
    """List a project's Loops (oldest first) with the project's Loop capacity."""
    payload: dict[str, Any] = {"projectId": project_id, "limit": limit, "page": page}
    if search_query:
        payload["searchQuery"] = search_query
    data = await post_internal_read(_LOOPS_PATH, payload, service=_SERVICE)
    loops = data.get("loops")
    meta = data.get("meta")
    if not isinstance(loops, list) or not isinstance(meta, dict):
        logger.error("Loop service returned a malformed listing body")
        raise _loop_service_error()
    try:
        capacity = meta["capacity"]
        return PublicLoopListResponse(
            data=[LoopSummary(**_summary_fields(loop)) for loop in loops],
            meta=LoopListMeta(
                page=meta["page"],
                limit=meta["limit"],
                total=meta["total"],
                capacity=LoopCapacity(used=capacity["used"], max=capacity["max"]),
            ),
        )
    except _MALFORMED as e:
        raise _loop_service_error() from e


async def get_loop_detail(project_id: str, loop_id: str) -> LoopDetail:
    """Fetch one Loop of the project; a Loop outside it is the route's 404."""
    data = await post_internal_read(
        _LOOPS_PATH, {"projectId": project_id, "loopId": loop_id}, service=_SERVICE
    )
    try:
        return loop_detail_from_internal(data["loop"])
    except _MALFORMED as e:
        raise _loop_service_error() from e


async def list_loop_runs_page(
    project_id: str,
    loop_id: str,
    limit: int,
    page: int,
    status: str | None,
    signal_id: str | None,
) -> PublicLoopRunListResponse:
    """List a Loop's runs (newest first), optionally by status or by a signal it recorded."""
    payload: dict[str, Any] = {
        "projectId": project_id,
        "loopId": loop_id,
        "limit": limit,
        "page": page,
    }
    if status:
        payload["status"] = status
    if signal_id:
        payload["signalId"] = signal_id
    data = await post_internal_read(_RUNS_PATH, payload, service=_SERVICE)
    runs = data.get("runs")
    meta = data.get("meta")
    if not isinstance(runs, list) or not isinstance(meta, dict):
        logger.error("Loop service returned a malformed run listing body")
        raise _loop_service_error()
    try:
        return PublicLoopRunListResponse(
            data=[loop_run_from_internal(run) for run in runs],
            meta=PaginationMeta(page=meta["page"], limit=meta["limit"], total=meta["total"]),
        )
    except _MALFORMED as e:
        raise _loop_service_error() from e


async def get_loop_run_detail(project_id: str, loop_id: str, run_id: str) -> LoopRun:
    """Fetch one run of a Loop of the project."""
    data = await post_internal_read(
        _RUNS_PATH,
        {"projectId": project_id, "loopId": loop_id, "runId": run_id},
        service=_SERVICE,
    )
    try:
        return loop_run_from_internal(data["run"])
    except _MALFORMED as e:
        raise _loop_service_error() from e


async def list_loop_memory_notes(
    project_id: str, include_expired: bool, limit: int
) -> PublicLoopMemoryResponse:
    """List the project's Loop memory notes, newest first."""
    data = await post_internal_read(
        _MEMORY_PATH,
        {"projectId": project_id, "includeExpired": include_expired, "limit": limit},
        service=_SERVICE,
    )
    notes = data.get("notes")
    if not isinstance(notes, list):
        logger.error("Loop service returned a malformed memory body")
        raise _loop_service_error()
    try:
        return PublicLoopMemoryResponse(
            data=[
                LoopMemoryNote(
                    id=note["id"],
                    key=note["key"],
                    content=note["content"],
                    loop_id=note["loopId"],
                    loop_name=note["loopName"],
                    expires_at=note["expiresAt"],
                    expired=note["expired"],
                    updated_by_run_id=note["updatedByRunId"],
                    update_time=note["updateTime"],
                )
                for note in notes
            ]
        )
    except _MALFORMED as e:
        raise _loop_service_error() from e
