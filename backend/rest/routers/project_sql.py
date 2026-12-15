"""SQL endpoints (internal service-to-service, not public).

Internal mirrors of ``/public/sql`` so a scheduled agent can query a project
with service auth. The handler bodies live in rest.routers.public.sql, so both
surfaces share one query gate, error mapping and response shape.

Mounted under ``/internal`` (the prefix the ingress fixed-404s off the load
balancer) and gated on the internal secret alone. Secret-authed access resolves
to the enterprise plan, so ``start_after`` is the only floor a caller gets.
"""

from fastapi import APIRouter, Depends
from pydantic import Field

from rest.routers.deps import ProjectAccess
from rest.routers.internal import verify_internal_secret
from rest.routers.public.sql import _execute_sql_with_service, sql_schema
from rest.schemas.public import SqlRequest, SqlResponse, SqlSchemaResponse

router = APIRouter(
    prefix="/internal/projects/{project_id}/sql",
    tags=["internal"],
    dependencies=[Depends(verify_internal_secret)],
)


class InternalSqlResponse(SqlResponse):
    """Internal SQL response that also reports excluded offline-evaluation traces."""

    evaluation_trace_count: int | None = Field(
        default=None,
        description=(
            "Distinct offline-evaluation traces from the SQL start onward excluded from "
            "SQL views, or null when unbounded or unavailable."
        ),
    )


@router.post("", response_model=InternalSqlResponse)
async def run_sql(project_id: str, access: ProjectAccess, body: SqlRequest) -> InternalSqlResponse:
    """Run one read-only SQL query scoped to the path's project."""
    response, eval_count = await _execute_sql_with_service(
        project_id,
        access.billing_plan,
        body,
        include_evaluation_count=True,
    )
    return InternalSqlResponse(
        **response.model_dump(),
        evaluation_trace_count=eval_count,
    )


@router.get("/schema", response_model=SqlSchemaResponse)
async def get_sql_schema(project_id: str) -> SqlSchemaResponse:
    """Return the curated tables and columns available to SQL."""
    return sql_schema()
