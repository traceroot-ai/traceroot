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
    # Deleted rows cannot be recovered, so a caller must say which it wants: a missing
    # body, a missing dry_run or a misspelled key is refused instead of deleting.
    model_config = ConfigDict(extra="forbid")
    # True counts what would be deleted, per table and project, and deletes nothing.
    dry_run: bool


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
def sweep_trace_ttl(body: TraceTtlSweepRequest) -> TraceTtlSweepResponse:
    """Delete, or count, every project's trace data older than its ``trace_ttl_days``."""
    project_ttls = load_project_ttls()
    now = datetime.now(UTC)
    report = sweep(get_clickhouse_client(), project_ttls, now, dry_run=body.dry_run)
    report.tables += sweep_postgres(project_ttls, now, dry_run=body.dry_run)
    return TraceTtlSweepResponse(
        projects=report.projects,
        dry_run=report.dry_run,
        tables=[TraceTtlTable(table=t.table, status=t.status, rows=t.rows) for t in report.tables],
    )
