"""Integration tests for the public signal and Loop reads and the signal status write.

Same harnesses as the alert tests: the REAL credential dependencies, with the
internal Next.js routes mocked by ``respx``. Reads go to the secret-authed
``project-signals`` route keyed by the resolved project; the status write goes
to the internal write route with the actor envelope. The tests pin the
outgoing bodies, the response translation, the 422 surface (only "resolved"
and "open" are settable), the credential rules (no project API key on the
write), and service-message parity on passthrough errors.
"""

import json
import re
from datetime import datetime, timedelta
from pathlib import Path

import httpx
import respx
from fastapi.testclient import TestClient
from httpx import Response

from rest.main import app
from rest.schemas.public import LoopRunStatus
from rest.schemas.public_write import SIGNAL_NOTE_MAX_LENGTH, SignalResolveReason

BASE_URL = "http://localhost:3000"
READ_URL = f"{BASE_URL}/api/internal/project-signals"
WRITE_URL = f"{BASE_URL}/api/internal/write/signals/sig-1/status"

USER_HEADER = {"Authorization": "Bearer user-session-token"}
KEY_HEADER = {"Authorization": "Bearer tr-some-key"}

KEY_OK_BODY = {
    "valid": True,
    "projectId": "proj-A",
    "workspaceId": "ws-1",
    "billingPlan": "enterprise",
    "ingestionBlocked": False,
}
ACCOUNT_OK_BODY = {"valid": True, "userId": "u1", "email": "u@example.com"}

SIGNAL_UPSTREAM = {
    "id": "sig-1",
    "detectorId": "det-1",
    "detectorName": "Tool failures",
    "source": {"kind": "detector"},
    "title": "Invokes a tool with an invalid date input",
    "status": "open",
    "hitCount": 4,
    "reopenCount": 1,
    "firstSeenAt": "2026-10-14T06:28:29Z",
    "lastSeenAt": "2026-10-14T07:12:00Z",
    "createTime": "2026-10-14T06:28:29Z",
    "rcaState": "done",
}
SIGNAL_PUBLIC = {
    "signal_id": "sig-1",
    "detector_id": "det-1",
    "detector_name": "Tool failures",
    "source": {"kind": "detector"},
    "title": "Invokes a tool with an invalid date input",
    "status": "open",
    "hit_count": 4,
    "reopen_count": 1,
    "first_seen_at": "2026-10-14T06:28:29Z",
    "last_seen_at": "2026-10-14T07:12:00Z",
    "created_at": "2026-10-14T06:28:29Z",
    "rca_state": "done",
}
STATUS_ROW = {
    "id": "sig-1",
    "projectId": "proj-1",
    "detectorId": "det-1",
    "title": "Invokes a tool with an invalid date input",
    "status": "resolved",
    "resolvedAt": "2026-10-14T08:00:00.000Z",
    "reopenCount": 1,
}


def _client():
    return TestClient(app, raise_server_exceptions=False)


def _mock_key_auth():
    return respx.post(f"{BASE_URL}/api/internal/validate-api-key").mock(
        return_value=Response(200, json=KEY_OK_BODY)
    )


def _mock_account_auth():
    return respx.post(f"{BASE_URL}/api/internal/validate-user-token").mock(
        return_value=Response(200, json=ACCOUNT_OK_BODY)
    )


def _sent(route):
    return json.loads(route.calls.last.request.content)


# ── reads ───────────────────────────────────────────────────────────────


@respx.mock
def test_list_signals_with_an_api_key_forwards_filters_and_translates_rows():
    _mock_key_auth()
    read = respx.post(READ_URL).mock(
        return_value=Response(
            200,
            json={"signals": [SIGNAL_UPSTREAM], "meta": {"page": 1, "limit": 10, "total": 11}},
        )
    )

    resp = _client().get(
        "/api/v1/public/signals",
        params={"status": "open", "detector_id": "det-1", "limit": 10, "page": 1},
        headers=KEY_HEADER,
    )

    assert resp.status_code == 200
    assert resp.json() == {
        "data": [SIGNAL_PUBLIC],
        "meta": {"page": 1, "limit": 10, "total": 11},
    }
    assert _sent(read) == {
        "projectId": "proj-A",
        "limit": 10,
        "page": 1,
        "status": "open",
        "detectorId": "det-1",
    }


@respx.mock
def test_list_signals_rejects_an_unknown_status_with_422():
    _mock_key_auth()
    read = respx.post(READ_URL).mock(return_value=Response(200, json={}))

    resp = _client().get("/api/v1/public/signals", params={"status": "closed"}, headers=KEY_HEADER)

    assert resp.status_code == 422
    assert read.call_count == 0


@respx.mock
def test_list_signals_fails_closed_on_a_malformed_body():
    _mock_key_auth()
    respx.post(READ_URL).mock(
        return_value=Response(200, json={"signals": [{"id": "sig-1"}], "meta": {}})
    )

    resp = _client().get("/api/v1/public/signals", headers=KEY_HEADER)

    assert resp.status_code == 503
    assert resp.json() == {"detail": "Signal service error"}


@respx.mock
def test_get_signal_returns_resolved_at_and_merged_into_id():
    _mock_key_auth()
    read = respx.post(READ_URL).mock(
        return_value=Response(
            200,
            json={
                "signal": {
                    **SIGNAL_UPSTREAM,
                    "status": "resolved",
                    "resolvedAt": "2026-10-14T08:00:00Z",
                    "mergedIntoId": None,
                }
            },
        )
    )

    resp = _client().get("/api/v1/public/signals/sig-1", headers=KEY_HEADER)

    assert resp.status_code == 200
    assert resp.json() == {
        **SIGNAL_PUBLIC,
        "status": "resolved",
        "resolved_at": "2026-10-14T08:00:00Z",
        "merged_into_id": None,
        "recent_hits": [],
        "versions": [],
        "last_reopen": None,
    }
    assert _sent(read) == {"projectId": "proj-A", "signalId": "sig-1"}


DETAIL_UPSTREAM = {**SIGNAL_UPSTREAM, "resolvedAt": None, "mergedIntoId": None, "recentHits": []}


def _get_signal(upstream):
    _mock_key_auth()
    read = respx.post(READ_URL).mock(return_value=Response(200, json={"signal": upstream}))
    return _client().get("/api/v1/public/signals/sig-1", headers=KEY_HEADER), read


@respx.mock
def test_get_signal_returns_recent_hits_in_the_services_order():
    """The service bounds, sorts and caps the hits; the public read keeps them as given."""
    hits = [
        {
            "traceId": f"trace-{i:02d}",
            "findingId": f"finding-{i:02d}",
            "traceStartTime": f"2026-10-14T07:{59 - i:02d}:00.000Z",
        }
        for i in range(20)
    ]

    resp, read = _get_signal({**DETAIL_UPSTREAM, "recentHits": hits})

    assert resp.status_code == 200
    recent = resp.json()["recent_hits"]
    assert recent[0] == {
        "trace_id": "trace-00",
        "finding_id": "finding-00",
        "trace_start_time": "2026-10-14T07:59:00Z",
        "git_ref": None,
    }
    assert [h["trace_id"] for h in recent] == [f"trace-{i:02d}" for i in range(20)]
    # The retention bound is the service's own: no window or cutoff is sent.
    assert _sent(read) == {"projectId": "proj-A", "signalId": "sig-1"}


@respx.mock
def test_get_signal_returns_trace_start_times_with_a_utc_offset():
    hit = {"traceId": "t", "findingId": "f", "traceStartTime": "2026-10-14T07:59:00.000Z"}

    resp, _ = _get_signal({**DETAIL_UPSTREAM, "recentHits": [hit]})

    assert resp.status_code == 200
    start = datetime.fromisoformat(resp.json()["recent_hits"][0]["trace_start_time"])
    assert start.utcoffset() == timedelta(0)


@respx.mock
def test_get_signal_reads_a_service_without_recent_hits_as_none():
    """A web app deployed before the field leaves it out; the read still answers."""
    upstream = {k: v for k, v in DETAIL_UPSTREAM.items() if k != "recentHits"}

    resp, _ = _get_signal(upstream)

    assert resp.status_code == 200
    assert resp.json()["recent_hits"] == []


@respx.mock
def test_get_signal_returns_versions_the_last_reopen_and_each_hits_git_ref():
    hit = {
        "traceId": "t",
        "findingId": "f",
        "traceStartTime": "2026-10-14T13:03:00.000Z",
        "gitRef": "c58b0e4",
    }
    versions = [
        {
            "gitRef": "c58b0e4",
            "hits": 2,
            "firstSeenAt": "2026-10-14T13:04:00.000Z",
            "lastSeenAt": "2026-10-14T13:06:00.000Z",
        },
        {"gitRef": None, "hits": 1, "firstSeenAt": None, "lastSeenAt": None},
    ]
    reopen = {"gitRef": "c58b0e4", "reopenedAt": "2026-10-14T13:04:00.000Z"}

    resp, _ = _get_signal(
        {**DETAIL_UPSTREAM, "recentHits": [hit], "versions": versions, "lastReopen": reopen}
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["recent_hits"][0]["git_ref"] == "c58b0e4"
    assert body["last_reopen"] == {"reopened_at": "2026-10-14T13:04:00Z", "git_ref": "c58b0e4"}
    assert body["versions"] == [
        {
            "git_ref": "c58b0e4",
            "hits": 2,
            "first_seen_at": "2026-10-14T13:04:00Z",
            "last_seen_at": "2026-10-14T13:06:00Z",
        },
        {"git_ref": None, "hits": 1, "first_seen_at": None, "last_seen_at": None},
    ]


@respx.mock
def test_get_signal_returns_a_reopen_from_a_trace_without_a_git_ref():
    reopen = {"gitRef": None, "reopenedAt": "2026-10-14T13:04:00.000Z"}
    resp, _ = _get_signal({**DETAIL_UPSTREAM, "lastReopen": reopen})
    assert resp.status_code == 200
    assert resp.json()["last_reopen"] == {"reopened_at": "2026-10-14T13:04:00Z", "git_ref": None}


@respx.mock
def test_get_signal_fails_closed_on_malformed_versions_or_reopen():
    bad = [
        {"versions": "v1"},
        {"versions": [{"gitRef": "x"}]},
        {"versions": ["x"]},
        {"lastReopen": "c58b0e4"},
        {"lastReopen": {"gitRef": "c58b0e4"}},
    ]
    for extra in bad:
        resp, _ = _get_signal({**DETAIL_UPSTREAM, **extra})
        assert resp.status_code == 503, extra
        assert resp.json() == {"detail": "Signal service error"}


@respx.mock
def test_get_signal_fails_closed_on_malformed_recent_hits():
    for recent_hits in [
        None,
        {},
        "trace-1",
        [{"traceId": "t", "findingId": "f"}],
        [{"traceId": "t", "findingId": None, "traceStartTime": "2026-10-14T07:59:00.000Z"}],
        [{"traceId": "t", "findingId": "f", "traceStartTime": "yesterday"}],
    ]:
        resp, _ = _get_signal({**DETAIL_UPSTREAM, "recentHits": recent_hits})
        assert resp.status_code == 503, recent_hits
        assert resp.json() == {"detail": "Signal service error"}


LOOP_UPSTREAM = {
    **SIGNAL_UPSTREAM,
    "detectorId": "loop-det-1",
    "detectorName": None,
    "source": {"kind": "loop", "loopId": "loop-1", "loopName": "Nightly triage"},
}


@respx.mock
def test_list_signals_names_the_loop_that_raised_a_signal():
    _mock_key_auth()
    deleted = {
        **LOOP_UPSTREAM,
        "id": "sig-2",
        "detectorId": "loop-det-2",
        "source": {"kind": "deleted_loop"},
    }
    respx.post(READ_URL).mock(
        return_value=Response(
            200,
            json={
                "signals": [LOOP_UPSTREAM, deleted],
                "meta": {"page": 0, "limit": 50, "total": 2},
            },
        )
    )

    resp = _client().get("/api/v1/public/signals", headers=KEY_HEADER)

    assert resp.status_code == 200
    loop, gone = resp.json()["data"]
    assert loop["detector_id"] == "loop-det-1"
    assert loop["detector_name"] is None
    assert loop["source"] == {"kind": "loop", "loop_id": "loop-1", "loop_name": "Nightly triage"}
    assert gone["detector_id"] == "loop-det-2"
    assert gone["source"] == {"kind": "deleted_loop"}


@respx.mock
def test_get_signal_names_the_loop_that_raised_it():
    resp, _ = _get_signal({**DETAIL_UPSTREAM, **LOOP_UPSTREAM})

    assert resp.status_code == 200
    assert resp.json()["source"] == {
        "kind": "loop",
        "loop_id": "loop-1",
        "loop_name": "Nightly triage",
    }


@respx.mock
def test_get_signal_reads_a_service_without_a_source_as_its_detectors():
    """A web app deployed before Loops leaves the source out; every signal there is a detector's."""
    upstream = {k: v for k, v in DETAIL_UPSTREAM.items() if k != "source"}

    resp, _ = _get_signal(upstream)

    assert resp.status_code == 200
    assert resp.json()["source"] == {"kind": "detector"}


@respx.mock
def test_get_signal_fails_closed_on_a_malformed_source():
    for source in [
        "loop-1",
        {},
        {"kind": "agent"},
        {"kind": "deletedLoop"},
        {"kind": "loop", "loopId": "loop-1"},
        {"kind": "loop", "loopId": "loop-1", "loopName": None},
    ]:
        resp, _ = _get_signal({**DETAIL_UPSTREAM, "source": source})
        assert resp.status_code == 503, source
        assert resp.json() == {"detail": "Signal service error"}


LOOP_HIT = {
    "traceId": "trace-loop",
    "findingId": "4f1c0b4e-loop-finding",
    "traceStartTime": "2026-10-14T07:59:00.000Z",
}


@respx.mock
def test_get_signal_keeps_a_detector_hits_finding_id():
    """A detector's hit names the finding GET /detectors/findings/{finding_id} reads."""
    resp, _ = _get_signal({**DETAIL_UPSTREAM, "recentHits": [{**LOOP_HIT, "findingId": "f-det"}]})

    assert resp.status_code == 200
    assert resp.json()["recent_hits"] == [
        {
            "trace_id": "trace-loop",
            "finding_id": "f-det",
            "trace_start_time": "2026-10-14T07:59:00Z",
            "git_ref": None,
        }
    ]


@respx.mock
def test_get_signal_leaves_a_loop_hits_finding_id_null():
    """A Loop's finding belongs to its hidden detector, which the detector reads never
    return, so its id is not handed out: the hit opens with its trace."""
    resp, _ = _get_signal({**DETAIL_UPSTREAM, **LOOP_UPSTREAM, "recentHits": [LOOP_HIT]})

    assert resp.status_code == 200
    assert resp.json()["recent_hits"] == [
        {
            "trace_id": "trace-loop",
            "finding_id": None,
            "trace_start_time": "2026-10-14T07:59:00Z",
            "git_ref": None,
        }
    ]


@respx.mock
def test_get_signal_leaves_a_deleted_loop_hits_finding_id_null():
    upstream = {
        **DETAIL_UPSTREAM,
        **LOOP_UPSTREAM,
        "source": {"kind": "deleted_loop"},
        "recentHits": [LOOP_HIT],
    }

    resp, _ = _get_signal(upstream)

    assert resp.status_code == 200
    assert resp.json()["source"] == {"kind": "deleted_loop"}
    assert resp.json()["recent_hits"] == [
        {
            "trace_id": "trace-loop",
            "finding_id": None,
            "trace_start_time": "2026-10-14T07:59:00Z",
            "git_ref": None,
        }
    ]


@respx.mock
def test_get_signal_still_fails_closed_on_a_loop_hit_without_its_trace():
    for hit in [
        {"findingId": "f", "traceStartTime": "2026-10-14T07:59:00.000Z"},
        {"traceId": "t", "findingId": "f"},
        "trace-loop",
    ]:
        resp, _ = _get_signal({**DETAIL_UPSTREAM, **LOOP_UPSTREAM, "recentHits": [hit]})
        assert resp.status_code == 503, hit
        assert resp.json() == {"detail": "Signal service error"}


@respx.mock
def test_get_signal_reads_another_projects_signal_as_not_found():
    """The read is keyed by the key's own project; a signal of another project, Loop
    or detector, is answered 404 by the service and no hit is returned."""
    _mock_key_auth()
    read = respx.post(READ_URL).mock(return_value=Response(404, json={"error": "Signal not found"}))

    resp = _client().get("/api/v1/public/signals/sig-of-proj-B", headers=KEY_HEADER)

    assert resp.status_code == 404
    assert resp.json() == {"detail": "Signal not found"}
    assert _sent(read) == {"projectId": "proj-A", "signalId": "sig-of-proj-B"}


@respx.mock
def test_get_signal_passes_the_404_through():
    _mock_key_auth()
    respx.post(READ_URL).mock(return_value=Response(404, json={"error": "Signal not found"}))

    resp = _client().get("/api/v1/public/signals/sig-x", headers=KEY_HEADER)

    assert resp.status_code == 404
    assert resp.json() == {"detail": "Signal not found"}


# ── Loop reads ──────────────────────────────────────────────────────────

LOOPS_URL = f"{BASE_URL}/api/internal/project-loops"
LOOP_RUNS_URL = f"{BASE_URL}/api/internal/project-loop-runs"
LOOP_MEMORY_URL = f"{BASE_URL}/api/internal/project-loop-memory"

RUN_ROW = {
    "id": "run-1",
    "loopId": "loop-1",
    "seq": 3,
    "trigger": "schedule",
    "slotAt": "2026-10-14T06:00:00Z",
    "status": "succeeded",
    "startedAt": "2026-10-14T06:00:01Z",
    "finishedAt": "2026-10-14T06:02:00Z",
    "summary": "Two tool failures",
    "findingKeys": ["tool-date"],
    "tracesRead": 40,
    "toolCalls": 12,
    "modelUsed": {"model": "gpt-5", "provider": "openai", "source": "system"},
    "costUsd": 0.12,
    "error": None,
    "createTime": "2026-10-14T06:00:00Z",
}
RUN_PUBLIC = {
    "id": "run-1",
    "loop_id": "loop-1",
    "seq": 3,
    "trigger": "schedule",
    "slot_at": "2026-10-14T06:00:00Z",
    "status": "succeeded",
    "started_at": "2026-10-14T06:00:01Z",
    "finished_at": "2026-10-14T06:02:00Z",
    "summary": "Two tool failures",
    "finding_keys": ["tool-date"],
    "trace_reads": 40,
    "tool_calls": 12,
    "model_used": {"model": "gpt-5", "provider": "openai", "source": "system"},
    "cost_usd": 0.12,
    "error": None,
    "create_time": "2026-10-14T06:00:00Z",
}
LOOP_ROW = {
    "id": "loop-1",
    "name": "Nightly triage",
    "template": "tool-failures",
    "schedule": {"kind": "weekly", "weekday": 1, "hour": 9, "timezone": "UTC"},
    "status": "active",
    "dryRun": False,
    "model": "gpt-5",
    "provider": "openai",
    "source": "system",
    "lookbackHours": 24,
    "detectorId": "loop-det-1",
    "nextRunAt": "2026-10-21T09:00:00Z",
    "lastRunAt": "2026-10-14T06:00:00Z",
    "failureStreak": 0,
    "createTime": "2026-10-01T00:00:00Z",
    "updateTime": "2026-10-02T00:00:00Z",
    "lastRun": RUN_ROW,
    "runCount": 5,
    "avgCostUsd": 0.1,
    "signalCount": 2,
}
LOOP_PUBLIC = {
    "id": "loop-1",
    "name": "Nightly triage",
    "template": "tool-failures",
    "schedule": {
        "kind": "weekly",
        "interval_hours": None,
        "hour": 9,
        "weekday": 1,
        "timezone": "UTC",
    },
    "status": "active",
    "dry_run": False,
    "model": "gpt-5",
    "provider": "openai",
    "source": "system",
    "lookback_hours": 24,
    "detector_id": "loop-det-1",
    "next_run_at": "2026-10-21T09:00:00Z",
    "last_run_at": "2026-10-14T06:00:00Z",
    "failure_streak": 0,
    "create_time": "2026-10-01T00:00:00Z",
    "update_time": "2026-10-02T00:00:00Z",
    "last_run": RUN_PUBLIC,
    "run_count": 5,
    "avg_cost_usd": 0.1,
    "signal_count": 2,
}


@respx.mock
def test_list_loops_forwards_paging_and_search_and_translates_rows():
    _mock_key_auth()
    read = respx.post(LOOPS_URL).mock(
        return_value=Response(
            200,
            json={
                "loops": [LOOP_ROW],
                "meta": {"page": 1, "limit": 10, "total": 11, "capacity": {"used": 11, "max": 20}},
            },
        )
    )

    resp = _client().get(
        "/api/v1/public/loops",
        params={"limit": 10, "page": 1, "search_query": "triage"},
        headers=KEY_HEADER,
    )

    assert resp.status_code == 200
    assert resp.json() == {
        "data": [LOOP_PUBLIC],
        "meta": {"page": 1, "limit": 10, "total": 11, "capacity": {"used": 11, "max": 20}},
    }
    assert _sent(read) == {"projectId": "proj-A", "limit": 10, "page": 1, "searchQuery": "triage"}


@respx.mock
def test_get_loop_returns_its_instructions_and_a_null_last_run():
    _mock_key_auth()
    upstream = {
        **LOOP_ROW,
        "schedule": {"kind": "interval", "intervalHours": 6},
        "lastRun": None,
        "instructions": "Flag failed tool calls",
    }
    read = respx.post(LOOPS_URL).mock(return_value=Response(200, json={"loop": upstream}))

    resp = _client().get("/api/v1/public/loops/loop-1", headers=KEY_HEADER)

    assert resp.status_code == 200
    assert resp.json() == {
        **LOOP_PUBLIC,
        "schedule": {
            "kind": "interval",
            "interval_hours": 6,
            "hour": None,
            "weekday": None,
            "timezone": None,
        },
        "last_run": None,
        "instructions": "Flag failed tool calls",
    }
    assert _sent(read) == {"projectId": "proj-A", "loopId": "loop-1"}


@respx.mock
def test_list_loop_runs_forwards_filters_and_keeps_a_null_model():
    _mock_key_auth()
    read = respx.post(LOOP_RUNS_URL).mock(
        return_value=Response(
            200,
            json={
                "runs": [RUN_ROW, {**RUN_ROW, "id": "run-0", "modelUsed": None}],
                "meta": {"page": 0, "limit": 50, "total": 2},
            },
        )
    )

    resp = _client().get(
        "/api/v1/public/loops/loop-1/runs",
        params={"status": "succeeded", "signal_id": "sig-1"},
        headers=KEY_HEADER,
    )

    assert resp.status_code == 200
    assert resp.json()["data"] == [RUN_PUBLIC, {**RUN_PUBLIC, "id": "run-0", "model_used": None}]
    assert _sent(read) == {
        "projectId": "proj-A",
        "loopId": "loop-1",
        "limit": 50,
        "page": 0,
        "status": "succeeded",
        "signalId": "sig-1",
    }


@respx.mock
def test_list_loop_runs_rejects_an_unknown_status_with_422():
    _mock_key_auth()
    read = respx.post(LOOP_RUNS_URL).mock(return_value=Response(200, json={}))

    resp = _client().get(
        "/api/v1/public/loops/loop-1/runs", params={"status": "done"}, headers=KEY_HEADER
    )

    assert resp.status_code == 422
    assert read.call_count == 0


@respx.mock
def test_get_loop_run_translates_the_run():
    _mock_key_auth()
    read = respx.post(LOOP_RUNS_URL).mock(return_value=Response(200, json={"run": RUN_ROW}))

    resp = _client().get("/api/v1/public/loops/loop-1/runs/run-1", headers=KEY_HEADER)

    assert resp.status_code == 200
    assert resp.json() == RUN_PUBLIC
    assert _sent(read) == {"projectId": "proj-A", "loopId": "loop-1", "runId": "run-1"}


@respx.mock
def test_list_loop_memory_translates_the_notes():
    _mock_key_auth()
    note = {
        "id": "mem-1",
        "key": "known-flaky-tool",
        "content": "search_flights times out at night",
        "loopId": "loop-1",
        "loopName": "Nightly triage",
        "expiresAt": None,
        "expired": False,
        "updatedByRunId": "run-1",
        "updateTime": "2026-10-14T06:02:00Z",
    }
    read = respx.post(LOOP_MEMORY_URL).mock(return_value=Response(200, json={"notes": [note]}))

    resp = _client().get(
        "/api/v1/public/loop-memory", params={"include_expired": True}, headers=KEY_HEADER
    )

    assert resp.status_code == 200
    assert resp.json() == {
        "data": [
            {
                "id": "mem-1",
                "key": "known-flaky-tool",
                "content": "search_flights times out at night",
                "loop_id": "loop-1",
                "loop_name": "Nightly triage",
                "expires_at": None,
                "expired": False,
                "updated_by_run_id": "run-1",
                "update_time": "2026-10-14T06:02:00Z",
            }
        ]
    }
    assert _sent(read) == {"projectId": "proj-A", "includeExpired": True, "limit": 50}


@respx.mock
def test_loop_reads_fail_closed_on_a_malformed_body():
    page = {"page": 0, "limit": 50, "total": 1}
    for path, url, body in [
        ("/loops", LOOPS_URL, {"loops": [LOOP_ROW]}),
        ("/loops", LOOPS_URL, {"loops": [LOOP_ROW], "meta": page}),
        ("/loops/loop-1", LOOPS_URL, {"loop": LOOP_ROW}),
        ("/loops/loop-1/runs", LOOP_RUNS_URL, {"runs": None, "meta": page}),
        ("/loops/loop-1/runs", LOOP_RUNS_URL, {"runs": [{"id": "run-1"}], "meta": page}),
        ("/loops/loop-1/runs/run-1", LOOP_RUNS_URL, {"run": {**RUN_ROW, "status": "done"}}),
        ("/loops/loop-1/runs/run-1", LOOP_RUNS_URL, {"run": {**RUN_ROW, "modelUsed": "gpt-5"}}),
        ("/loop-memory", LOOP_MEMORY_URL, {"notes": None}),
        ("/loop-memory", LOOP_MEMORY_URL, {"notes": [{"id": "mem-1"}]}),
    ]:
        _mock_key_auth()
        respx.post(url).mock(return_value=Response(200, json=body))
        resp = _client().get(f"/api/v1/public{path}", headers=KEY_HEADER)
        assert resp.status_code == 503, (path, body)
        assert resp.json() == {"detail": "Loop service error"}


@respx.mock
def test_get_loop_passes_the_404_through():
    _mock_key_auth()
    respx.post(LOOPS_URL).mock(return_value=Response(404, json={"error": "Loop not found"}))

    resp = _client().get("/api/v1/public/loops/loop-x", headers=KEY_HEADER)

    assert resp.status_code == 404
    assert resp.json() == {"detail": "Loop not found"}


# ── status write ────────────────────────────────────────────────────────

RESOLVE_BODY = {"project_id": "proj-1", "status": "resolved", "reason": "fixed_by_pr"}


def _patch(body, headers=USER_HEADER):
    return _client().patch("/api/v1/public/signals/sig-1/status", json=body, headers=headers)


@respx.mock
def test_set_status_requires_authorization():
    write = respx.patch(WRITE_URL).mock(return_value=Response(200, json={}))
    resp = _client().patch("/api/v1/public/signals/sig-1/status", json=RESOLVE_BODY)
    assert resp.status_code == 401
    assert write.call_count == 0


@respx.mock
def test_set_status_refuses_a_project_api_key_before_any_write():
    """Project keys live in customer applications and can leak; they must not close signals."""
    write = respx.patch(WRITE_URL).mock(return_value=Response(200, json={}))
    resp = _patch(RESOLVE_BODY, headers=KEY_HEADER)
    assert resp.status_code == 403
    assert write.call_count == 0


@respx.mock
def test_set_status_resolve_forwards_the_envelope_and_translates_the_row():
    _mock_account_auth()
    write = respx.patch(WRITE_URL).mock(
        return_value=Response(
            200, json={"updated": True, "changed": ["status"], "signal": STATUS_ROW}
        )
    )

    resp = _patch(
        {**RESOLVE_BODY, "note": "Fixed in #42", "expected_status": "open"},
    )

    assert resp.status_code == 200
    assert resp.json() == {
        "updated": True,
        "changed": ["status"],
        "signal": {
            "signal_id": "sig-1",
            "project_id": "proj-1",
            "detector_id": "det-1",
            "title": "Invokes a tool with an invalid date input",
            "status": "resolved",
            "resolved_at": "2026-10-14T08:00:00.000Z",
            "reopen_count": 1,
        },
    }
    assert _sent(write) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "change": {"status": "resolved", "reason": "fixed_by_pr", "note": "Fixed in #42"},
        "expectedStatus": "open",
        "transport": "public-api",
    }


@respx.mock
def test_set_status_reopen_sends_only_the_status():
    _mock_account_auth()
    write = respx.patch(WRITE_URL).mock(
        return_value=Response(
            200,
            json={
                "updated": True,
                "changed": ["status"],
                "signal": {**STATUS_ROW, "status": "open", "resolvedAt": None},
            },
        )
    )

    resp = _patch({"project_id": "proj-1", "status": "open"})

    assert resp.status_code == 200
    assert resp.json()["signal"] == {
        "signal_id": "sig-1",
        "project_id": "proj-1",
        "detector_id": "det-1",
        "title": "Invokes a tool with an invalid date input",
        "status": "open",
        "resolved_at": None,
        "reopen_count": 1,
    }
    assert _sent(write)["change"] == {"status": "open"}
    assert "expectedStatus" not in _sent(write)


@respx.mock
def test_set_status_refuses_dismissed_with_422():
    """A dismissed signal never reopens, so dismissing stays in the web app."""
    _mock_account_auth()
    write = respx.patch(WRITE_URL).mock(return_value=Response(200, json={}))

    resp = _patch({"project_id": "proj-1", "status": "dismissed", "reason": "expected_behavior"})

    assert resp.status_code == 422
    assert write.call_count == 0


@respx.mock
def test_set_status_rejects_an_unknown_reason_and_unknown_keys_with_422():
    _mock_account_auth()
    write = respx.patch(WRITE_URL).mock(return_value=Response(200, json={}))

    assert _patch({**RESOLVE_BODY, "reason": "because"}).status_code == 422
    assert _patch({**RESOLVE_BODY, "change": {}}).status_code == 422
    assert _patch({**RESOLVE_BODY, "note": "x" * (SIGNAL_NOTE_MAX_LENGTH + 1)}).status_code == 422
    assert write.call_count == 0


@respx.mock
def test_set_status_passes_the_services_errors_through():
    """The write service decides the role and the reason rules; its words reach the caller."""
    _mock_account_auth()
    for status_code, message in [
        (400, "reason: Invalid option"),
        (403, "Requires MEMBER role or higher"),
        (404, "Signal not found"),
        (409, 'The signal\'s status changed: it is now "dismissed"'),
    ]:
        respx.patch(WRITE_URL).mock(return_value=Response(status_code, json={"error": message}))
        resp = _patch(RESOLVE_BODY)
        assert resp.status_code == status_code
        assert resp.json() == {"detail": message}


@respx.mock
def test_set_status_fails_closed_on_a_network_error():
    _mock_account_auth()
    respx.patch(WRITE_URL).mock(side_effect=httpx.ConnectError("Connection refused"))

    resp = _patch(RESOLVE_BODY)

    assert resp.status_code == 503
    assert resp.json() == {"detail": "Write service unavailable"}


# ── parity with the TypeScript allowlists ───────────────────────────────


def test_python_signal_constants_mirror_the_core_constants():
    """The Python schemas mirror RESOLVE_REASONS, SIGNAL_NOTE_MAX_LENGTH and LOOP_RUN_STATUSES."""
    root = Path(__file__).resolve().parents[2]
    constants = (root / "frontend/packages/core/src/ee/signals/constants.ts").read_text()
    reasons_block = re.search(r"RESOLVE_REASONS = \[(.*?)\]", constants, re.S).group(1)
    ts_reasons = re.findall(r'"([a-z_]+)"', reasons_block)
    assert ts_reasons == list(SignalResolveReason.__args__)
    ts_max = int(re.search(r"SIGNAL_NOTE_MAX_LENGTH = (\d+)", constants).group(1))
    assert ts_max == SIGNAL_NOTE_MAX_LENGTH
    contracts = (root / "frontend/packages/core/src/loops/contracts.ts").read_text()
    run_block = re.search(r"LOOP_RUN_STATUSES = \[(.*?)\]", contracts, re.S).group(1)
    assert re.findall(r'"([a-z_]+)"', run_block) == list(LoopRunStatus.__args__)
