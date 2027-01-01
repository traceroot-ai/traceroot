"""Bounded public contract for managed detector judgment replays."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class CreateDetectorReplayRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: str = Field(min_length=1, max_length=128)
    detector_id: str = Field(min_length=1, max_length=128)
    dataset_version_id: str = Field(min_length=1, max_length=128)
    idempotency_key: str = Field(min_length=1, max_length=128)


class CreateDetectorReplayResponse(BaseModel):
    replay_id: str
    status: str
    configuration_hash: str
    dataset_version_id: str


class ReplayDecision(BaseModel):
    identified: bool
    summary: str
    data: dict[str, Any]


class ReplayCase(BaseModel):
    case_id: str
    test_case_id: str
    status: Literal["queued", "running", "completed", "unavailable", "errored"]
    decision: ReplayDecision | None
    error: str | None
    source_trace_id: str | None
    usage: dict[str, Any] | None


class ReadDetectorReplayResponse(CreateDetectorReplayResponse):
    detector_id: str
    cases: list[ReplayCase]
    next_cursor: str | None
