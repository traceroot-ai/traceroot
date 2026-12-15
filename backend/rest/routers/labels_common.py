"""Shared label eligibility and app trace-filter lookup."""

import asyncio
import logging
from collections.abc import Callable
from typing import Literal

import httpx
from fastapi import HTTPException, status
from pydantic import BaseModel, Field, StrictBool, ValidationError

from rest.retention import enforce_retention_by_time
from rest.routers.internal_read_proxy import service_error
from rest.services.trace_reader import get_trace_reader_service
from shared.config import settings

logger = logging.getLogger(__name__)

MAX_LABEL_LENGTH = 100
LABEL_LOOKUP_TIMEOUT_S = 10
# A label's create_time as the label service sends it: UTC, microsecond precision.
LABEL_TIME_PATTERN = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$"


async def require_label_target(
    project_id: str, trace_id: str, span_id: str | None, billing_plan: str
) -> None:
    """Require an existing production trace or a span in that trace within retention."""
    try:
        service = get_trace_reader_service()
        start_time = await asyncio.to_thread(
            service.get_label_target_start_time, project_id, trace_id, span_id
        )
    except Exception as e:
        logger.exception("Failed to verify label target in project %s", project_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to verify label target",
        ) from e
    if start_time is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Label target not found")
    enforce_retention_by_time(billing_plan, start_time)


class LabeledTraceIds(BaseModel):
    """Project-scoped parent trace IDs returned by the label service."""

    trace_ids: list[str] = Field(alias="traceIds")
    overflow: StrictBool


async def find_labeled_trace_ids(
    project_id: str,
    value: str,
    *,
    trace_ids: list[str] | None = None,
    after_trace_id: str | None = None,
) -> LabeledTraceIds:
    """Look up a page of distinct label assignments in the Postgres control plane."""
    params: dict[str, str | list[str]] = {"projectId": project_id, "value": value}
    if after_trace_id is not None:
        params["afterTraceId"] = after_trace_id
    if trace_ids:
        params["traceId"] = trace_ids
    try:
        async with httpx.AsyncClient(timeout=LABEL_LOOKUP_TIMEOUT_S) as client:
            response = await client.get(
                f"{settings.traceroot_ui_url.rstrip('/')}/api/internal/labels",
                params=params,
                headers={"X-Internal-Secret": settings.internal_api_secret},
            )
        response.raise_for_status()
        return LabeledTraceIds.model_validate_json(response.content)
    except (httpx.HTTPError, ValidationError) as e:
        upstream_status = e.response.status_code if isinstance(e, httpx.HTTPStatusError) else None
        logger.error(
            "Label lookup failed in project %s: %s (upstream status: %s)",
            project_id,
            type(e).__name__,
            upstream_status,
        )
        raise service_error("Label") from e


async def resolve_labeled_trace_ids(
    project_id: str,
    value: str,
    trace_ids: list[str] | None,
    limit: int,
    match_batch: Callable[[list[str]], list[str]],
) -> list[str]:
    """Resolve a bounded label filter against the live trace scope when it could exceed the cap."""
    requested_ids = set(trace_ids) if trace_ids is not None else None
    after_trace_id = None
    seen_cursors: set[str] = set()
    matched: set[str] = set()
    try:
        async with asyncio.timeout(LABEL_LOOKUP_TIMEOUT_S):
            while True:
                batch = await find_labeled_trace_ids(
                    project_id, value, trace_ids=trace_ids, after_trace_id=after_trace_id
                )
                next_trace_id = batch.trace_ids[-1] if batch.trace_ids else None
                if batch.overflow:
                    if next_trace_id is None or next_trace_id in seen_cursors:
                        logger.error(
                            "Label lookup repeated an invalid cursor for project %s", project_id
                        )
                        raise service_error("Label")
                    seen_cursors.add(next_trace_id)
                # A control plane on the prior version can ignore requested IDs.
                candidates = batch.trace_ids
                if requested_ids is not None:
                    candidates = [trace_id for trace_id in candidates if trace_id in requested_ids]
                if after_trace_id is None and not batch.overflow and len(candidates) <= limit:
                    # The trace list applies the remaining scope to the IDs itself.
                    return candidates
                if candidates:
                    matched.update(await asyncio.to_thread(match_batch, candidates))
                if len(matched) > limit or not batch.overflow:
                    return sorted(matched)
                after_trace_id = next_trace_id
    except TimeoutError as e:
        logger.error("Label lookup exceeded its time budget in project %s", project_id)
        raise service_error("Label") from e


class LabelFeedRow(BaseModel):
    """One label assignment from the label service's keyset feed.

    ``create_time`` is UTC text with microseconds, as Postgres stores it. It stays
    text so a cursor built from it compares exactly against the stored value.
    """

    id: str
    trace_id: str = Field(alias="traceId")
    span_id: str = Field(alias="spanId")
    value: str
    source: Literal["HUMAN", "SDK"]
    create_time: str = Field(alias="createTime", pattern=LABEL_TIME_PATTERN)


class LabelFeedPage(BaseModel):
    """A page of label assignments, oldest first by ``(create_time, id)``."""

    labels: list[LabelFeedRow]
    has_more: StrictBool = Field(alias="hasMore")


async def fetch_label_feed_page(
    project_id: str,
    *,
    limit: int,
    trace_ids: list[str] | None = None,
    value: str | None = None,
    created_after: str | None = None,
    created_before: str | None = None,
    after: tuple[str, str] | None = None,
) -> LabelFeedPage:
    """Read one keyset page of the project's label assignments from the Postgres control plane.

    Times are UTC text with microseconds; ``after`` is the ``(create_time, id)`` of
    the last row already read.
    """
    params: dict[str, str | list[str]] = {"projectId": project_id, "limit": str(limit)}
    if trace_ids:
        params["traceId"] = trace_ids
    if value is not None:
        params["value"] = value
    if created_after is not None:
        params["createdAfter"] = created_after
    if created_before is not None:
        params["createdBefore"] = created_before
    if after is not None:
        params["afterTime"], params["afterId"] = after
    try:
        async with httpx.AsyncClient(timeout=LABEL_LOOKUP_TIMEOUT_S) as client:
            response = await client.get(
                f"{settings.traceroot_ui_url.rstrip('/')}/api/internal/labels/feed",
                params=params,
                headers={"X-Internal-Secret": settings.internal_api_secret},
            )
    except httpx.HTTPError as e:
        logger.error("Label feed read failed in project %s: %s", project_id, type(e).__name__)
        raise service_error("Label") from e
    # The label service validates the same filters; a refusal is the caller's request,
    # not an outage, so it stays a client error.
    if response.status_code == status.HTTP_400_BAD_REQUEST:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Invalid label feed request",
        )
    try:
        response.raise_for_status()
        return LabelFeedPage.model_validate_json(response.content)
    except (httpx.HTTPError, ValidationError) as e:
        upstream_status = e.response.status_code if isinstance(e, httpx.HTTPStatusError) else None
        logger.error(
            "Label feed read failed in project %s: %s (upstream status: %s)",
            project_id,
            type(e).__name__,
            upstream_status,
        )
        raise service_error("Label") from e
