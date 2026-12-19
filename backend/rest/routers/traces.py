"""Trace query endpoints (user-authenticated, not public API)."""

import asyncio
import logging
from collections.abc import Iterator
from datetime import datetime
from functools import partial
from typing import Annotated, Literal

from botocore.response import StreamingBody
from fastapi import APIRouter, HTTPException, Query, Request, Response, status
from fastapi.responses import StreamingResponse
from pydantic import StringConstraints

from rest.projection import (
    FIELDS_PARAM_DESC,
    SKELETON,
    InvalidFieldsError,
    hydrate_span_io,
    resolve_span_fields,
)
from rest.rate_limit import (
    BUCKET_READ,
    is_request_rate_limit_exempt,
    key_read,
    limiter,
    resolve_limit,
)
from rest.retention import (
    clamp_retention_window,
    enforce_retention_by_time,
    get_retention_cutoff,
)
from rest.routers.deps import RateLimitedProjectAccess
from rest.routers.labels_common import MAX_LABEL_LENGTH, resolve_labeled_trace_ids
from rest.schemas.traces import (
    FilterFieldsResponse,
    FilterValuesResponse,
    MetadataKeysResponse,
    SpanIOResponse,
    TraceDetailResponse,
    TraceListResponse,
)
from rest.services.filters import columns as filter_columns
from rest.services.filters.translate import parse_filters_param
from rest.services.s3 import get_s3_service
from rest.services.trace_discovery import get_trace_discovery_service
from rest.services.trace_reader import get_trace_reader_service
from shared.attachments import (
    ALLOWED_IMAGE_MIME_TYPES,
    attachment_key,
    find_attachment_refs,
    is_attachment_hash,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/projects/{project_id}/traces", tags=["Traces"])

# Cap on repeated ?trace_ids= values on the list endpoint — a signal hands back a
# bounded set of member traces, never an open-ended id list.
MAX_TRACE_IDS = 100

# A query-param trace id, non-empty like every other id this endpoint accepts.
_TraceIdParam = Annotated[str, StringConstraints(min_length=1)]


@router.get("/exists")
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def traces_exist(
    request: Request,
    response: Response,
    project_id: str,
    _access: RateLimitedProjectAccess,
):
    """Check if a project has ever ingested traces (bypasses retention).

    Returns a boolean — no trace data is exposed, so retention gating
    is intentionally skipped. Used by the frontend onboarding probe.
    """
    service = get_trace_reader_service()
    return {"exists": service.has_traces(project_id)}


@router.get("", response_model=TraceListResponse)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def list_traces(
    request: Request,
    response: Response,
    project_id: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
    page: int = Query(0, ge=0, description="Page number (0-indexed)"),
    limit: int = Query(50, ge=1, le=200, description="Items per page"),
    name: str | None = Query(None, description="Filter by trace name (partial match)"),
    user_id: str | None = Query(None, description="Filter by user ID (exact match)"),
    trace_ids: list[_TraceIdParam] | None = Query(
        None,
        max_length=MAX_TRACE_IDS,
        description="Return only these trace ids (repeatable, e.g. ?trace_ids=a&trace_ids=b), "
        "still subject to the caller's plan retention window like any other lookup.",
    ),
    start_after: datetime | None = Query(None, description="Filter traces after this timestamp"),
    end_before: datetime | None = Query(None, description="Filter traces before this timestamp"),
    search_query: str | None = Query(
        None, description="Search trace_id, name, session_id, user_id"
    ),
    filters: str | None = Query(
        None, description="URL-encoded JSON array of {field, op, value} filter predicates"
    ),
    include_evaluations: bool = Query(
        False,
        description="Include traces produced by offline-evaluation runs, "
        "which are excluded by default.",
    ),
    span_time_basis: Literal["span_start", "span_end"] = Query(
        "span_start",
        description="How start_after/end_before select traces. 'span_start' (default) "
        "selects traces by trace start time. 'span_end' selects traces with a "
        "completed span in the window, as alert evaluation does; both bounds "
        "are then required.",
    ),
):
    """List traces for a project with pagination and filtering.

    ``trace_ids`` looks up a known, bounded set of traces (e.g. the member traces
    of a signal), but the lookup still stays inside the caller's plan retention
    window: the same clamp applied to every other read here also narrows an
    id-only request, so a trace older than the plan's cutoff is omitted even
    when it is named explicitly. An explicit ``start_after``/``end_before`` can
    only narrow that window further, and ``filters`` bring their usual default
    lookback.
    """
    # Parse + validate filters before the DB try-block so a bad predicate surfaces as a
    # 422 rather than being swallowed by the broad 500 handler below.
    if span_time_basis == "span_end" and (start_after is None or end_before is None):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="span_end time basis requires both start_after and end_before",
        )
    start_after, end_before = clamp_retention_window(_access.billing_plan, start_after, end_before)
    try:
        parsed_filters = parse_filters_param(filters, allow_label=True)
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(e)) from e

    label_field = filter_columns.LABEL_FILTER_COLUMN.name
    label_filters = [predicate for predicate in parsed_filters if predicate.field == label_field]
    label = None
    if label_filters:
        values = label_filters[0].value
        if (
            len(label_filters) != 1
            or len(values) != 1
            or not 1 <= len(values[0].strip()) <= MAX_LABEL_LENGTH
        ):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="Select one project label",
            )

        label = values[0]
        parsed_filters = [
            predicate for predicate in parsed_filters if predicate.field != label_field
        ]
        include_evaluations = False

    scope = {
        "project_id": project_id,
        "name": name,
        "user_id": user_id,
        "start_after": start_after,
        "end_before": end_before,
        "search_query": search_query,
        "filters": parsed_filters,
        "include_evaluations": include_evaluations,
    }
    if span_time_basis != "span_start":
        scope["span_time_basis"] = span_time_basis
        # The end-keyed lookback must stop at the plan's cutoff. The service
        # caps its scan at this instant and keeps the trace row (so the alert
        # population is intact) while withholding older payload/aggregates.
        scope["retention_cutoff"] = get_retention_cutoff(_access.billing_plan)
    try:
        service = get_trace_reader_service()
        if label is not None:
            trace_ids = await resolve_labeled_trace_ids(
                project_id,
                label,
                trace_ids,
                MAX_TRACE_IDS,
                partial(service.matching_trace_ids, **scope),
            )
            if len(trace_ids) > MAX_TRACE_IDS:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail=f"This label matches more than {MAX_TRACE_IDS} traces in the current filters",
                )
            if not trace_ids:
                return {"data": [], "meta": {"page": page, "limit": limit, "total": 0}}

        # Off the event loop: clickhouse-connect is synchronous, and this is the widest
        # scan the dashboard issues (a filtered list runs a page query and a count query
        # back to back, both capped at the shared execution timeout). Awaiting it inline
        # would stall every other request in the process — the REST service runs a single
        # uvicorn worker, single replica, so there is no second process to absorb it.
        result = await asyncio.to_thread(
            service.list_traces,
            page=page,
            limit=limit,
            trace_ids=trace_ids,
            **scope,
        )
        return result
    except HTTPException:
        raise
    except Exception as e:
        logger.exception(f"Error listing traces: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to list traces",
        ) from e


@router.get("/filter-fields", response_model=FilterFieldsResponse)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_filter_fields(
    request: Request,
    response: Response,
    project_id: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
):
    """Serialize the filter field registry that drives the filter dropdown.

    Python is the single source of truth for filterable columns, so the frontend
    holds no second column list.

    Args:
        project_id (str): Project from the path; scopes access (the field set itself
            is the same for every project).
        _access (RateLimitedProjectAccess): Validates access and sets rate-limit identity.

    Returns:
        FilterFieldsResponse: One entry per registry column with its UI metadata.
    """
    return {
        "fields": [
            {
                "field": c.name,
                "label": c.label,
                "type": c.type,
                "level": c.level,
                "operators": list(c.operators),
                "value_source": c.value_source,
                "enum_values": list(c.enum_values),
                "integer": c.is_integer,
                "requires_key": c.requires_key,
            }
            for c in (
                *filter_columns.FILTER_COLUMNS[:1],
                filter_columns.LABEL_FILTER_COLUMN,
                *filter_columns.FILTER_COLUMNS[1:],
            )
        ]
    }


@router.get("/filter-values/{field}", response_model=FilterValuesResponse)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_filter_values(
    request: Request,
    response: Response,
    project_id: str,
    field: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
    start_after: datetime | None = Query(
        None, description="Only consider spans starting at or after this timestamp"
    ),
    end_before: datetime | None = Query(
        None, description="Only consider spans starting before this timestamp"
    ),
    span_time_basis: Literal["span_start", "span_end"] = Query(
        "span_start",
        description="How the window selects spans. 'span_end' (used by alert "
        "trace links) suggests values from spans that COMPLETED in the window, "
        "with the plan retention cutoff bounding the lookback.",
    ),
):
    """Distinct values for an open-ended categorical filter field.

    Only fields the registry marks as distinct-query (model_name, environment) are
    listable; static-enum and numeric fields are rejected.
    The field is resolved through the registry before it reaches SQL, so it can never
    be a raw client-supplied column name.

    Args:
        project_id (str): Project that owns the spans; server-bound for isolation.
        field (str): The categorical field to enumerate.
        _access (RateLimitedProjectAccess): Validates access and sets rate-limit identity.
        start_after (datetime | None): Lower bound on span start time (active window).
        end_before (datetime | None): Upper bound on span start time (active window),
            symmetric with ``start_after`` so options match the list's window.

    Returns:
        FilterValuesResponse: Distinct values ordered by descending frequency.

    Raises:
        HTTPException: 422 if ``span_end`` is requested without both window bounds,
            404 if the field is not in the registry, 400 if it is not a
            distinct-query categorical.
    """
    # Validate BEFORE the retention clamp: a finite plan silently fills in a missing
    # start_after, which would otherwise mask the caller's invalid request.
    if span_time_basis == "span_end" and (start_after is None or end_before is None):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="span_end time basis requires both start_after and end_before",
        )
    start_after, end_before = clamp_retention_window(_access.billing_plan, start_after, end_before)
    column = filter_columns.get_column(field)
    if column is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Unknown filter field: {field}",
        )
    if column.value_source != filter_columns.ValueSource.DISTINCT_QUERY:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Field '{field}' does not support distinct-value listing",
        )

    service = get_trace_discovery_service()
    values = service.get_distinct_span_values(
        project_id=project_id,
        column=column.name,
        start_after=start_after,
        end_before=end_before,
        span_time_basis=span_time_basis,
        retention_cutoff=(
            get_retention_cutoff(_access.billing_plan) if span_time_basis == "span_end" else None
        ),
    )
    return {"field": field, "values": values}


@router.get("/metadata-keys", response_model=MetadataKeysResponse)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_metadata_keys(
    request: Request,
    response: Response,
    project_id: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
    start_after: datetime | None = Query(
        None,
        description="Only consider traces and spans starting at or after this timestamp",
    ),
    end_before: datetime | None = Query(
        None, description="Only consider traces and spans starting before this timestamp"
    ),
    span_time_basis: Literal["span_start", "span_end"] = Query(
        "span_start",
        description="How the window selects spans. 'span_end' (used by alert "
        "trace links) suggests keys from spans that COMPLETED in the window, "
        "with the plan retention cutoff bounding the lookback.",
    ),
):
    """Metadata keys seen on the window's traces and spans, by descending frequency.

    The discovery answer behind the metadata filter's key combobox, its one consumer. It
    covers both scopes the SDK can attach metadata at: a key set on the trace and a key
    set on a span are disjoint key spaces, so answering from one table alone would leave
    the other's keys unsuggestable, while a filter on either is equally valid. Unlike
    ``/filter-values/{field}`` there is no field to resolve and nothing to reject: a key
    binds as a parameter, so this list only suggests, and an unlisted key stays filterable
    by typing it.

    Args:
        project_id (str): Project that owns the traces and spans; server-bound for
            isolation.
        _access (RateLimitedProjectAccess): Validates access and sets rate-limit identity.
        start_after (datetime | None): Lower bound on trace and span start time (active
            window). An omitted bound is defaulted to a fixed lookback, never scanned
            all-time.
        end_before (datetime | None): Upper bound on trace and span start time (active
            window), symmetric with ``start_after`` so keys match the list's window.

    Returns:
        MetadataKeysResponse: Keys with occurrence counts, by descending frequency.

    Raises:
        HTTPException: 422 if ``span_end`` is requested without both window bounds.
    """
    # Same contract as the trace list: end-keyed discovery needs both edges of the
    # window, and the retention clamp must not hide a missing bound.
    if span_time_basis == "span_end" and (start_after is None or end_before is None):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="span_end time basis requires both start_after and end_before",
        )
    start_after, end_before = clamp_retention_window(_access.billing_plan, start_after, end_before)
    service = get_trace_discovery_service()
    # Off the event loop, same reasoning as the trace list: the key scan arrayJoins over
    # mapKeys on both tables' base rows, so it is the heaviest of the discovery reads, and
    # the 30s cache does not protect the first caller.
    keys = await asyncio.to_thread(
        service.get_distinct_metadata_keys,
        project_id=project_id,
        start_after=start_after,
        end_before=end_before,
        span_time_basis=span_time_basis,
        retention_cutoff=(
            get_retention_cutoff(_access.billing_plan) if span_time_basis == "span_end" else None
        ),
    )
    return {"keys": keys}


@router.get("/{trace_id}", response_model=TraceDetailResponse)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_trace(
    request: Request,
    response: Response,
    project_id: str,
    trace_id: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
    fields: str | None = Query(None, description=FIELDS_PARAM_DESC),
    source: Literal["detector", "agent", "user"] | None = Query(
        None,
        description=(
            "'detector' reads detector self-traces, 'agent' reads agent (RCA/chat) traces; "
            "omitted or 'user' reads customer traffic only"
        ),
    ),
):
    """Get a single trace for a project.

    Defaults to the lightweight ``skeleton`` projection (no per-span I/O) — the
    dashboard relies on this for sub-MB payloads. Non-interactive callers (e.g.
    the agent trace download) pass ``fields=full`` to regain per-span
    input/output/metadata in a single read.

    Args:
        project_id (str): Project that owns the trace; scopes the read.
        trace_id (str): Trace to fetch.
        _access (RateLimitedProjectAccess): Dependency that validates the user's
            access to the project and sets rate-limit identity; not used directly.
        fields (str | None): Comma-separated projection groups (e.g. ``io``,
            ``metadata``) or an alias (``skeleton``/``full``). ``None`` selects
            the default `skeleton` projection.
        source (Literal["detector", "agent", "user"] | None): "detector"
            restricts the read to detector self-traces, "agent" to agent
            (RCA/chat) traces. "user" and None both restrict it to customer
            traffic — internal telemetry is opt-in, so omitting the parameter
            never widens the read.

    Returns:
        TraceDetailResponse: The trace with span skeletons, plus per-span I/O
            when the projection requests it.

    Raises:
        HTTPException: 400 if `fields` is invalid, 404 if the trace is missing.
    """
    try:
        groups = resolve_span_fields(fields, default=SKELETON)
    except InvalidFieldsError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from e

    service = get_trace_reader_service()
    # Off the event loop, same reasoning as the trace list: both reads below are
    # synchronous ClickHouse queries, and with ``fields=full`` (the agent's trace
    # download) they decode every span's I/O, which takes seconds for a large trace.
    trace = await asyncio.to_thread(
        service.get_trace, project_id=project_id, trace_id=trace_id, source=source
    )

    if not trace:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Trace not found",
        )

    enforce_retention_by_time(_access.billing_plan, trace.get("trace_start_time"))

    await asyncio.to_thread(
        hydrate_span_io, service, trace, project_id=project_id, trace_id=trace_id, groups=groups
    )
    return trace


@router.get("/{trace_id}/spans/{span_id}/io", response_model=SpanIOResponse)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_span_io(
    request: Request,
    response: Response,
    project_id: str,
    trace_id: str,
    span_id: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
):
    """Get full input/output/metadata for a single span on demand."""
    service = get_trace_reader_service()
    try:
        trace_start = service.get_trace_start_time(project_id, trace_id)
        if trace_start is None:
            # No root span yet: judge retention by the trace's earliest span, so a
            # missing root never lets expired I/O through. Unscoped, like this read.
            trace_start = await asyncio.to_thread(
                service.get_trace_earliest_span_time, project_id, trace_id
            )
        enforce_retention_by_time(_access.billing_plan, trace_start)

        result = service.get_span_io(
            project_id=project_id,
            trace_id=trace_id,
            span_id=span_id,
        )

        if not result:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Span not found",
            )

        return result
    except HTTPException:
        raise
    except Exception as e:
        logger.exception(f"Error getting span I/O: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to get span I/O",
        ) from e


# Span fields an attachment reference may sit in. A hash is served only when one of
# these references it, so a caller can't fetch an image by guessing its hash.
_ATTACHMENT_FIELDS = ("input", "output", "metadata")
_ATTACHMENT_CHUNK_BYTES = 64 * 1024
# An image is span data like any other, so neither the browser nor a proxy keeps a
# copy past the retention check that served it.
_ATTACHMENT_HEADERS = {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "inline",
}


def _stream_and_close(body: StreamingBody) -> Iterator[bytes]:
    """Yield an object body in chunks, closing it however the response ends."""
    try:
        yield from body.iter_chunks(_ATTACHMENT_CHUNK_BYTES)
    finally:
        body.close()


@router.get("/{trace_id}/spans/{span_id}/attachments/{attachment_hash}")
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_span_attachment(
    request: Request,
    response: Response,
    project_id: str,
    trace_id: str,
    span_id: str,
    attachment_hash: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
):
    """Stream an image that this span's input, output or metadata references.

    Reads customer spans only, since an internal span may quote another trace's
    reference. 403 outside the retention window; 404 unless the span references a
    stored image.
    """
    if not is_attachment_hash(attachment_hash):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found")

    service = get_trace_reader_service()
    try:
        trace_start = await asyncio.to_thread(
            service.get_trace_start_time, project_id, trace_id, customer_only=True
        )
        if trace_start is None:
            # No root span yet, or none at all: judge retention by the trace's earliest
            # span instead, so a missing root never lets an expired image through.
            trace_start = await asyncio.to_thread(
                service.get_trace_earliest_span_time, project_id, trace_id, customer_only=True
            )
            if trace_start is None:
                # The trace has no span, so nothing can reference the image.
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Span not found")
        enforce_retention_by_time(_access.billing_plan, trace_start)

        span_io = await asyncio.to_thread(
            service.get_span_io,
            project_id=project_id,
            trace_id=trace_id,
            span_id=span_id,
            customer_only=True,
        )
        if not span_io:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Span not found")

        if not any(
            attachment_hash in find_attachment_refs(span_io.get(field))
            for field in _ATTACHMENT_FIELDS
        ):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found"
            )

        stored = await asyncio.to_thread(
            get_s3_service().get_object_stream, attachment_key(project_id, attachment_hash)
        )
        if stored is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found"
            )
        if stored.content_type not in ALLOWED_IMAGE_MIME_TYPES:
            stored.body.close()
            logger.warning(
                f"Attachment {attachment_hash} in project {project_id} is stored as "
                f"{stored.content_type!r}, not an allowed image type"
            )
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found"
            )
    except HTTPException:
        raise
    except Exception as e:
        logger.exception(f"Error getting span attachment: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to get span attachment",
        ) from e

    headers = dict(_ATTACHMENT_HEADERS)
    if stored.content_length is not None:
        headers["Content-Length"] = str(stored.content_length)
    return StreamingResponse(
        _stream_and_close(stored.body), media_type=stored.content_type, headers=headers
    )
