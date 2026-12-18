"""Public keyset feed of project label assignments, filtered by ClickHouse trace eligibility."""

import asyncio
import base64
import binascii
import logging
import re
from datetime import UTC, datetime

from fastapi import APIRouter, HTTPException, Query, Request, Response, status
from fastapi.exceptions import RequestValidationError

from rest.rate_limit import (
    BUCKET_READ,
    is_request_rate_limit_exempt,
    key_read,
    limiter,
    resolve_limit,
)
from rest.retention import get_retention_cutoff
from rest.routers.labels_common import (
    LABEL_TIME_PATTERN,
    MAX_LABEL_LENGTH,
    MAX_LABEL_TARGET_ID_LENGTH,
    LabelFeedRow,
    LabelTargetId,
    fetch_label_feed_page,
)
from rest.routers.public.deps import DualStampedAuth
from rest.schemas.public import PublicLabel, PublicLabelListResponse
from rest.services.trace_reader import get_trace_reader_service
from rest.sql_utils import to_utc_naive

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/public", tags=["Labels"])

MAX_LABEL_PAGE_SIZE = 500
MAX_LABEL_TRACE_IDS = 100
_LABEL_TIME = re.compile(LABEL_TIME_PATTERN)


def _encode_cursor(row: LabelFeedRow) -> str:
    raw = f"{row.create_time}|{row.id}".encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _invalid_cursor(cursor: str) -> RequestValidationError:
    return RequestValidationError(
        [
            {
                "type": "value_error",
                "loc": ("query", "cursor"),
                "msg": "Invalid cursor",
                "input": cursor,
            }
        ]
    )


def _decode_cursor(cursor: str) -> tuple[str, str]:
    """Return the ``(create_time, id)`` of the last scanned row."""
    try:
        raw = base64.b64decode(
            cursor + "=" * (-len(cursor) % 4), altchars=b"-_", validate=True
        ).decode()
    except (binascii.Error, UnicodeDecodeError, ValueError) as e:
        raise _invalid_cursor(cursor) from e
    create_time, sep, label_id = raw.partition("|")
    if (
        not sep
        or not _LABEL_TIME.match(create_time)
        or not 0 < len(label_id) <= MAX_LABEL_TARGET_ID_LENGTH
    ):
        raise _invalid_cursor(cursor)
    try:
        datetime.fromisoformat(create_time)
    except ValueError as e:
        raise _invalid_cursor(cursor) from e
    return create_time, label_id


def _label_time(value: datetime | None, param: str) -> str | None:
    """Format a caller bound as UTC microsecond text."""
    if value is None:
        return None
    try:
        return to_utc_naive(value).isoformat(timespec="microseconds")
    except OverflowError as e:
        raise RequestValidationError(
            [
                {
                    "type": "value_error",
                    "loc": ("query", param),
                    "msg": "Time is out of range in UTC",
                    "input": value.isoformat(),
                }
            ]
        ) from e


async def _eligible_rows(
    rows: list[LabelFeedRow], project_id: str, billing_plan: str
) -> list[LabelFeedRow]:
    """Keep rows whose trace is non-evaluation customer traffic within retention."""
    trace_ids = sorted({row.trace_id for row in rows})
    # Empty list would drop the trace filter instead of matching nothing.
    if not trace_ids:
        return []
    try:
        service = get_trace_reader_service()
        eligible = set(
            await asyncio.to_thread(
                service.matching_trace_ids,
                trace_ids,
                project_id=project_id,
                name=None,
                user_id=None,
                start_after=get_retention_cutoff(billing_plan),
                end_before=None,
                search_query=None,
                filters=[],
                include_evaluations=False,
            )
        )
    except Exception as e:
        logger.exception("Failed to check label traces in project %s", project_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to check label traces",
        ) from e
    return [row for row in rows if row.trace_id in eligible]


def _serialize(row: LabelFeedRow) -> PublicLabel:
    return PublicLabel(
        id=row.id,
        trace_id=row.trace_id,
        span_id=row.span_id or None,
        value=row.value,
        source="human" if row.source == "HUMAN" else "sdk",
        create_time=datetime.fromisoformat(row.create_time).replace(tzinfo=UTC),
    )


@router.get(
    "/labels",
    operation_id="list_labels",
    response_model=PublicLabelListResponse,
    summary="List label assignments",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def list_labels(
    request: Request,
    response: Response,
    auth: DualStampedAuth,
    trace_id: list[LabelTargetId] | None = Query(
        None,
        max_length=MAX_LABEL_TRACE_IDS,
        description=f"Only labels on these traces (repeatable, at most {MAX_LABEL_TRACE_IDS}).",
    ),
    created_after: datetime | None = Query(
        None,
        description="Only labels applied at or after this time (ISO 8601, inclusive; "
        "UTC when no offset is given).",
    ),
    created_before: datetime | None = Query(
        None,
        description="Only labels applied before this time (ISO 8601, exclusive; "
        "UTC when no offset is given).",
    ),
    value: str | None = Query(
        None,
        min_length=1,
        max_length=MAX_LABEL_LENGTH,
        # Label names are stored trimmed, so padded values can never match.
        pattern=r"^\S(?:.*\S)?$",
        description="Only labels with exactly this name.",
    ),
    limit: int = Query(
        100, ge=1, le=MAX_LABEL_PAGE_SIZE, description="Most labels to return in one page."
    ),
    cursor: str | None = Query(
        None,
        max_length=512,
        description="The next_cursor of the previous page. Send the same filters with it.",
    ),
) -> PublicLabelListResponse:
    """List the project's label assignments, oldest applied first.

    Keep reading until `next_cursor` is null. Pages may contain fewer than `limit`
    items while `next_cursor` is set when traces are skipped (evaluations, out of
    retention, or deleted). Labels from the last 30 seconds are held back; poll with
    an overlapping `created_after` and dedupe on `id`.
    Removed labels do not appear in the feed.
    """
    after = _decode_cursor(cursor) if cursor is not None else None
    scope = {
        "trace_ids": trace_id,
        "value": value,
        "created_after": _label_time(created_after, "created_after"),
        "created_before": _label_time(created_before, "created_before"),
    }

    page = await fetch_label_feed_page(auth.project_id, limit=limit, after=after, **scope)
    kept = await _eligible_rows(page.labels, auth.project_id, auth.billing_plan)
    last = page.labels[-1] if page.labels else None
    # One top-up read caps total rows scanned per request at 2 * limit.
    if page.has_more and last is not None and len(kept) < limit:
        page = await fetch_label_feed_page(
            auth.project_id,
            limit=limit - len(kept),
            after=(last.create_time, last.id),
            **scope,
        )
        kept += await _eligible_rows(page.labels, auth.project_id, auth.billing_plan)
        last = page.labels[-1] if page.labels else last

    return PublicLabelListResponse(
        data=[_serialize(row) for row in kept],
        next_cursor=_encode_cursor(last) if page.has_more and last is not None else None,
    )
