"""Pins the credential and minimum API-key scope for every ``/api/v1/public`` route."""

import pytest
from fastapi import HTTPException
from fastapi.routing import APIRoute
from starlette.requests import Request

from rest.main import app
from rest.openapi_public import _TOOL_CURATION
from rest.routers.public.deps import AuthResult
from rest.routers.public.key_scope import READ_ONLY_SCOPE_DETAIL, enforce_key_scope
from rest.routers.public.oauth_access import OAUTH_WRITE_OPERATIONS

PUBLIC_PREFIX = "/api/v1/public"

_CREDENTIALS = {
    "authenticate_and_stamp_identity": "key",
    "authenticate_and_stamp_public_caller": "key-or-user",
    "authenticate_and_stamp_account_caller": "user",
    # A user login, or an OAuth token whose scope and live consent allow writing.
    "authenticate_and_stamp_project_writer": "user-or-oauth-write",
}

# The credentials no API key can satisfy.
_USER_CREDENTIALS = {"user", "user-or-oauth-write"}

_ADMIN_SCOPE_DEPENDENCIES = {"require_admin_key_scope"}

# Derived independently from _TOOL_CURATION to cross-check enforce_key_scope.
_READ_ONLY_OPERATIONS = frozenset(
    op_id for op_id, entry in _TOOL_CURATION.items() if entry.get("readOnly") is True
)

# (method, path, credential, scope) sorted by path, method, credential, scope.
EXPECTED_ROUTE_SCOPES = (
    ("GET", "/api/v1/public/alerts", "key-or-user", "read"),
    ("POST", "/api/v1/public/alerts", "user", "n/a"),
    ("DELETE", "/api/v1/public/alerts/{alert_id}", "user", "n/a"),
    ("GET", "/api/v1/public/alerts/{alert_id}", "key-or-user", "read"),
    ("PATCH", "/api/v1/public/alerts/{alert_id}", "user", "n/a"),
    ("PATCH", "/api/v1/public/alerts/{alert_id}/status", "user", "n/a"),
    ("GET", "/api/v1/public/api-keys", "key", "admin"),
    ("POST", "/api/v1/public/api-keys", "key", "admin"),
    ("DELETE", "/api/v1/public/api-keys/{key_id}", "key", "admin"),
    ("GET", "/api/v1/public/dashboards", "key-or-user", "read"),
    ("POST", "/api/v1/public/dashboards", "user", "n/a"),
    ("DELETE", "/api/v1/public/dashboards/{dashboard_id}", "user", "n/a"),
    ("GET", "/api/v1/public/dashboards/{dashboard_id}", "key-or-user", "read"),
    ("PATCH", "/api/v1/public/dashboards/{dashboard_id}", "user", "n/a"),
    ("GET", "/api/v1/public/dashboards/{dashboard_id}/data", "key-or-user", "read"),
    ("GET", "/api/v1/public/dataset-versions/{subpath:path}", "key", "read"),
    ("GET", "/api/v1/public/dataset-versions/{version_id}", "key-or-user", "read"),
    ("GET", "/api/v1/public/datasets", "key", "read"),
    ("GET", "/api/v1/public/datasets", "key-or-user", "read"),
    ("POST", "/api/v1/public/datasets", "key", "ingest"),
    ("GET", "/api/v1/public/datasets/{dataset_id}", "key-or-user", "read"),
    ("POST", "/api/v1/public/datasets/{dataset_id}/test-cases", "user", "n/a"),
    ("GET", "/api/v1/public/datasets/{dataset_id}/versions", "key-or-user", "read"),
    ("GET", "/api/v1/public/datasets/{subpath:path}", "key", "read"),
    ("PATCH", "/api/v1/public/datasets/{subpath:path}", "key", "ingest"),
    ("POST", "/api/v1/public/datasets/{subpath:path}", "key", "ingest"),
    ("GET", "/api/v1/public/detectors", "key-or-user", "read"),
    ("POST", "/api/v1/public/detectors", "user-or-oauth-write", "n/a"),
    ("GET", "/api/v1/public/detectors/findings", "key-or-user", "read"),
    ("GET", "/api/v1/public/detectors/findings/{finding_id}", "key-or-user", "read"),
    ("GET", "/api/v1/public/detectors/traces/{trace_id}/finding", "key-or-user", "read"),
    ("DELETE", "/api/v1/public/detectors/{detector_id}", "user", "n/a"),
    ("GET", "/api/v1/public/detectors/{detector_id}", "key-or-user", "read"),
    ("PATCH", "/api/v1/public/detectors/{detector_id}", "user", "n/a"),
    ("GET", "/api/v1/public/evaluation-runs", "key-or-user", "read"),
    ("POST", "/api/v1/public/evaluation-runs", "key", "ingest"),
    ("GET", "/api/v1/public/evaluation-runs/{run_id}", "key-or-user", "read"),
    ("POST", "/api/v1/public/evaluation-runs/{run_id}/complete", "key", "ingest"),
    ("POST", "/api/v1/public/evaluation-runs/{run_id}/results", "key", "ingest"),
    ("POST", "/api/v1/public/evaluation-runs/{subpath:path}", "key", "ingest"),
    ("GET", "/api/v1/public/evaluations", "key-or-user", "read"),
    ("GET", "/api/v1/public/labels", "key-or-user", "read"),
    ("POST", "/api/v1/public/labels", "key", "ingest"),
    ("GET", "/api/v1/public/loop-memory", "key-or-user", "read"),
    ("GET", "/api/v1/public/loops", "key-or-user", "read"),
    ("POST", "/api/v1/public/loops", "user", "n/a"),
    ("DELETE", "/api/v1/public/loops/{loop_id}", "user", "n/a"),
    ("GET", "/api/v1/public/loops/{loop_id}", "key-or-user", "read"),
    ("PATCH", "/api/v1/public/loops/{loop_id}", "user", "n/a"),
    ("GET", "/api/v1/public/loops/{loop_id}/runs", "key-or-user", "read"),
    ("POST", "/api/v1/public/loops/{loop_id}/runs", "user", "n/a"),
    ("GET", "/api/v1/public/loops/{loop_id}/runs/{run_id}", "key-or-user", "read"),
    ("PATCH", "/api/v1/public/loops/{loop_id}/status", "user", "n/a"),
    ("GET", "/api/v1/public/projects", "user", "n/a"),
    ("POST", "/api/v1/public/projects", "user", "n/a"),
    ("DELETE", "/api/v1/public/projects/{project_id}", "user", "n/a"),
    ("PATCH", "/api/v1/public/projects/{project_id}", "user", "n/a"),
    ("POST", "/api/v1/public/projects/{project_id}/api-keys", "user", "n/a"),
    ("DELETE", "/api/v1/public/projects/{project_id}/api-keys/{key_id}", "user", "n/a"),
    ("GET", "/api/v1/public/sessions", "key-or-user", "read"),
    ("GET", "/api/v1/public/sessions/{session_id}", "key-or-user", "read"),
    ("GET", "/api/v1/public/signals", "key-or-user", "read"),
    ("GET", "/api/v1/public/signals/{signal_id}", "key-or-user", "read"),
    ("PATCH", "/api/v1/public/signals/{signal_id}/status", "user-or-oauth-write", "n/a"),
    ("POST", "/api/v1/public/sql", "key-or-user", "read"),
    ("GET", "/api/v1/public/sql/schema", "key-or-user", "read"),
    ("POST", "/api/v1/public/trace-deletions", "key", "admin"),
    ("GET", "/api/v1/public/trace-deletions/{deletion_id}", "key", "admin"),
    ("GET", "/api/v1/public/traces", "key-or-user", "read"),
    ("POST", "/api/v1/public/traces", "key", "ingest"),
    ("GET", "/api/v1/public/traces/filter-values/{field}", "key-or-user", "read"),
    ("GET", "/api/v1/public/traces/{trace_id}", "key-or-user", "read"),
    ("GET", "/api/v1/public/traces/{trace_id}/export", "key-or-user", "read"),
    ("GET", "/api/v1/public/whoami", "key", "read"),
    ("GET", "/api/v1/public/whoami/check", "key-or-user", "read"),
    ("POST", "/api/v1/public/widgets", "user-or-oauth-write", "n/a"),
    ("POST", "/api/v1/public/widgets/query", "key-or-user", "read"),
    ("DELETE", "/api/v1/public/widgets/{widget_id}", "user", "n/a"),
    ("GET", "/api/v1/public/widgets/{widget_id}", "key-or-user", "read"),
    ("PATCH", "/api/v1/public/widgets/{widget_id}", "user", "n/a"),
    ("GET", "/api/v1/public/widgets/{widget_id}/data", "key-or-user", "read"),
    ("GET", "/api/v1/public/workspaces", "user", "n/a"),
    ("POST", "/api/v1/public/workspaces", "user", "n/a"),
    ("DELETE", "/api/v1/public/workspaces/{workspace_id}", "user", "n/a"),
    ("PATCH", "/api/v1/public/workspaces/{workspace_id}", "user", "n/a"),
)


def _dependency_names(dependant, out: set[str]) -> set[str]:
    if dependant.call is not None:
        out.add(getattr(dependant.call, "__name__", str(dependant.call)))
    for sub in dependant.dependencies:
        _dependency_names(sub, out)
    return out


def _public_routes() -> list[APIRoute]:
    return [
        route
        for route in app.routes
        if isinstance(route, APIRoute) and route.path.startswith(PUBLIC_PREFIX)
    ]


def _route_scope(route: APIRoute, method: str, names: set[str], credential: str) -> str:
    if names & _ADMIN_SCOPE_DEPENDENCIES:
        return "admin"
    if credential in _USER_CREDENTIALS:
        return "n/a"
    if method == "GET" or route.operation_id in _READ_ONLY_OPERATIONS:
        return "read"
    return "ingest"


def _actual_route_scopes() -> tuple[tuple[str, str, str, str], ...]:
    rows: set[tuple[str, str, str, str]] = set()
    for route in _public_routes():
        names = _dependency_names(route.dependant, set())
        credentials = sorted(_CREDENTIALS[name] for name in names & _CREDENTIALS.keys())
        assert len(credentials) == 1, (
            f"{route.path} resolves {len(credentials)} stamped credentials ({credentials}); "
            "a public route must authenticate through exactly one."
        )
        for method in sorted(route.methods - {"HEAD", "OPTIONS"}):
            scope = _route_scope(route, method, names, credentials[0])
            rows.add((method, route.path, credentials[0], scope))
    return tuple(sorted(rows, key=lambda row: (row[1], row[0], row[2], row[3])))


def test_every_public_route_has_a_declared_credential_and_scope():
    actual = _actual_route_scopes()
    expected = EXPECTED_ROUTE_SCOPES
    added = [row for row in actual if row not in expected]
    removed = [row for row in expected if row not in actual]
    assert actual == expected, (
        "the public surface's credential/scope table is out of date.\n"
        f"not in the table: {added}\n"
        f"no longer on the app: {removed}"
    )


def test_no_key_reachable_route_is_missing_a_scope_decision():
    undecided = [
        row
        for row in _actual_route_scopes()
        if row[2] not in _USER_CREDENTIALS and row[3] not in ("read", "ingest", "admin")
    ]
    assert not undecided, undecided


def test_no_key_reachable_write_resolves_to_read():
    routes = {
        (method, route.path): route
        for route in _public_routes()
        for method in route.methods - {"HEAD", "OPTIONS"}
    }
    writes = [
        (method, path)
        for method, path, credential, _scope in EXPECTED_ROUTE_SCOPES
        if credential not in _USER_CREDENTIALS
        and method not in ("GET", "HEAD")
        and routes[(method, path)].operation_id not in _READ_ONLY_OPERATIONS
    ]
    assert writes, "expected key-reachable writes on the public surface"
    leaks = []
    for method, path in writes:
        request = _routed_request(routes[(method, path)], method)
        try:
            enforce_key_scope(request, _key("read"))
        except HTTPException as exc:
            if exc.status_code == 403 and exc.detail == READ_ONLY_SCOPE_DETAIL:
                continue
            leaks.append((method, path, exc.status_code, exc.detail))
        else:
            leaks.append((method, path, "admitted"))
    assert not leaks, leaks
    assert {"run_sql", "run_widget_query"} == _READ_ONLY_OPERATIONS


def _key(scope: str) -> AuthResult:
    return AuthResult(
        project_id="proj-1",
        workspace_id="ws-1",
        billing_plan="pro",
        ingestion_blocked=False,
        kind="api_key",
        scope=scope,
    )


def _routed_request(route: APIRoute, method: str) -> Request:
    return Request({"type": "http", "method": method, "route": route, "headers": []})


def _key_reachable_operations():
    by_key = {(row[0], row[1], row[2]): row[3] for row in EXPECTED_ROUTE_SCOPES}
    out = []
    for route in _public_routes():
        names = _dependency_names(route.dependant, set())
        credentials = [_CREDENTIALS[name] for name in names & _CREDENTIALS.keys()]
        if set(credentials) <= _USER_CREDENTIALS or names & _ADMIN_SCOPE_DEPENDENCIES:
            continue
        for method in sorted(route.methods - {"HEAD", "OPTIONS"}):
            out.append((route, method, by_key[(method, route.path, credentials[0])]))
    return out


@pytest.mark.parametrize("scope", ["read", "ingest", "admin"])
def test_the_enforcement_agrees_with_the_table(scope):
    operations = _key_reachable_operations()
    assert operations
    for route, method, table_scope in operations:
        request = _routed_request(route, method)
        should_pass = scope != "read" or table_scope == "read"
        if should_pass:
            enforce_key_scope(request, _key(scope))
            continue
        with pytest.raises(HTTPException) as exc_info:
            enforce_key_scope(request, _key(scope))
        assert exc_info.value.status_code == 403, (method, route.path)
        assert exc_info.value.detail == READ_ONLY_SCOPE_DETAIL, (method, route.path)


def test_user_only_routes_are_unreachable_by_any_key():
    user_only = [row for row in _actual_route_scopes() if row[2] in _USER_CREDENTIALS]
    assert user_only, "expected the account/project write surface to be user-only"
    assert all(row[3] == "n/a" for row in user_only)


def test_oauth_writes_are_exactly_the_pinned_project_confirm_writes():
    """The routes that take an OAuth write token are the pinned list, no more and no fewer."""
    using = {
        route.operation_id
        for route in _public_routes()
        if "authenticate_and_stamp_project_writer" in _dependency_names(route.dependant, set())
    }
    assert using == OAUTH_WRITE_OPERATIONS
    assert {"set_signal_status", "create_detector", "create_widget"} == OAUTH_WRITE_OPERATIONS
    for operation_id in OAUTH_WRITE_OPERATIONS:
        policy = _TOOL_CURATION[operation_id]["policy"]
        assert policy["tenancy"] == "project", operation_id
        assert policy["approvalClass"] == "confirm", operation_id
