"""The Loop write bodies take JSON numbers and booleans as they are.

A plain ``int`` or ``bool`` would turn ``"30"`` into 30 and ``"no"`` into False,
and the proxy would forward a value the write service's own schema refuses.
"""

import pytest
from pydantic import ValidationError

from rest.schemas.public_write import CreateLoopRequest, LoopScheduleRequest, UpdateLoopRequest

CREATE = {
    "project_id": "proj-1",
    "name": "Nightly triage",
    "instructions": "Flag failed tool calls",
    "schedule": {"kind": "interval", "interval_hours": 6},
}


@pytest.mark.parametrize(
    "override",
    [
        {"dry_run": "no"},
        {"dry_run": 0},
        {"lookback_hours": "30"},
        {"lookback_hours": True},
    ],
)
def test_create_and_update_refuse_cross_type_scalars(override):
    with pytest.raises(ValidationError):
        CreateLoopRequest.model_validate({**CREATE, **override})
    with pytest.raises(ValidationError):
        UpdateLoopRequest.model_validate({"project_id": "proj-1", **override})


@pytest.mark.parametrize(
    "schedule",
    [
        {"kind": "interval", "interval_hours": "6"},
        {"kind": "interval", "interval_hours": True},
        {"kind": "daily", "hour": "9", "timezone": "UTC"},
        {"kind": "weekly", "weekday": True, "hour": 9, "timezone": "UTC"},
    ],
)
def test_schedule_refuses_cross_type_scalars(schedule):
    with pytest.raises(ValidationError):
        LoopScheduleRequest.model_validate(schedule)


def test_real_json_values_still_pass():
    req = CreateLoopRequest.model_validate(
        {
            **CREATE,
            "schedule": {"kind": "weekly", "weekday": 1, "hour": 9, "timezone": "UTC"},
            "dry_run": False,
            "lookback_hours": 30,
        }
    )
    assert (req.dry_run, req.lookback_hours, req.schedule.weekday) == (False, 30, 1)
    patch = UpdateLoopRequest.model_validate({"project_id": "proj-1", "dry_run": True})
    assert patch.dry_run is True
