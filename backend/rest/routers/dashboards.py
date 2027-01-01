"""Widget query endpoints for project dashboards.

Dashboard/widget CRUD lives in Next.js API routes (Prisma/Postgres, same as
detectors). This router only executes queries against ClickHouse and exposes
the field registry that drives the builder UI.
"""

import asyncio
import logging
from datetime import datetime

from fastapi import APIRouter, HTTPException, Query, Request, Response, status

from rest.rate_limit import (
    BUCKET_READ,
    is_request_rate_limit_exempt,
    key_read,
    limiter,
    resolve_limit,
)
from rest.retention import clamp_retention_window
from rest.routers.dashboard_read_common import run_widget_query_page
from rest.routers.deps import RateLimitedProjectAccess
from rest.routers.public.request_body import CappedBodyRoute
from rest.schemas.dashboards import WidgetQueryRequest, WidgetQueryResponse
from rest.schemas.traces import FilterValuesResponse
from rest.services.trace_discovery import get_trace_discovery_service
from rest.services.widget_registry import REGISTRY, registry_schema

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/projects/{project_id}/widgets", tags=["Dashboards"], route_class=CappedBodyRoute
)


@router.get("/field-values/{view}/{field}", response_model=FilterValuesResponse)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_widget_field_values(
    request: Request,
    response: Response,
    project_id: str,
    view: str,
    field: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
    start_time: datetime | None = Query(
        None, description="Only consider rows whose event time is at or after this timestamp"
    ),
    end_time: datetime | None = Query(
        None, description="Only consider rows whose event time is before this timestamp"
    ),
):
    """Distinct stored values for a string field, for the builder's value dropdowns.

    Reuses the trace-filter distinct-values scan (deduped, time-bounded, cached).
    The view and field resolve through the widget registry before any SQL, so a
    raw client-supplied column name can never reach a query.

    Args:
        project_id (str): Project that owns the data; server-bound for isolation.
        view (str): The widget view (``spans`` or ``traces``) whose table is scanned.
        field (str): The string dimension to enumerate.
        _access (RateLimitedProjectAccess): Validates access and sets rate-limit identity.
        start_time (datetime | None): Lower bound of the active dashboard window.
        end_time (datetime | None): Upper bound (exclusive) of the active window.

    Returns:
        FilterValuesResponse: Distinct values ordered by descending frequency.

    Raises:
        HTTPException: 404 for an unknown view or field, 400 for a field that is
            not an enumerable string dimension (numeric measures, ``count``,
            ``trace_id``, keyed maps).
    """
    view_def = REGISTRY.get(view)
    if view_def is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Unknown widget view: {view}",
        )
    field_def = view_def.fields.get(field)
    if field_def is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Unknown field '{field}' for view '{view}'",
        )
    # Enumerable, not merely typed "string": type alone admits `trace_id`, whose
    # enumeration is a GROUP BY over the highest-cardinality column in `spans` for a
    # dropdown nothing would open. Keyed fields are refused rather than scanned.
    if field_def.type != "string" or not field_def.filter_ops or field_def.requires_key:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Field '{field}' does not support distinct-value listing",
        )

    # Retention gate: pull an out-of-window start up to the plan's cutoff so a
    # widget can't enumerate values from data older than the plan allows
    # (mirrors the list endpoints; unlimited plans pass through unchanged).
    start_time, end_time = clamp_retention_window(_access.billing_plan, start_time, end_time)

    service = get_trace_discovery_service()
    # String dims declare their expr over the view's source table columns, so it
    # feeds the distinct scan directly. An expr naming a base-relation alias
    # instead would not resolve here, which is why the registry writes them so.
    # The scan itself is synchronous ClickHouse, and a string field can be a
    # GROUP BY over a high-cardinality column, so it runs off the only worker.
    if view == "spans":
        values = await asyncio.to_thread(
            service.get_distinct_span_values,
            project_id=project_id,
            column=field_def.expr,
            start_after=start_time,
            end_before=end_time,
        )
    else:
        values = await asyncio.to_thread(
            service.get_distinct_trace_values,
            project_id=project_id,
            column=field_def.expr,
            start_after=start_time,
            end_before=end_time,
        )
    return {"field": field, "values": values}


@router.get("/schema")
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def get_widget_schema(
    request: Request,
    response: Response,
    project_id: str,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
) -> dict:
    """Field registry for the widget builder (views, fields, ops, aggs)."""
    return registry_schema()


@router.post("/query", response_model=WidgetQueryResponse)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_READ, key_func=key_read, exempt_when=is_request_rate_limit_exempt
)
async def query_widget_data(
    request: Request,
    response: Response,
    project_id: str,
    body: WidgetQueryRequest,
    _access: RateLimitedProjectAccess,  # Validates access + sets rate-limit identity
):
    """Execute a widget spec for a window. Stateless: saved widgets, builder previews, the agent.

    The handler body is shared with the public ``run_widget_query`` route
    (``rest.routers.dashboard_read_common``) so the two surfaces cannot drift.
    """
    return await run_widget_query_page(
        body, project_id=project_id, billing_plan=_access.billing_plan
    )
