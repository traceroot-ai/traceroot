"""The credential and scope every public route requires, pinned as one table.

#2416 is not that a route is under-protected today — it is that the Python
service had no way to *say* a route needs more than an ``ingest`` key, so the
next administrative route would ship without one and a review would have nothing
to notice. A dependency that nobody is obliged to reach for does not fix that on
its own. This does: every operation under ``/api/v1/public`` appears below with
the credential it accepts and the key scope it requires, read off the live
dependency graph rather than from source text. Adding a route, or changing what
one accepts, fails here until the table says so — which is the point where
someone has to state the scope out loud.

The two columns are independent, and both are read from the route:

* **credential** — which of the three stamped annotations the route depends on.
  ``key`` is API-key-only, ``key-or-user`` takes either, ``user`` rejects API
  keys outright with a 403 before scope is ever consulted.
* **scope** — the lowest key scope the route admits, one of three ordered
  levels ``read < ingest < admin``. It is ``n/a`` on a ``user`` route, where no
  key arrives to scope.

The levels, and where each comes from:

* ``read`` — every key-reachable read: each GET, plus the two reads whose input
  travels in a POST body and which the tool curation marks ``readOnly``
  (``POST /sql``, ``POST /widgets/query``). Any valid key passes, including a
  ``read`` key, which can read project data but not write it.
* ``ingest`` — every other key-reachable route: trace ingestion, labels, and the
  evaluation SDK's dataset and run reporting writes. A ``read`` key is refused
  (403, read-only message). Nothing opts a route into this: both key-accepting
  stamp functions derive it from the method (``key_scope.enforce_key_scope``), so a
  write added later is refused to a ``read`` key without anyone remembering to.
  The evaluation writes stop at ``ingest`` rather than ``admin`` deliberately:
  the SDK performs them with the very key it sends telemetry with, so requiring
  ``admin`` there would break every project whose keys were minted after the
  scope default changed, while hardening nothing.
* ``admin`` — key management and trace deletion, which depend on
  ``require_admin_key_scope``.

The key-management routes are proxies to the control plane, which requires the
same scope and re-validates independently, so the requirement recorded here is
the local half of two checks rather than the only one.
"""

import pytest
from fastapi import HTTPException
from fastapi.routing import APIRoute
from starlette.requests import Request

from rest.main import app
from rest.openapi_public import _TOOL_CURATION
from rest.routers.public.deps import AuthResult
from rest.routers.public.key_scope import READ_ONLY_SCOPE_DETAIL, enforce_key_scope

PUBLIC_PREFIX = "/api/v1/public"

# Stamped auth dependency → the credential label used in the table below.
_CREDENTIALS = {
    "authenticate_and_stamp_identity": "key",
    "authenticate_and_stamp_public_caller": "key-or-user",
    "authenticate_and_stamp_account_caller": "user",
}

# Dependencies that raise the scope requirement to ``admin``.
_ADMIN_SCOPE_DEPENDENCIES = {"require_admin_key_scope"}

# The non-GET operations a ``read`` key may call: the tool curation's
# ``readOnly`` reads. Derived here from the curation itself rather than from the
# enforcement module, so the table and the enforcement are two readings of it.
_READ_ONLY_OPERATIONS = frozenset(
    op_id for op_id, entry in _TOOL_CURATION.items() if entry.get("readOnly") is True
)

# (method, path, credential, scope). Sorted by path, then method, then row.
#
# ``GET /api/v1/public/datasets`` appears twice on purpose: the dataset read and
# the evaluation gateway's forwarding route are both registered on it, and the
# read is declared first so it is the one that matches. The table records what is
# registered, not what wins, so a reordering that changed the answer shows up as
# a reordering here too. Both require the same scope, so neither order is a hole.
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
    ("GET", "/api/v1/public/datasets/{dataset_id}/versions", "key-or-user", "read"),
    ("GET", "/api/v1/public/datasets/{subpath:path}", "key", "read"),
    ("PATCH", "/api/v1/public/datasets/{subpath:path}", "key", "ingest"),
    ("POST", "/api/v1/public/datasets/{subpath:path}", "key", "ingest"),
    ("GET", "/api/v1/public/detectors", "key-or-user", "read"),
    ("POST", "/api/v1/public/detectors", "user", "n/a"),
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
    ("PATCH", "/api/v1/public/signals/{signal_id}/status", "user", "n/a"),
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
    ("POST", "/api/v1/public/widgets", "user", "n/a"),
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
    """Collect the name of every callable in a route's dependency tree."""
    if dependant.call is not None:
        out.add(getattr(dependant.call, "__name__", str(dependant.call)))
    for sub in dependant.dependencies:
        _dependency_names(sub, out)
    return out


def _public_routes() -> list[APIRoute]:
    """Every operation registered under the public prefix."""
    return [
        route
        for route in app.routes
        if isinstance(route, APIRoute) and route.path.startswith(PUBLIC_PREFIX)
    ]


def _route_scope(route: APIRoute, method: str, names: set[str], credential: str) -> str:
    """The lowest key scope one method of a route admits (see the module docstring)."""
    if names & _ADMIN_SCOPE_DEPENDENCIES:
        return "admin"
    if credential == "user":
        return "n/a"
    if method == "GET" or route.operation_id in _READ_ONLY_OPERATIONS:
        return "read"
    return "ingest"


def _actual_route_scopes() -> tuple[tuple[str, str, str, str], ...]:
    """Read the credential and scope of every public operation off the app."""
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
    # Path first so the table reads like the surface, then the whole row, so the
    # two routes registered on `GET /datasets` have one stable order.
    return tuple(sorted(rows, key=lambda row: (row[1], row[0], row[2], row[3])))


def test_every_public_route_has_a_declared_credential_and_scope():
    """The public surface's authorization, route by route.

    A failure here is not a bug in this test. Either a route was added or changed
    and the table has to record its credential and scope, or a route's
    authorization changed without anyone intending it.
    """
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
    """Every route a key can reach names a scope — never nothing.

    The guard the issue asks for, stated independently of the table: a route that
    accepts an API key and resolves no scope at all would be the gap, whether or
    not the table happened to be updated.
    """
    undecided = [
        row
        for row in _actual_route_scopes()
        if row[2] != "user" and row[3] not in ("read", "ingest", "admin")
    ]
    assert not undecided, undecided


def test_no_key_reachable_write_resolves_to_read():
    """Every key-reachable write refuses a ``read`` key, checked on the real enforcement.

    The invariant behind the ``read`` level, stated apart from how the table is
    derived: for each key-reachable route and method in the table that is not a
    GET/HEAD and not a curated ``readOnly`` operation, the central check both
    stamp functions run (``enforce_key_scope``) must refuse a ``read`` key with
    the read-only message. A wider notion of "read" in the enforcement — a
    method or operation let through that should not be — fails here.
    """
    routes = {
        (method, route.path): route
        for route in _public_routes()
        for method in route.methods - {"HEAD", "OPTIONS"}
    }
    writes = [
        (method, path)
        for method, path, credential, _scope in EXPECTED_ROUTE_SCOPES
        if credential != "user"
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
    # The two read-only POSTs, and nothing else, are what the curation marks today.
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
    """A request as the enforcement sees it: routed, with its method."""
    return Request({"type": "http", "method": method, "route": route, "headers": []})


def _key_reachable_operations():
    """(route, method, table scope) for every key-reachable, non-admin operation."""
    by_key = {(row[0], row[1], row[2]): row[3] for row in EXPECTED_ROUTE_SCOPES}
    out = []
    for route in _public_routes():
        names = _dependency_names(route.dependant, set())
        credentials = [_CREDENTIALS[name] for name in names & _CREDENTIALS.keys()]
        if credentials == ["user"] or names & _ADMIN_SCOPE_DEPENDENCIES:
            continue
        for method in sorted(route.methods - {"HEAD", "OPTIONS"}):
            out.append((route, method, by_key[(method, route.path, credentials[0])]))
    return out


@pytest.mark.parametrize("scope", ["read", "ingest", "admin"])
def test_the_enforcement_agrees_with_the_table(scope):
    """The table is checked against the real central check, operation by operation.

    ``enforce_key_scope`` is what both stamp functions run. For every
    key-reachable operation below ``admin``, a key passes it exactly when the
    table says its scope is enough — so the table cannot say ``read`` for a
    route the enforcement would refuse to a read key, or the reverse.
    """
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
    """The administrative routes here refuse a key by credential, not by scope.

    This is why no route besides the key-management gateways requires ``admin``:
    the project and workspace writes are user-credential-only, so an ``admin``
    key is refused there exactly as an ``ingest`` one is. Scope is not what
    protects them, and a reader of the table above should not conclude that it
    is.
    """
    user_only = [row for row in _actual_route_scopes() if row[2] == "user"]
    assert user_only, "expected the account/project write surface to be user-only"
    assert all(row[3] == "n/a" for row in user_only)
