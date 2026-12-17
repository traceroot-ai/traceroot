"""SQL endpoints (internal service-to-service, not public).

Internal mirrors of ``/public/sql`` so a scheduled agent can query a project
with service auth. The handler bodies live in rest.routers.public.sql, so both
surfaces share one query gate, error mapping and response shape.

Mounted under ``/internal`` (the prefix the ingress fixed-404s off the load
balancer) and gated on the internal secret alone. Secret-authed access resolves
to the enterprise plan, so ``start_after`` is the only floor a caller gets.
"""

from fastapi import APIRouter, Depends

from rest.routers.deps import ProjectAccess
from rest.routers.internal import verify_internal_secret
from rest.routers.public.sql import execute_sql, sql_schema
from rest.schemas.public import SqlRequest, SqlResponse, SqlSchemaResponse

router = APIRouter(
    prefix="/internal/projects/{project_id}/sql",
    tags=["internal"],
    dependencies=[Depends(verify_internal_secret)],
)


@router.post("", response_model=SqlResponse)
async def run_sql(project_id: str, access: ProjectAccess, body: SqlRequest) -> SqlResponse:
    """Run one read-only SQL query scoped to the path's project."""
    return await execute_sql(project_id, access.billing_plan, body)


@router.get("/schema", response_model=SqlSchemaResponse)
async def get_sql_schema(project_id: str) -> SqlSchemaResponse:
    """Return the curated tables and columns available to SQL."""
    return sql_schema()
