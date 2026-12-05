"""The daily sweep that deletes trace data older than each project's ``trace_ttl_days``.

Called once a day by the detector service's scheduler (``frontend/worker/src/trace-ttl``).
The sweep submits ClickHouse mutations without waiting for them and deletes Postgres
rows in bounded batches, so it answers within minutes and is safe to call again: a
ClickHouse table whose previous mutation is still running is skipped.
"""

from datetime import UTC, datetime

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict

from db.clickhouse.client import get_clickhouse_client
from rest.routers.internal.auth import verify_internal_secret
from rest.services.trace_ttl import TableStatus, load_project_ttls, sweep, sweep_postgres

router = APIRouter()


class TraceTtlSweepRequest(BaseModel):
    # Unknown keys are refused, not ignored: a misspelled dry_run would otherwise run a
    # real sweep, and deleted rows cannot be recovered.
    model_config = ConfigDict(extra="forbid")
    # Count what would be deleted, per table and project, and delete nothing.
    dry_run: bool = False


class TraceTtlTable(BaseModel):
    table: str
    # "deleting": a ClickHouse mutation was submitted. "busy": an earlier mutation is
    # still running, so the table waits for the next sweep. "failing": that mutation
    # keeps failing (the reason is logged), so the table waits until it clears.
    # "deleted": Postgres rows were deleted. "counted": a dry run.
    status: TableStatus
    rows: dict[str, int] = {}


class TraceTtlSweepResponse(BaseModel):
    projects: int
    dry_run: bool
    tables: list[TraceTtlTable]


@router.post(
    "/trace-ttl/sweep",
    response_model=TraceTtlSweepResponse,
    dependencies=[Depends(verify_internal_secret)],
)
def sweep_trace_ttl(body: TraceTtlSweepRequest | None = None) -> TraceTtlSweepResponse:
    """Delete, or count, every project's trace data older than its ``trace_ttl_days``."""
    dry_run = body.dry_run if body else False
    project_ttls = load_project_ttls()
    now = datetime.now(UTC)
    report = sweep(get_clickhouse_client(), project_ttls, now, dry_run=dry_run)
    report.tables += sweep_postgres(project_ttls, now, dry_run=dry_run)
    return TraceTtlSweepResponse(
        projects=report.projects,
        dry_run=report.dry_run,
        tables=[TraceTtlTable(table=t.table, status=t.status, rows=t.rows) for t in report.tables],
    )
