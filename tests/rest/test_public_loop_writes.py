"""Integration tests for the public Loop writes: create, run now, edit and status.

Same harness as the project-write and update-route tests, whose helpers these import.
"""

import json

import pytest
import respx

from tests.rest.test_public_project_write import (
    BASE_URL,
    KEY_HEADER,
    USER_HEADER,
    _client,
    _mock_account_auth,
    _mock_write,
)
from tests.rest.test_public_update_routes import (
    INTERNAL,
    PROJECT_ENVELOPE,
    _mock_patch,
    _patch,
    _sent,
)
from tests.rest.test_public_update_routes import LOOP_ROW as UPDATED_LOOP_ROW

LOOP_WRITE_URL = f"{BASE_URL}/api/internal/write/loops"

LOOP_ROW = {
    "id": "loop-1",
    "name": "Nightly triage",
    "template": None,
    "schedule": {"kind": "interval", "intervalHours": 6},
    "status": "active",
    "dryRun": False,
    "model": None,
    "provider": None,
    "source": None,
    "lookbackHours": 24,
    "detectorId": "loop-det-1",
    "nextRunAt": "2026-10-01T06:00:00Z",
    "lastRunAt": None,
    "failureStreak": 0,
    "createTime": "2026-10-01T00:00:00Z",
    "updateTime": "2026-10-01T00:00:00Z",
    "lastRun": None,
    "runCount": 0,
    "avgCostUsd": None,
    "signalCount": 0,
    "instructions": "Flag failed tool calls",
}
LOOP_DETAIL = {
    "id": "loop-1",
    "name": "Nightly triage",
    "template": None,
    "schedule": {
        "kind": "interval",
        "interval_hours": 6,
        "hour": None,
        "weekday": None,
        "timezone": None,
    },
    "status": "active",
    "dry_run": False,
    "model": None,
    "provider": None,
    "source": None,
    "lookback_hours": 24,
    "detector_id": "loop-det-1",
    "next_run_at": "2026-10-01T06:00:00Z",
    "last_run_at": None,
    "failure_streak": 0,
    "create_time": "2026-10-01T00:00:00Z",
    "update_time": "2026-10-01T00:00:00Z",
    "last_run": None,
    "run_count": 0,
    "avg_cost_usd": None,
    "signal_count": 0,
    "instructions": "Flag failed tool calls",
}
LOOP_BODY = {
    "project_id": "proj-1",
    "name": "Nightly triage",
    "instructions": "Flag failed tool calls",
    "schedule": {"kind": "interval", "interval_hours": 6},
}
RUN_ROW = {
    "id": "run-1",
    "loopId": "loop-1",
    "seq": 3,
    "trigger": "manual",
    "slotAt": None,
    "status": "pending",
    "startedAt": None,
    "finishedAt": None,
    "summary": None,
    "findingKeys": [],
    "tracesRead": 0,
    "toolCalls": None,
    "modelUsed": None,
    "costUsd": None,
    "error": None,
    "createTime": "2026-10-01T00:00:00Z",
}


# ── create and run now ──────────────────────────────────────────────────


@respx.mock
def test_create_loop_translates_the_schedule_and_every_optional():
    """The schedule crosses camelCased with only its kind's keys, and back."""
    _mock_account_auth()
    write = _mock_write(LOOP_WRITE_URL, {"created": True, "loop": LOOP_ROW})
    body = {
        **LOOP_BODY,
        "schedule": {"kind": "weekly", "weekday": 1, "hour": 9, "timezone": "Europe/Paris"},
        "dry_run": True,
        "lookback_hours": 48,
        "model": "gpt-5",
        "provider": "openai",
        "source": "byok",
    }

    resp = _client().post("/api/v1/public/loops", json=body, headers=USER_HEADER)

    assert resp.status_code == 200
    assert resp.json() == {"created": True, "loop": LOOP_DETAIL}
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "name": "Nightly triage",
        "instructions": "Flag failed tool calls",
        "schedule": {"kind": "weekly", "weekday": 1, "hour": 9, "timezone": "Europe/Paris"},
        "dryRun": True,
        "lookbackHours": 48,
        "model": "gpt-5",
        "provider": "openai",
        "source": "byok",
        "transport": "public-api",
    }


@respx.mock
def test_create_loop_omits_absent_optionals():
    _mock_account_auth()
    write = _mock_write(LOOP_WRITE_URL, {"created": True, "loop": LOOP_ROW})

    resp = _client().post("/api/v1/public/loops", json=LOOP_BODY, headers=USER_HEADER)

    assert resp.status_code == 200
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "name": "Nightly triage",
        "instructions": "Flag failed tool calls",
        "schedule": {"kind": "interval", "intervalHours": 6},
        "transport": "public-api",
    }


@respx.mock
@pytest.mark.parametrize(
    "override",
    [
        {"schedule": {"kind": "interval"}},
        {"schedule": {"kind": "interval", "interval_hours": 6, "hour": 9}},
        {"schedule": {"kind": "daily", "hour": 9}},
        {"schedule": {"kind": "weekly", "hour": 9, "timezone": "UTC"}},
        {"schedule": {"kind": "monthly", "hour": 9, "timezone": "UTC"}},
        {"schedule": {"kind": "interval", "interval_hours": 6, "every": 2}},
        {"source": "mine"},
        # A string or boolean is not coerced into a number, nor a string into a boolean.
        {"dry_run": "no"},
        {"dry_run": 0},
        {"lookback_hours": "30"},
        {"lookback_hours": True},
        {"schedule": {"kind": "interval", "interval_hours": "6"}},
        {"schedule": {"kind": "daily", "hour": True, "timezone": "UTC"}},
        {"schedule": {"kind": "weekly", "weekday": "1", "hour": 9, "timezone": "UTC"}},
        # Unknown fields: a misspelt dry_run would otherwise create a Loop that records findings.
        {"dryRun": True},
        {"template": "coding-agents"},
        # RCA is not in the public API yet.
        {"enable_rca": True},
        {"enableRca": True},
    ],
)
def test_create_loop_rejects_bad_shapes_with_422(override):
    _mock_account_auth()
    write = _mock_write(LOOP_WRITE_URL, {"created": True, "loop": LOOP_ROW})

    resp = _client().post(
        "/api/v1/public/loops", json={**LOOP_BODY, **override}, headers=USER_HEADER
    )

    assert resp.status_code == 422
    assert write.call_count == 0


@respx.mock
def test_create_loop_rejects_api_key_with_403():
    write = _mock_write(LOOP_WRITE_URL, {"created": True, "loop": LOOP_ROW})

    resp = _client().post("/api/v1/public/loops", json=LOOP_BODY, headers=KEY_HEADER)

    assert resp.status_code == 403
    assert write.call_count == 0


@respx.mock
def test_create_loop_malformed_upstream_body_is_503():
    _mock_account_auth()
    _mock_write(LOOP_WRITE_URL, {"created": True, "loop": {"id": "loop-1"}})

    resp = _client().post("/api/v1/public/loops", json=LOOP_BODY, headers=USER_HEADER)

    assert resp.status_code == 503
    assert resp.json() == {"detail": "Write service error"}


@respx.mock
def test_run_loop_sends_the_project_and_translates_the_run():
    _mock_account_auth()
    write = _mock_write(f"{LOOP_WRITE_URL}/loop-1/runs", {"created": True, "run": RUN_ROW})

    resp = _client().post(
        "/api/v1/public/loops/loop-1/runs", json={"project_id": "proj-1"}, headers=USER_HEADER
    )

    assert resp.status_code == 200
    run = resp.json()["run"]
    assert run["loop_id"] == "loop-1"
    assert run["finding_keys"] == []
    assert run["model_used"] is None
    assert run["trace_reads"] == 0
    assert "attempts" not in run and "agent_status" not in run
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "transport": "public-api",
    }


@respx.mock
def test_run_loop_forwards_the_in_progress_409_and_fails_closed_on_a_malformed_run():
    _mock_account_auth()
    _mock_write(f"{LOOP_WRITE_URL}/loop-1/runs", {"error": "A run is in progress"}, 409)
    path, body = "/api/v1/public/loops/loop-1/runs", {"project_id": "proj-1"}

    resp = _client().post(path, json=body, headers=USER_HEADER)
    assert resp.status_code == 409
    assert resp.json() == {"detail": "A run is in progress"}

    _mock_write(
        f"{LOOP_WRITE_URL}/loop-1/runs", {"created": True, "run": {**RUN_ROW, "status": "x"}}
    )
    resp = _client().post(path, json=body, headers=USER_HEADER)
    assert resp.status_code == 503


# ── edit and status ─────────────────────────────────────────────────────


@respx.mock
def test_update_loop_remaps_the_schedule_and_sends_null_model_settings():
    """Schedule crosses camelCased; null model settings cross; unsent stays out."""
    _mock_account_auth()
    write = _mock_patch(
        f"{INTERNAL}/loops/loop-1",
        {"updated": True, "changed": ["schedule", "model"], "loop": UPDATED_LOOP_ROW},
    )

    resp = _patch(
        "/loops/loop-1",
        {
            "project_id": "proj-1",
            "schedule": {"kind": "interval", "interval_hours": 12},
            "model": None,
            "provider": None,
            "source": None,
        },
    )

    assert resp.status_code == 200
    assert resp.json()["changed"] == ["schedule", "model"]
    assert resp.json()["loop"]["schedule"] == {
        "kind": "daily",
        "interval_hours": None,
        "hour": 9,
        "weekday": None,
        "timezone": "UTC",
    }
    assert _sent(write) == {
        **PROJECT_ENVELOPE,
        "schedule": {"kind": "interval", "intervalHours": 12},
        "model": None,
        "provider": None,
        "source": None,
    }


@respx.mock
def test_update_loop_forwards_only_the_sent_field():
    _mock_account_auth()
    write = _mock_patch(
        f"{INTERNAL}/loops/loop-1",
        {"updated": True, "changed": ["dry_run"], "loop": UPDATED_LOOP_ROW},
    )

    resp = _patch("/loops/loop-1", {"project_id": "proj-1", "dry_run": True})

    assert resp.status_code == 200
    assert _sent(write) == {**PROJECT_ENVELOPE, "dryRun": True}


@respx.mock
@pytest.mark.parametrize(
    "body",
    [
        {"name": None},
        {"instructions": None},
        {"schedule": None},
        {"schedule": {"kind": "daily", "hour": 9}},
        {"source": "mine"},
        {"status": "paused"},  # status has its own route
        {"dry_run": "no"},  # a string is not coerced to a boolean
        {"lookback_hours": "30"},  # nor to a number
        {"lookback_hours": True},  # nor a boolean, which would read 1 hour
        {"schedule": {"kind": "interval", "interval_hours": True}},
        {"schedule": {"kind": "weekly", "weekday": 1, "hour": "9", "timezone": "UTC"}},
        {"enable_rca": True},  # RCA is not in the public API yet
        {"enableRca": False},
    ],
)
def test_update_loop_rejects_null_on_non_nullable_fields_and_bad_shapes_with_422(body):
    _mock_account_auth()
    write = _mock_patch(f"{INTERNAL}/loops/loop-1", {"updated": True, "changed": []})

    resp = _patch("/loops/loop-1", {"project_id": "proj-1", **body})

    assert resp.status_code == 422
    assert write.call_count == 0


@respx.mock
def test_set_loop_status_sends_the_status_and_translates_the_loop():
    _mock_account_auth()
    write = _mock_patch(
        f"{INTERNAL}/loops/loop-1/status",
        {"updated": True, "changed": ["status"], "loop": {**UPDATED_LOOP_ROW, "status": "paused"}},
    )

    resp = _patch("/loops/loop-1/status", {"project_id": "proj-1", "status": "paused"})

    assert resp.status_code == 200
    assert resp.json()["updated"] is True
    assert resp.json()["loop"]["status"] == "paused"
    assert resp.json()["loop"]["detector_id"] == "loop-det-1"
    assert _sent(write) == {**PROJECT_ENVELOPE, "status": "paused"}


@respx.mock
def test_set_loop_status_refuses_paused_by_system_with_422():
    """paused_by_system is the scheduler's verdict only."""
    _mock_account_auth()
    write = _mock_patch(f"{INTERNAL}/loops/loop-1/status", {"updated": True, "changed": []})

    resp = _patch("/loops/loop-1/status", {"project_id": "proj-1", "status": "paused_by_system"})

    assert resp.status_code == 422
    assert write.call_count == 0
