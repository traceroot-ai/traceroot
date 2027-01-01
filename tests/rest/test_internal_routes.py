"""Guards for the internal route table.

The internal router is assembled from one module per surface. A sub-router
that silently stops being included, or a route that loses its secret check,
passes every test except the ones that hit that exact endpoint — and not every
endpoint has one. Pin the whole table here instead.
"""

from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from rest.main import app
from rest.routers.internal.auth import verify_internal_secret
from shared.config import settings

INTERNAL_PREFIX = "/api/v1/internal/"

EXPECTED_ROUTES = {
    ("GET", "/api/v1/internal/usage/total"),
    ("GET", "/api/v1/internal/usage/details"),
    # The usage log (append-only): new traces and spans per window, for billing,
    # and how many of them came back after the 24 h lookback.
    ("GET", "/api/v1/internal/usage/log"),
    ("GET", "/api/v1/internal/usage/log/repeats"),
    ("POST", "/api/v1/internal/detector-runs"),
    ("POST", "/api/v1/internal/detector-findings"),
    ("GET", "/api/v1/internal/detector-runs"),
    ("GET", "/api/v1/internal/traces/{trace_id}/spans-jsonl"),
    ("GET", "/api/v1/internal/traces/{trace_id}/start-time"),
    ("GET", "/api/v1/internal/traces/{trace_id}/time-since-last-span"),
    ("GET", "/api/v1/internal/traces/{trace_id}/findings"),
    ("GET", "/api/v1/internal/traces/{trace_id}/detector-runs"),
    ("GET", "/api/v1/internal/detector-window-summary"),
    ("GET", "/api/v1/internal/trace-counts"),
    ("POST", "/api/v1/internal/traces"),
    ("POST", "/api/v1/internal/traces/agent"),
    ("GET", "/api/v1/internal/label-target"),
    ("POST", "/api/v1/internal/rate-limit"),
    # Alerts (#1889): the worker asks REST to evaluate a rule's measure over a window.
    ("POST", "/api/v1/internal/alert-evaluate"),
    # Dashboard mirror for the agent (be0f0f29): read-only listing and detail,
    # mounted from routers/project_dashboards.py rather than routers/internal/.
    ("GET", "/api/v1/internal/projects/{project_id}/dashboards"),
    ("GET", "/api/v1/internal/projects/{project_id}/dashboards/{dashboard_id}"),
    # Dashboard data mirror (#2196): the agent reads a dashboard's widgets' data.
    ("GET", "/api/v1/internal/projects/{project_id}/dashboards/{dashboard_id}/data"),
    # Single-widget mirrors: one widget's definition, and its rows over a window.
    ("GET", "/api/v1/internal/projects/{project_id}/widgets/{widget_id}"),
    ("GET", "/api/v1/internal/projects/{project_id}/widgets/{widget_id}/data"),
    # Alerts mirror for the agent (#2196): read-only listing and detail,
    # mounted from routers/project_alerts.py.
    ("GET", "/api/v1/internal/projects/{project_id}/alerts"),
    ("GET", "/api/v1/internal/projects/{project_id}/alerts/{alert_id}"),
    # Evaluation mirrors for the agent: one run's summary, and the dataset reads,
    # mounted from routers/project_evaluations.py.
    ("GET", "/api/v1/internal/projects/{project_id}/evaluation-runs/{run_id}"),
    ("GET", "/api/v1/internal/projects/{project_id}/datasets"),
    ("GET", "/api/v1/internal/projects/{project_id}/datasets/{dataset_id}"),
    ("GET", "/api/v1/internal/projects/{project_id}/datasets/{dataset_id}/versions"),
    ("GET", "/api/v1/internal/projects/{project_id}/dataset-versions/{version_id}"),
    # SQL mirror for the Loop agent, mounted from routers/project_sql.py.
    ("POST", "/api/v1/internal/projects/{project_id}/sql"),
    ("GET", "/api/v1/internal/projects/{project_id}/sql/schema"),
    # Signal assignment (ee/signals): the worker reads waiting hits and writes
    # the ClickHouse copy of assignments, and checks a trace's hits are settled
    # before its RCA.
    ("GET", "/api/v1/internal/signals/waiting-hits"),
    ("POST", "/api/v1/internal/signals/assignments"),
    ("POST", "/api/v1/internal/signals/reassign"),
    ("POST", "/api/v1/internal/signals/unsettled-runs"),
    # When a project first received a trace, for the web app's first-trace time.
    ("GET", "/api/v1/internal/projects/{project_id}/first-trace"),
    # The detector service's daily sweep of trace data past each project's TTL.
    ("POST", "/api/v1/internal/trace-ttl/sweep"),
    # The detector service's five-minute tick that moves trace deletion requests forward.
    ("POST", "/api/v1/internal/trace-deletions/tick"),
    # Repair evidence: the host writes an attempt's evidence once and reads it back checked.
    ("PUT", "/api/v1/internal/repair-evidence/{project_id}/{attempt_id}/{kind}"),
    ("GET", "/api/v1/internal/repair-evidence/{project_id}/{attempt_id}/{kind}"),
    # The detector service's daily sweep of expired and orphaned repair evidence.
    ("POST", "/api/v1/internal/repair-evidence/sweep"),
}


def _internal_routes() -> list[APIRoute]:
    return [r for r in app.routes if isinstance(r, APIRoute) and r.path.startswith(INTERNAL_PREFIX)]


def test_internal_route_table_is_exactly_the_expected_set():
    actual = {(method, route.path) for route in _internal_routes() for method in route.methods}
    assert actual == EXPECTED_ROUTES


def test_every_internal_route_requires_the_internal_secret():
    # route.dependant covers both attachment styles: router-level
    # `dependencies=[Depends(...)]` and a signature parameter.
    for route in _internal_routes():
        calls = [d.call for d in route.dependant.dependencies]
        assert verify_internal_secret in calls, f"{sorted(route.methods)} {route.path}"


def test_unset_server_secret_fails_closed_with_503(monkeypatch):
    """No configured secret must reject every caller, not let every caller through."""
    monkeypatch.setattr(settings, "internal_api_secret", "")
    resp = TestClient(app).get(
        "/api/v1/internal/detector-runs",
        params={"project_id": "p1", "detector_id": "d1"},
        headers={"X-Internal-Secret": "anything"},
    )
    assert resp.status_code == 503
