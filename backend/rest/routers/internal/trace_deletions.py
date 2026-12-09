"""The tick that moves trace deletion requests forward (rest/services/trace_deletion.py).

Called every five minutes by the detector service's scheduler
(frontend/worker/src/trace-deletions). Each call does a bounded amount of work and is
safe to repeat; a call while another is running returns at once with locked false.
"""

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from db.clickhouse.client import get_clickhouse_client
from rest.routers.internal.auth import verify_internal_secret
from rest.services.trace_deletion import Step, tick

router = APIRouter()


class TraceDeletionStep(BaseModel):
    id: str
    step: Step


class TraceDeletionTickResponse(BaseModel):
    locked: bool
    requests: list[TraceDeletionStep]


@router.post(
    "/trace-deletions/tick",
    response_model=TraceDeletionTickResponse,
    dependencies=[Depends(verify_internal_secret)],
)
def tick_trace_deletions() -> TraceDeletionTickResponse:
    """Move every open trace deletion request one step forward."""
    report = tick(get_clickhouse_client())
    return TraceDeletionTickResponse(
        locked=report.locked,
        requests=[TraceDeletionStep(id=s.id, step=s.step) for s in report.requests],
    )
