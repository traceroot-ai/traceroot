"""Integration tests for the project-scoped public writes (detector/dashboard/widget/alert/loop).

Same harness as the account-write tests: the REAL account-scope dependency plus
the write-path liveness dependency, internal routes mocked with ``respx``. The
project-scoped creates take their ``project_id`` in the body (the write service
resolves membership from the actor), so they run on the same account-scope
credential as workspace/project creation. The tests pin the camelCase body
translation per resource, absent-optional omission, the ``created`` flag, and
service-message parity.
"""

import json

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from httpx import Response

from rest.main import app

BASE_URL = "http://localhost:3000"
DETECTOR_WRITE_URL = f"{BASE_URL}/api/internal/write/detectors"
DASHBOARD_WRITE_URL = f"{BASE_URL}/api/internal/write/dashboards"
WIDGET_WRITE_URL = f"{BASE_URL}/api/internal/write/widgets"
ALERT_WRITE_URL = f"{BASE_URL}/api/internal/write/alerts"
LOOP_WRITE_URL = f"{BASE_URL}/api/internal/write/loops"

USER_HEADER = {"Authorization": "Bearer user-session-token"}
KEY_HEADER = {"Authorization": "Bearer tr-some-key"}

# The account-scope validate-user-token 200 body (no project requested).
ACCOUNT_OK_BODY = {"valid": True, "userId": "u1", "email": "u@example.com"}

DETECTOR_ROW = {
    "id": "det-new",
    "name": "Latency spikes",
    "projectId": "proj-1",
    "enabled": True,
    "sampleRate": 25,
}
DASHBOARD_ROW = {"id": "dash-new", "name": "Spend", "projectId": "proj-1"}
WIDGET_ROW = {"id": "wid-new", "dashboardId": "dash-1", "title": "Cost", "type": "query"}
ALERT_ROW = {
    "id": "alr-new",
    "name": "P99 latency",
    "view": "SPANS",
    "measure": "latency",
    "aggregation": "p99",
    "window": "10m",
    "thresholdOperator": ">",
    "threshold": 900,
    "status": "ACTIVE",
    "severity": "UNKNOWN",
    "severityChangedAt": None,
    "alertedAt": None,
    "lastEvaluatedAt": None,
    "lastError": None,
    "lastErrorAt": None,
    "lastNotifyStatus": None,
    "lastNotifyError": None,
    "lastNotifyAt": None,
    "createTime": "2026-08-01T00:00:00Z",
    "updateTime": "2026-08-01T00:00:00Z",
    "creator": "Ada",
    "filters": [{"field": "model_name", "op": "=", "value": "gpt-5"}],
    "renotify": {"mode": "EVERY", "intervalMinutes": 60},
    "noDataMode": "ZERO",
    "channels": {"slack": False, "email": "oncall@example.com"},
}
ALERT_BODY = {
    "project_id": "proj-1",
    "name": "P99 latency",
    "view": "SPANS",
    "measure": "latency",
    "aggregation": "p99",
    "filters": [{"field": "model_name", "op": "=", "value": "gpt-5"}],
    "window": "10m",
    "threshold_operator": ">",
    "threshold": 900,
    "renotify": {"mode": "EVERY", "interval_minutes": 60},
    "no_data_mode": "ZERO",
    "channels": {"slack": False, "email": "oncall@example.com"},
}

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


def _mock_account_auth():
    """Mock the account-scope introspection to a valid live session."""
    return respx.post(f"{BASE_URL}/api/internal/validate-user-token").mock(
        return_value=Response(200, json=ACCOUNT_OK_BODY)
    )


def _mock_write(url, body, status_code=200):
    """Mock one internal write route."""
    return respx.post(url).mock(return_value=Response(status_code, json=body))


def _client():
    return TestClient(app, raise_server_exceptions=False)


# ── detector ────────────────────────────────────────────────────────────


@respx.mock
def test_create_detector_translates_all_optionals():
    """Every snake_case optional crosses to its camelCase internal field."""
    _mock_account_auth()
    write = _mock_write(DETECTOR_WRITE_URL, {"created": True, "detector": DETECTOR_ROW})

    resp = _client().post(
        "/api/v1/public/detectors",
        json={
            "project_id": "proj-1",
            "name": "Latency spikes",
            "template": "custom",
            "prompt": "Flag slow spans",
            "sample_rate": 25,
            "output_schema": [{"name": "severity", "type": "string"}],
            "trigger_conditions": [{"field": "duration_ms", "op": "gt", "value": 1000}],
            "detection_source": "system",
            "detection_model": "model-a",
            "detection_provider": "provider-a",
            "enable_rca": True,
            "enabled": True,
        },
        headers=USER_HEADER,
    )

    assert resp.status_code == 200
    assert resp.json() == {
        "id": "det-new",
        "name": "Latency spikes",
        "project_id": "proj-1",
        "enabled": True,
        "sample_rate": 25,
        "created": True,
    }
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "name": "Latency spikes",
        "template": "custom",
        "prompt": "Flag slow spans",
        "sampleRate": 25,
        "outputSchema": [{"name": "severity", "type": "string"}],
        "triggerConditions": [{"field": "duration_ms", "op": "gt", "value": 1000}],
        "detectionSource": "system",
        "detectionModel": "model-a",
        "detectionProvider": "provider-a",
        "enableRca": True,
        "enabled": True,
        "transport": "public-api",
    }


@respx.mock
def test_create_detector_omits_absent_optionals():
    """Unset optionals are left out of the internal body entirely."""
    _mock_account_auth()
    write = _mock_write(DETECTOR_WRITE_URL, {"created": True, "detector": DETECTOR_ROW})

    resp = _client().post(
        "/api/v1/public/detectors",
        json={
            "project_id": "proj-1",
            "name": "Latency spikes",
            "template": "custom",
            "prompt": "Flag slow spans",
        },
        headers=USER_HEADER,
    )

    assert resp.status_code == 200
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "name": "Latency spikes",
        "template": "custom",
        "prompt": "Flag slow spans",
        "transport": "public-api",
    }


def test_create_detector_request_accepts_a_body_without_prompt():
    """prompt is optional at the schema level; the write service owns the
    standard-template-or-400 rule."""
    from rest.schemas.public_write import CreateDetectorRequest

    req = CreateDetectorRequest(project_id="proj-1", name="D", template="failure")
    assert req.prompt is None


@respx.mock
def test_create_detector_omits_absent_prompt():
    """A promptless body crosses without a prompt key, so the write service
    can fill the canonical template instructions."""
    _mock_account_auth()
    write = _mock_write(DETECTOR_WRITE_URL, {"created": True, "detector": DETECTOR_ROW})

    resp = _client().post(
        "/api/v1/public/detectors",
        json={"project_id": "proj-1", "name": "Latency spikes", "template": "failure"},
        headers=USER_HEADER,
    )

    assert resp.status_code == 200
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "name": "Latency spikes",
        "template": "failure",
        "transport": "public-api",
    }


@respx.mock
def test_create_detector_forwards_the_service_role_message():
    """The write service's own 403 string is the public detail, verbatim."""
    _mock_account_auth()
    _mock_write(DETECTOR_WRITE_URL, {"error": "Requires MEMBER role or higher"}, status_code=403)

    resp = _client().post(
        "/api/v1/public/detectors",
        json={"project_id": "proj-1", "name": "D", "template": "custom", "prompt": "p"},
        headers=USER_HEADER,
    )

    assert resp.status_code == 403
    assert resp.json() == {"detail": "Requires MEMBER role or higher"}


@respx.mock
def test_create_detector_forwards_the_name_conflict_409():
    """A name the write service refuses as taken is a 409 with its own message."""
    _mock_account_auth()
    _mock_write(
        DETECTOR_WRITE_URL,
        {"error": "A detector with this name already exists"},
        status_code=409,
    )

    resp = _client().post(
        "/api/v1/public/detectors",
        json={"project_id": "proj-1", "name": "loop:d-1", "template": "custom", "prompt": "p"},
        headers=USER_HEADER,
    )

    assert resp.status_code == 409
    assert resp.json() == {"detail": "A detector with this name already exists"}


@respx.mock
def test_create_detector_network_error_is_503():
    """A network error reaching the internal write route fails closed (503)."""
    _mock_account_auth()
    respx.post(DETECTOR_WRITE_URL).mock(side_effect=httpx.ConnectError("Connection refused"))

    resp = _client().post(
        "/api/v1/public/detectors",
        json={"project_id": "proj-1", "name": "D", "template": "custom", "prompt": "p"},
        headers=USER_HEADER,
    )

    assert resp.status_code == 503


@respx.mock
def test_create_detector_malformed_upstream_body_is_503():
    """A 200 body without the resource envelope is malformed → 503, never a 500."""
    _mock_account_auth()
    _mock_write(DETECTOR_WRITE_URL, {"created": True})

    resp = _client().post(
        "/api/v1/public/detectors",
        json={"project_id": "proj-1", "name": "D", "template": "custom", "prompt": "p"},
        headers=USER_HEADER,
    )

    assert resp.status_code == 503


@respx.mock
def test_create_detector_wrong_typed_envelope_is_503():
    """A 200 envelope whose fields are wrongly typed fails closed, never a 500.

    The response model rejects these, and that rejection must map to the same
    controlled 503 as a missing envelope.
    """
    _mock_account_auth()
    _mock_write(
        DETECTOR_WRITE_URL,
        {"created": True, "detector": {**DETECTOR_ROW, "sampleRate": "twenty-five"}},
    )

    resp = _client().post(
        "/api/v1/public/detectors",
        json={"project_id": "proj-1", "name": "D", "template": "custom", "prompt": "p"},
        headers=USER_HEADER,
    )

    assert resp.status_code == 503


# ── dashboard ───────────────────────────────────────────────────────────


@respx.mock
def test_create_dashboard_idempotent_hit_reports_created_false():
    """The dashboard create surfaces the idempotent created flag and translates
    the description across."""
    _mock_account_auth()
    write = _mock_write(DASHBOARD_WRITE_URL, {"created": False, "dashboard": DASHBOARD_ROW})

    resp = _client().post(
        "/api/v1/public/dashboards",
        json={"project_id": "proj-1", "name": "Spend", "description": "Spend at a glance"},
        headers=USER_HEADER,
    )

    assert resp.status_code == 200
    assert resp.json() == {
        "id": "dash-new",
        "name": "Spend",
        "project_id": "proj-1",
        "created": False,
    }
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "name": "Spend",
        "description": "Spend at a glance",
        "transport": "public-api",
    }


@respx.mock
def test_create_dashboard_omits_absent_description():
    _mock_account_auth()
    write = _mock_write(DASHBOARD_WRITE_URL, {"created": True, "dashboard": DASHBOARD_ROW})

    resp = _client().post(
        "/api/v1/public/dashboards",
        json={"project_id": "proj-1", "name": "Spend"},
        headers=USER_HEADER,
    )

    assert resp.status_code == 200
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "name": "Spend",
        "transport": "public-api",
    }


@respx.mock
def test_create_dashboard_rejects_api_key_with_403():
    """An API key is project-scoped but writes require a user credential."""
    write = _mock_write(DASHBOARD_WRITE_URL, {"created": True, "dashboard": DASHBOARD_ROW})

    resp = _client().post(
        "/api/v1/public/dashboards",
        json={"project_id": "proj-1", "name": "Spend"},
        headers=KEY_HEADER,
    )

    assert resp.status_code == 403
    assert write.call_count == 0


# ── widget ──────────────────────────────────────────────────────────────

# Canonical query-dialect spec (mirrors WidgetSpecSchema in
# frontend/ui/src/features/dashboards/types.ts).
QUERY_SPEC = {
    "view": "traces",
    "filters": [{"field": "model_name", "op": "=", "value": "model-a"}],
    "metric": {"measure": "count", "agg": "count"},
    "breakdown": None,
    "display": {"type": "number"},
}

# Canonical trace_feed-dialect spec (the trace-list predicate wire format the
# dashboard seed produces).
FEED_SPEC = {"filters": [{"field": "errors", "op": "gt", "value": 0}], "limit": 10}


def _post_widget(spec, type_="query", title="Cost"):
    return _client().post(
        "/api/v1/public/widgets",
        json={
            "project_id": "proj-1",
            "dashboard_id": "dash-1",
            "title": title,
            "type": type_,
            "spec": spec,
        },
        headers=USER_HEADER,
    )


@respx.mock
def test_create_widget_translates_display_config():
    """Widget creation is strict (created always true) and translates
    display_config across."""
    _mock_account_auth()
    write = _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})

    resp = _client().post(
        "/api/v1/public/widgets",
        json={
            "project_id": "proj-1",
            "dashboard_id": "dash-1",
            "title": "Cost",
            "type": "query",
            "spec": QUERY_SPEC,
            "display_config": {"chart": "line"},
        },
        headers=USER_HEADER,
    )

    assert resp.status_code == 200
    assert resp.json() == {
        "id": "wid-new",
        "dashboard_id": "dash-1",
        "title": "Cost",
        "type": "query",
        "created": True,
    }
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "dashboardId": "dash-1",
        "title": "Cost",
        "type": "query",
        "spec": QUERY_SPEC,
        "displayConfig": {"chart": "line"},
        "transport": "public-api",
    }


@respx.mock
def test_create_widget_omits_absent_display_config():
    _mock_account_auth()
    write = _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})

    resp = _post_widget(QUERY_SPEC)

    assert resp.status_code == 200
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "dashboardId": "dash-1",
        "title": "Cost",
        "type": "query",
        "spec": QUERY_SPEC,
        "transport": "public-api",
    }


@respx.mock
def test_create_widget_spec_forwards_only_provided_fields():
    """Optional spec fields the caller left out stay out of the forwarded body
    (the write service fills its own defaults), so what the caller sent is
    exactly what the service validates."""
    _mock_account_auth()
    write = _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})

    spec = {
        "view": "spans",
        "metric": {"measure": "duration_ms", "agg": "p95"},
        "display": {"type": "line"},
    }
    resp = _post_widget(spec)

    assert resp.status_code == 200
    assert json.loads(write.calls.last.request.content)["spec"] == spec


@respx.mock
def test_create_widget_accepts_trace_feed_spec():
    """The seed-shaped trace_feed spec passes validation and forwards verbatim."""
    _mock_account_auth()
    write = _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})

    resp = _post_widget(FEED_SPEC, type_="trace_feed")

    assert resp.status_code == 200
    assert json.loads(write.calls.last.request.content)["spec"] == FEED_SPEC


@respx.mock
def test_create_widget_rejects_hallucinated_spec_shape():
    """A spec in neither dialect fails pydantic validation (422) before any
    internal call — the model/CLI sees the real contract, not a render-time error."""
    _mock_account_auth()
    write = _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})

    resp = _post_widget(
        {
            "metric": "input_tokens",
            "source": "observations",
            "group_by": "model",
            "aggregation": "sum",
        }
    )

    assert resp.status_code == 422
    assert write.call_count == 0


@respx.mock
def test_create_widget_rejects_query_spec_under_trace_feed_type():
    """A well-formed spec of the WRONG dialect is a validation error naming the
    expected dialect."""
    _mock_account_auth()
    write = _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})

    resp = _post_widget(QUERY_SPEC, type_="trace_feed")

    assert resp.status_code == 422
    assert "TraceFeedSpec" in json.dumps(resp.json())
    assert write.call_count == 0


@respx.mock
def test_create_widget_rejects_trace_feed_spec_under_query_type():
    _mock_account_auth()
    write = _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})

    resp = _post_widget(FEED_SPEC, type_="query")

    assert resp.status_code == 422
    assert "WidgetSpec" in json.dumps(resp.json())
    assert write.call_count == 0


@respx.mock
def test_create_widget_unknown_type_forwards_for_service_message():
    """The type whitelist itself stays with the write service (canonical
    message); an unknown type with a parseable spec passes through."""
    _mock_account_auth()
    _mock_write(
        WIDGET_WRITE_URL, {"error": 'type must be "query" or "trace_feed"'}, status_code=400
    )

    resp = _post_widget(FEED_SPEC, type_="chart")

    assert resp.status_code == 400
    assert resp.json() == {"detail": 'type must be "query" or "trace_feed"'}


def test_create_widget_requires_authorization():
    """No Authorization header → 401 before any internal call."""
    resp = _client().post(
        "/api/v1/public/widgets",
        json={
            "project_id": "proj-1",
            "dashboard_id": "dash-1",
            "title": "Cost",
            "type": "query",
            "spec": QUERY_SPEC,
        },
    )
    assert resp.status_code == 401


@respx.mock
def test_create_widget_forwards_upstream_400_message():
    """The internal route's shape-check message is the public detail, verbatim."""
    _mock_account_auth()
    _mock_write(WIDGET_WRITE_URL, {"error": "title is required"}, status_code=400)

    resp = _post_widget(QUERY_SPEC, title=" ")

    assert resp.status_code == 400
    assert resp.json() == {"detail": "title is required"}


# ── alert ───────────────────────────────────────────────────────────────


@respx.mock
def test_create_alert_translates_the_rule_and_returns_the_full_record():
    """The alert create translates every field to camelCase (renotify included)
    and answers with the same detail shape ``get_alert`` serves."""
    _mock_account_auth()
    write = _mock_write(ALERT_WRITE_URL, {"created": True, "alert": ALERT_ROW})

    resp = _client().post("/api/v1/public/alerts", json=ALERT_BODY, headers=USER_HEADER)

    assert resp.status_code == 200
    assert resp.json() == {
        "created": True,
        "alert": {
            "id": "alr-new",
            "name": "P99 latency",
            "view": "SPANS",
            "measure": "latency",
            "aggregation": "p99",
            "window": "10m",
            "threshold_operator": ">",
            "threshold": 900.0,
            "status": "ACTIVE",
            "severity": "UNKNOWN",
            "severity_changed_at": None,
            "alerted_at": None,
            "last_evaluated_at": None,
            "last_error": None,
            "last_error_at": None,
            "last_notify_status": None,
            "last_notify_error": None,
            "last_notify_at": None,
            "create_time": "2026-08-01T00:00:00Z",
            "update_time": "2026-08-01T00:00:00Z",
            "creator": "Ada",
            "filters": [{"field": "model_name", "key": None, "op": "=", "value": "gpt-5"}],
            "renotify": {"mode": "EVERY", "interval_minutes": 60},
            "no_data_mode": "ZERO",
            "channels": {"slack": False, "email": "oncall@example.com"},
        },
    }
    assert json.loads(write.calls.last.request.content) == {
        "actorUserId": "u1",
        "projectId": "proj-1",
        "name": "P99 latency",
        "view": "SPANS",
        "measure": "latency",
        "aggregation": "p99",
        "filters": [{"field": "model_name", "op": "=", "value": "gpt-5"}],
        "window": "10m",
        "thresholdOperator": ">",
        "threshold": 900.0,
        "renotify": {"mode": "EVERY", "intervalMinutes": 60},
        "noDataMode": "ZERO",
        "channels": {"slack": False, "email": "oncall@example.com"},
        "transport": "public-api",
    }


@respx.mock
def test_create_alert_omits_absent_optionals():
    """No no-data mode and an OFF renotify travel without their optional keys,
    so the write service sees absent (column default / strict OFF) rather than
    null."""
    _mock_account_auth()
    write = _mock_write(ALERT_WRITE_URL, {"created": True, "alert": ALERT_ROW})
    body = {
        k: v
        for k, v in ALERT_BODY.items()
        if k not in ("no_data_mode", "filters", "renotify", "channels")
    }
    body["renotify"] = {"mode": "OFF"}

    resp = _client().post("/api/v1/public/alerts", json=body, headers=USER_HEADER)

    assert resp.status_code == 200
    sent = json.loads(write.calls.last.request.content)
    assert "channels" not in sent
    assert "noDataMode" not in sent
    assert sent["renotify"] == {"mode": "OFF"}
    # Filters default to an empty list rather than being left out: the write
    # service's shape requires the array.
    assert sent["filters"] == []


@respx.mock
def test_create_alert_sends_a_key_only_on_a_keyed_filter():
    """An unkeyed filter travels without ``key`` (the write service's strict
    shape refuses a null one); a keyed filter carries its key through."""
    _mock_account_auth()
    write = _mock_write(ALERT_WRITE_URL, {"created": True, "alert": ALERT_ROW})
    body = {
        **ALERT_BODY,
        "filters": [
            {"field": "metadata", "key": "tenant", "op": "=", "value": "acme"},
            {"field": "status", "op": "=", "value": 200},
        ],
    }

    resp = _client().post("/api/v1/public/alerts", json=body, headers=USER_HEADER)

    assert resp.status_code == 200
    assert json.loads(write.calls.last.request.content)["filters"] == [
        {"field": "metadata", "key": "tenant", "op": "=", "value": "acme"},
        {"field": "status", "op": "=", "value": 200.0},
    ]


@respx.mock
def test_create_alert_rejects_api_key_with_403():
    """An API key is project-scoped but writes require a user credential —
    refused before any lookup."""
    write = _mock_write(ALERT_WRITE_URL, {"created": True, "alert": ALERT_ROW})

    resp = _client().post("/api/v1/public/alerts", json=ALERT_BODY, headers=KEY_HEADER)

    assert resp.status_code == 403
    assert write.call_count == 0


@respx.mock
def test_create_alert_forwards_the_cap_409_message():
    """The per-project cap is the write service's 409 and its message must
    reach the caller as-is — the proxy's generic name-conflict fallback would
    be wrong here."""
    _mock_account_auth()
    _mock_write(
        ALERT_WRITE_URL,
        {"error": "This project has reached its limit of 100 alerts"},
        status_code=409,
    )

    resp = _client().post("/api/v1/public/alerts", json=ALERT_BODY, headers=USER_HEADER)

    assert resp.status_code == 409
    assert resp.json() == {"detail": "This project has reached its limit of 100 alerts"}


@respx.mock
def test_create_alert_forwards_upstream_400_message():
    """Deep validation (measure per view, filter evaluability) lives in the
    write service; its message is the public detail."""
    _mock_account_auth()
    _mock_write(ALERT_WRITE_URL, {"error": "Invalid aggregation for measure"}, status_code=400)

    resp = _client().post("/api/v1/public/alerts", json=ALERT_BODY, headers=USER_HEADER)

    assert resp.status_code == 400
    assert resp.json() == {"detail": "Invalid aggregation for measure"}


@respx.mock
@pytest.mark.parametrize(
    "override",
    [
        {"view": "TRACES"},
        {"aggregation": "median"},
        {"window": "3m"},
        {"threshold_operator": "~"},
        {"renotify": {"mode": "SOMETIMES"}},
        {"renotify": {"mode": "EVERY"}},
        {"renotify": {"mode": "EVERY", "interval_minutes": 0}},
        {"renotify": {"mode": "OFF", "interval_minutes": 5}},
        {"no_data_mode": "SILENT"},
        {"threshold": "high"},
        {"filters": [{"field": "model_name", "op": "in", "value": "gpt-5"}]},
        {"filters": [{"field": "model_name", "op": "="}]},
        {"filters": [{"field": "model_name", "op": "=", "value": "gpt-5", "keyy": "tenant"}]},
    ],
)
def test_create_alert_rejects_values_outside_the_stable_vocabulary_with_422(override):
    """The enums pinned in the request model are rejected before the proxy."""
    _mock_account_auth()
    write = _mock_write(ALERT_WRITE_URL, {"created": True, "alert": ALERT_ROW})

    resp = _client().post(
        "/api/v1/public/alerts", json={**ALERT_BODY, **override}, headers=USER_HEADER
    )

    assert resp.status_code == 422
    assert write.call_count == 0


@respx.mock
def test_create_alert_malformed_upstream_body_is_503():
    _mock_account_auth()
    _mock_write(ALERT_WRITE_URL, {"created": True, "alert": {"id": "alr-new"}})

    resp = _client().post("/api/v1/public/alerts", json=ALERT_BODY, headers=USER_HEADER)

    assert resp.status_code == 503
    assert resp.json() == {"detail": "Write service error"}


# ── loop ────────────────────────────────────────────────────────────────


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


# ── non-finite floats (NaN / Infinity) ──────────────────────────────────

_JSON_HEADERS = {**USER_HEADER, "Content-Type": "application/json"}

_NON_FINITE_BODIES = [
    (
        "/api/v1/public/widgets",
        '{"project_id": "proj-1", "dashboard_id": "dash-1", "title": "Cost",'
        ' "type": "query", "spec": {"value": NaN}}',
    ),
    (
        "/api/v1/public/widgets",
        '{"project_id": "proj-1", "dashboard_id": "dash-1", "title": "Cost",'
        ' "type": "query", "spec": {}, "display_config": {"a": Infinity}}',
    ),
    (
        "/api/v1/public/detectors",
        '{"project_id": "proj-1", "name": "D", "template": "custom",'
        ' "prompt": "p", "output_schema": [-Infinity]}',
    ),
    (
        "/api/v1/public/detectors",
        '{"project_id": "proj-1", "name": "D", "template": "custom",'
        ' "prompt": "p", "trigger_conditions": [{"value": NaN}]}',
    ),
    (
        "/api/v1/public/alerts",
        '{"project_id": "proj-1", "name": "A", "view": "SPANS", "measure": "latency",'
        ' "aggregation": "p99", "window": "10m", "threshold_operator": ">",'
        ' "threshold": NaN, "renotify": {"mode": "OFF"}}',
    ),
    (
        "/api/v1/public/alerts",
        '{"project_id": "proj-1", "name": "A", "view": "SPANS", "measure": "latency",'
        ' "aggregation": "p99", "window": "10m", "threshold_operator": ">",'
        ' "threshold": 1, "renotify": {"mode": "OFF"},'
        ' "filters": [{"field": "name", "op": "=", "value": Infinity}]}',
    ),
]


@respx.mock
@pytest.mark.parametrize(("path", "body"), _NON_FINITE_BODIES)
def test_non_finite_floats_are_a_422_not_a_500(path, body):
    """Bare NaN/Infinity tokens in a JSON payload field are a clean 422.

    ``json.loads`` accepts the bare tokens, but the proxy's httpx client
    re-encodes with ``allow_nan=False`` — without schema-level rejection the
    encode raises an uncaught ValueError and the route 500s. The schema layer
    must turn these into a validation error instead.
    """
    _mock_account_auth()
    _mock_write(DETECTOR_WRITE_URL, {"created": True, "detector": DETECTOR_ROW})
    _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})
    _mock_write(ALERT_WRITE_URL, {"created": True, "alert": ALERT_ROW})

    resp = _client().post(path, content=body, headers=_JSON_HEADERS)

    assert resp.status_code == 422


# ── payload size bounds ─────────────────────────────────────────────────

# Just over the 32 KiB per-field cap once serialized.
_OVERSIZED_BLOB = "x" * (32 * 1024 + 1)

_OVERSIZED_BODIES = [
    (
        "/api/v1/public/widgets",
        {
            "project_id": "proj-1",
            "dashboard_id": "dash-1",
            "title": "Cost",
            "type": "query",
            # The spec is typed, so the only way past the cap is a huge value.
            "spec": {
                **QUERY_SPEC,
                "filters": [{"field": "model_name", "op": "=", "value": _OVERSIZED_BLOB}],
            },
        },
    ),
    (
        "/api/v1/public/widgets",
        {
            "project_id": "proj-1",
            "dashboard_id": "dash-1",
            "title": "Cost",
            "type": "query",
            "spec": QUERY_SPEC,
            "display_config": {"blob": _OVERSIZED_BLOB},
        },
    ),
    (
        "/api/v1/public/detectors",
        {
            "project_id": "proj-1",
            "name": "D",
            "template": "custom",
            "prompt": "p",
            "output_schema": [_OVERSIZED_BLOB],
        },
    ),
    (
        "/api/v1/public/detectors",
        {
            "project_id": "proj-1",
            "name": "D",
            "template": "custom",
            "prompt": "p",
            "trigger_conditions": [{"blob": _OVERSIZED_BLOB}],
        },
    ),
    (
        "/api/v1/public/alerts",
        {**ALERT_BODY, "filters": [{"field": "name", "op": "=", "value": _OVERSIZED_BLOB}]},
    ),
]


@respx.mock
@pytest.mark.parametrize(("path", "body"), _OVERSIZED_BODIES)
def test_oversized_json_payload_fields_are_a_422(path, body):
    """A JSON payload field over the per-field byte cap is rejected with 422.

    These fields are persisted verbatim into Postgres JSONB and the write
    rate bucket only limits request count — without a size bound one caller
    could write unbounded JSONB volume within their request budget.
    """
    _mock_account_auth()
    _mock_write(DETECTOR_WRITE_URL, {"created": True, "detector": DETECTOR_ROW})
    _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})
    _mock_write(ALERT_WRITE_URL, {"created": True, "alert": ALERT_ROW})

    resp = _client().post(path, json=body, headers=USER_HEADER)

    assert resp.status_code == 422
    assert "32768 bytes" in json.dumps(resp.json())


@respx.mock
def test_json_payload_field_at_the_cap_is_accepted():
    """A payload just under the byte cap passes through unchanged."""
    _mock_account_auth()
    write = _mock_write(WIDGET_WRITE_URL, {"created": True, "widget": WIDGET_ROW})

    resp = _client().post(
        "/api/v1/public/widgets",
        json={
            "project_id": "proj-1",
            "dashboard_id": "dash-1",
            "title": "Cost",
            "type": "query",
            "spec": {
                **QUERY_SPEC,
                "filters": [{"field": "model_name", "op": "=", "value": "x" * (32 * 1024 - 200)}],
            },
        },
        headers=USER_HEADER,
    )

    assert resp.status_code == 200
    assert write.call_count == 1
