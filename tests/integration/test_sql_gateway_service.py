"""The SQL gateway's execution service and HTTP route, against a live ClickHouse.

The companion suite in ``test_sql_gateway_clickhouse.py`` proves what the database
enforces once the rewriter has rendered a query. This one proves the layer above it,
end to end: ``SqlQueryService`` executing as the read-only account, and
``POST /api/v1/public/sql`` driving that same service. Only authentication is stubbed,
to pick which project the credential resolves to; the service, the rewriter, the
views and the account are all real.

Every client the service uses is wrapped in a spy, so a test that expects a request to
be refused can also prove it never reached ClickHouse. The spy also records the query id
each statement was sent with, and every test here ends by checking that each one names
the project it ran for: the public views admit rows by that id, so a statement sent
without it would answer nothing rather than fail.

What this does not exercise: the execution-time and memory caps. They are CONST on the
read-only profile at 30 s and 4 GiB, which is checked here against the application's
settings, but tripping either for real costs more than a CI run should. The result-row
cap is exercised, through the service, and so is the way every cap error is reported.
"""

from __future__ import annotations

import re
from typing import Any

import pytest
from fastapi.testclient import TestClient

import rest.routers.public.sql as sql_router
from rest.main import app
from rest.routers.public.deps import AuthResult, authenticate_public_caller
from rest.services.sql.errors import SqlExecutionError
from rest.services.sql.schema import PUBLIC_TABLES
from rest.services.sql.service import SqlQueryService
from shared.config import settings

from .conftest import (
    DATABASE,
    PROFILE_MAX_RESULT_ROWS,
    PROJECT_A,
    PROJECT_B,
    PROJECT_CAP,
    PROJECT_ERR,
    Gateway,
    Seeded,
)

pytestmark = pytest.mark.integration

SQL_URL = "/api/v1/public/sql"
AUTH_HEADER = {"Authorization": "Bearer tr_integration"}
OPEN_BOUNDS = (
    "start_time = toDateTime64('1970-01-01 00:00:00.000', 3), "
    "end_time = toDateTime64('2149-06-06 23:59:59.999', 3), "
    "trace_ids = []"
)

#: Nothing a caller receives may contain these. The raw ClickHouse errors do, which is
#: the point of checking: see test_a_real_database_error_is_reported_without_its_text.
LEAK_MARKERS = (
    "spans_public_v1",
    "traces_public_v1",
    "scope_project_id",
    PROJECT_A,
    PROJECT_B,
    "DB::Exception",
    "Code:",
)


class SpyClient:
    """Delegates to the read-only client and records every statement sent.

    ``calls`` and ``query_ids`` line up one to one. ``tenants`` records, for each
    statement, the project the service was running for when it sent it, and
    ``authenticated`` the project the route's credential resolved to, if a route sent it.
    """

    def __init__(self, inner: Any) -> None:
        self.inner = inner
        self.calls: list[str] = []
        self.query_ids: list[str | None] = []
        self.tenants: list[str | None] = []
        self.running_for: str | None = None
        self.authenticated: str | None = None

    def query(
        self,
        sql: str,
        parameters: dict | None = None,
        settings: dict | None = None,
        *,
        query_id: str | None = None,
    ):
        self.calls.append(sql)
        self.query_ids.append(query_id)
        self.tenants.append(self.running_for)
        return self.inner.query(sql, parameters=parameters, settings=settings, query_id=query_id)


@pytest.fixture()
def spy(gateway: Gateway) -> SpyClient:
    return SpyClient(gateway.ro)


def _tenant_query_id(project: str) -> re.Pattern[str]:
    """The id ``tenant_query_id`` builds for *project*, and nothing looser."""
    return re.compile(rf"^{re.escape(project)}:[0-9a-f-]{{36}}$")


def _assert_every_statement_names_its_tenant(spy: SpyClient) -> None:
    for sql, query_id, tenant in zip(spy.calls, spy.query_ids, spy.tenants, strict=True):
        statement = sql.lstrip().split(None, 1)[0]
        assert tenant is not None, f"a {statement} was sent outside SqlQueryService.run"
        if spy.authenticated is not None:
            assert tenant == spy.authenticated, (
                f"a {statement} ran for {tenant!r}, not the credential's {spy.authenticated!r}"
            )
        assert query_id is not None and _tenant_query_id(tenant).fullmatch(query_id), (
            f"a {statement} for {tenant!r} was sent with query id {query_id!r}"
        )
    # ClickHouse refuses a second running query with an id already in use.
    assert len(set(spy.query_ids)) == len(spy.query_ids), "a query id was reused"


@pytest.fixture(autouse=True)
def every_statement_carries_the_tenant_query_id(spy: SpyClient, monkeypatch):
    """After every test, every statement the spy saw must carry its project's query id.

    Checked here rather than in chosen tests so that a statement path added later is
    covered without anyone remembering to cover it. The project each statement ran for
    is read off ``SqlQueryService.run`` itself, which covers services the tests build
    directly as well as the one the route builds.
    """
    run = SqlQueryService.run

    def tracked(self, query, project_id, **kwargs):
        spy.running_for = project_id
        try:
            return run(self, query, project_id, **kwargs)
        finally:
            spy.running_for = None

    monkeypatch.setattr(SqlQueryService, "run", tracked)
    yield
    _assert_every_statement_names_its_tenant(spy)


@pytest.fixture()
def service(spy: SpyClient) -> SqlQueryService:
    return SqlQueryService(client=spy)


@pytest.fixture()
def http(spy: SpyClient, monkeypatch):
    """A TestClient per project. The route builds its service with no arguments, so the
    class is swapped for one bound to the spied read-only client."""
    monkeypatch.setattr(sql_router, "SqlQueryService", lambda: SqlQueryService(client=spy))

    def as_project(project: str) -> TestClient:
        spy.authenticated = project
        app.dependency_overrides[authenticate_public_caller] = lambda: AuthResult(
            project_id=project,
            workspace_id="ws-integration",
            billing_plan="enterprise",
            ingestion_blocked=False,
        )
        return TestClient(app)

    yield as_project
    app.dependency_overrides.clear()


def _assert_no_leak(text: str) -> None:
    for marker in LEAK_MARKERS:
        assert marker not in text, f"{marker!r} reached the caller: {text}"


def _spans_in_trace(gateway: Gateway, project: str, trace_id: str) -> int:
    return gateway.admin.query(
        "SELECT count() FROM spans WHERE project_id = {p:String} AND trace_id = {t:String}",
        parameters={"p": project, "t": trace_id},
    ).result_rows[0][0]


# ---------------------------------------------------------------------------
# 1. The service and the route answer correctly
# ---------------------------------------------------------------------------


def test_the_service_reports_columns_as_the_view_defines_them(gateway, service):
    """Names in contract order, types exactly as ClickHouse describes the view. The type
    is the server's name for it, never the driver's object representation."""
    result = service.run("SELECT * FROM spans LIMIT 1", PROJECT_A)
    described = gateway.admin.query(
        f"DESCRIBE (SELECT * FROM {DATABASE}.spans_public_v1(project_id = '{PROJECT_A}', "
        f"{OPEN_BOUNDS}))"
    ).result_rows
    assert [(c.name, c.type) for c in result.columns] == [(n, t) for n, t, *_ in described]
    assert [c.name for c in result.columns] == [c.name for c in PUBLIC_TABLES["spans"].columns]


def test_error_type_groups_errors_and_reports_the_contract_type(service):
    """The breakdown the column was exposed for, run as the read-only account. The type
    is asserted as well as the rows: the contract declares what the view surfaces, and a
    CAST added to either side alone would leave the query working and the two disagreeing."""
    result = service.run(
        "SELECT error_type, count() FROM spans WHERE status = 'ERROR' "
        "GROUP BY error_type ORDER BY error_type",
        PROJECT_ERR,
    )
    assert result.rows == [["KeyError", 1], ["TimeoutError", 2]]
    declared = {c.name: c.type for c in PUBLIC_TABLES["spans"].columns}["error_type"]
    assert result.columns[0].name == "error_type"
    assert result.columns[0].type == declared == "LowCardinality(String)"


def test_select_star_returns_error_type_in_its_contract_position(service):
    """Last, after every column that existed before it. `SELECT *` expands in contract
    order, so a caller reading by position sees nothing it already read move."""
    result = service.run("SELECT * FROM spans ORDER BY span_start_time", PROJECT_ERR)
    names = [c.name for c in result.columns]
    position = [c.name for c in PUBLIC_TABLES["spans"].columns].index("error_type")
    assert position == len(names) - 1
    assert names[position] == "error_type"
    assert [row[position] for row in result.rows] == [
        "",
        "TimeoutError",
        "TimeoutError",
        "KeyError",
    ]


def test_the_route_answers_error_type_for_the_credential_s_project(http):
    resp = http(PROJECT_ERR).post(
        SQL_URL,
        json={
            "query": "SELECT error_type, count() FROM spans WHERE status = 'ERROR' "
            "GROUP BY error_type ORDER BY error_type"
        },
        headers=AUTH_HEADER,
    )
    assert resp.status_code == 200
    assert resp.json()["rows"] == [["KeyError", 1], ["TimeoutError", 2]]
    _assert_no_leak(resp.text)


@pytest.mark.parametrize("project", [PROJECT_A, PROJECT_B])
def test_the_route_answers_only_for_the_credential_s_project(http, gateway, project):
    seeded: Seeded = gateway.seeded
    client = http(project)
    traces = client.post(
        SQL_URL, json={"query": "SELECT DISTINCT trace_id FROM spans"}, headers=AUTH_HEADER
    )
    count = client.post(SQL_URL, json={"query": "SELECT count() FROM spans"}, headers=AUTH_HEADER)
    assert traces.status_code == 200 and count.status_code == 200
    assert {row[0] for row in traces.json()["rows"]} == seeded.traces[project]
    assert count.json()["rows"] == [[len(seeded.spans[project])]]


@pytest.mark.parametrize(
    "table,time_column", [("spans", "span_start_time"), ("traces", "trace_start_time")]
)
@pytest.mark.parametrize(
    "predicate",
    ["", " WHERE {time_column} >= now() - INTERVAL 1 DAY", " WHERE name = 'zzz-nonexistent-zzz'"],
)
def test_an_empty_project_cannot_read_shared_scan_statistics(
    http, gateway, table, time_column, predicate
):
    assert gateway.seeded.spans[PROJECT_B]
    query = f"SELECT count() FROM {table}" + predicate.format(time_column=time_column)
    response = http("proj_empty_sql").post(SQL_URL, json={"query": query}, headers=AUTH_HEADER)
    assert response.status_code == 200
    body = response.json()
    assert body["rows"] == [[0]]
    assert body["row_count"] == 1
    assert "statistics" not in body


def test_an_empty_result_is_described_under_the_credential_s_query_id(http, spy):
    """Both statements an empty answer costs carry the credential's project in their id.

    The query comes back with no rows, so the service asks the server to describe it: a
    second statement, which needs the same tenant id as the first. The autouse check
    asserts this for every test; this one makes sure the describe path is among them.
    """
    resp = http(PROJECT_B).post(
        SQL_URL,
        json={"query": "SELECT span_id, name FROM spans WHERE name = 'zzz-nonexistent-zzz'"},
        headers=AUTH_HEADER,
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["rows"] == []
    assert body["columns"] == [
        {"name": "span_id", "type": "String"},
        {"name": "name", "type": "String"},
    ], "the describe failed, so its answer was dropped"
    assert [sql.lstrip().split(None, 1)[0] for sql in spy.calls] == ["SELECT", "DESCRIBE"]
    for query_id in spy.query_ids:
        assert query_id is not None and _tenant_query_id(PROJECT_B).fullmatch(query_id), query_id
    assert len(set(spy.query_ids)) == 2


# ---------------------------------------------------------------------------
# 2. Caller parameters: bound as values, never allowed to name the scope
# ---------------------------------------------------------------------------

BOUND_QUERY = "SELECT count() FROM spans WHERE trace_id = {t:String}"


@pytest.mark.parametrize(
    "name", ["scope_project_id", "SCOPE_PROJECT_ID", "scope_start_time", "project_id", "Project_Id"]
)
def test_a_reserved_parameter_is_refused_before_execution(service, spy, name):
    with pytest.raises(SqlExecutionError) as exc:
        service.run(BOUND_QUERY, PROJECT_A, parameters={name: PROJECT_B, "t": "a-t0"})
    assert exc.value.is_client_error
    _assert_no_leak(str(exc.value))
    assert spy.calls == [], "a reserved parameter reached ClickHouse"


@pytest.mark.parametrize("name", ["scope_project_id", "project_id"])
def test_the_route_refuses_a_reserved_parameter(http, spy, name):
    resp = http(PROJECT_A).post(
        SQL_URL,
        json={"query": BOUND_QUERY, "parameters": {name: PROJECT_B, "t": "a-t0"}},
        headers=AUTH_HEADER,
    )
    assert resp.status_code == 400
    _assert_no_leak(resp.text)
    assert spy.calls == []


@pytest.mark.parametrize("key", ["project_id", "scope_project_id"])
def test_a_body_that_names_a_project_is_refused(http, spy, key):
    resp = http(PROJECT_A).post(
        SQL_URL, json={"query": "SELECT count() FROM spans", key: PROJECT_B}, headers=AUTH_HEADER
    )
    assert resp.status_code == 422
    # The caller's own key may be echoed back; what must not appear is anything internal.
    assert "spans_public_v1" not in resp.text and "traces_public_v1" not in resp.text
    assert spy.calls == []


def test_the_scope_bind_still_wins_if_the_name_check_were_bypassed(gateway, service, monkeypatch):
    """The reserved-name check is the first of two independent guards. The second is that
    the scope bind is merged last, so a caller value for `scope_project_id` that somehow got
    past the check is overwritten before the query is sent. Proved with the check removed:
    project A's credential still counts project A's spans, not project B's."""
    import rest.services.sql.service as service_module

    monkeypatch.setattr(service_module, "_scrubbed", lambda parameters: dict(parameters or {}))
    result = service.run(
        "SELECT count() FROM spans", PROJECT_A, parameters={"scope_project_id": PROJECT_B}
    )
    assert result.rows == [[len(gateway.seeded.spans[PROJECT_A])]]


def test_a_caller_parameter_binds_as_a_value_inside_the_caller_s_scope(gateway, service):
    """A foreign trace id is a value like any other: it matches nothing, because the
    scope bind still decides which project's rows exist to be matched."""
    own, foreign = (
        sorted(gateway.seeded.traces[PROJECT_A])[0],
        sorted(gateway.seeded.traces[PROJECT_B])[0],
    )
    expected = _spans_in_trace(gateway, PROJECT_A, own)
    assert expected > 0

    def count(trace_id: str) -> int:
        return service.run(BOUND_QUERY, PROJECT_A, parameters={"t": trace_id}).rows[0][0]

    assert count(own) == expected
    assert count(foreign) == 0
    assert count(f"{own}' OR 1 = 1 OR trace_id = '") == 0, "the value was interpolated"


def test_a_referenced_parameter_the_caller_did_not_send_is_a_client_error(http):
    resp = http(PROJECT_A).post(SQL_URL, json={"query": BOUND_QUERY}, headers=AUTH_HEADER)
    assert resp.status_code == 400
    assert resp.json()["detail"] == "Query uses a parameter that was not supplied."


#: A value the declared type cannot hold. ClickHouse raises a different code per
#: type family, and the wording is what the service reads, so these have to run
#: against a real server: a fake would only prove the code matches itself. The
#: trailing Z is the spelling every ISO-8601 formatter emits.
UNPARSEABLE = [
    (
        "an ISO timestamp with a zone",
        "SELECT count() FROM spans WHERE span_start_time > {p:DateTime64(3)}",
        "2026-01-01T00:00:00Z",
    ),
    (
        "a number that is not one",
        "SELECT count() FROM spans WHERE duration_ms > {p:Int64}",
        "not-a-number",
    ),
    (
        # Not a time column: a function around one of those is refused by the
        # rewriter before execution, so it could never reach the error table.
        "a date that is not one",
        "SELECT count() FROM spans WHERE toDate(name) > {p:Date}",
        "nope",
    ),
]


#: A literal the caller wrote, refused by the type it is converted to. Run live
#: because the codes differ per conversion (6, 38, 41 on 25.2) and a fake would
#: only prove the table matches itself.
# None of these wrap a *time* column. A function around one of those is refused by
# the rewriter before execution, so it never reaches the error table at all.
BAD_LITERALS = [
    # The shape that found this: toDateTime parses seconds, not fractions.
    (
        "a timestamp with fractional seconds",
        "SELECT toDateTime('2026-09-01 00:00:00.000') FROM spans LIMIT 1",
    ),
    # 26.5 and later read this as 9 October unless the gateway pins the older parsing.
    ("a month-first date", "SELECT toDateTime('09/10/2026') FROM spans LIMIT 1"),
    (
        "a month-first date as a time bound",
        "SELECT count() FROM spans WHERE span_start_time >= '09/10/2026'",
    ),
    ("a date that is not one", "SELECT toDate('nonsense') FROM spans LIMIT 1"),
    ("a number that is not one", "SELECT count() FROM spans WHERE duration_ms > toInt64('abc')"),
]


@pytest.mark.parametrize("label,sql", BAD_LITERALS, ids=[b[0] for b in BAD_LITERALS])
def test_a_literal_the_type_cannot_hold_is_a_client_error(http, label, sql):
    resp = http(PROJECT_A).post(SQL_URL, json={"query": sql}, headers=AUTH_HEADER)
    assert resp.status_code == 400, f"{label}: {resp.status_code} {resp.text}"
    assert resp.json()["detail"] == (
        "Query contains a value that cannot be parsed as the type it is used as."
    )
    _assert_no_leak(resp.text)


@pytest.mark.parametrize("label,sql,value", UNPARSEABLE, ids=[u[0] for u in UNPARSEABLE])
def test_a_value_the_declared_type_cannot_hold_is_a_client_error(http, label, sql, value):
    # A 500 would send the caller to read a status page about a value only they
    # can fix, and would page whoever owns the gateway for it.
    resp = http(PROJECT_A).post(
        SQL_URL, json={"query": sql, "parameters": {"p": value}}, headers=AUTH_HEADER
    )
    assert resp.status_code == 400, f"{label}: {resp.text}"
    assert resp.json()["detail"] == (
        "Query supplied a parameter value that its declared type cannot hold."
    )
    _assert_no_leak(resp.text)
    assert value not in resp.text, f"{label}: the refused value came back"


#: Mistakes in the caller's own aggregates, calls, scalar subqueries or arithmetic. None
#: depends on which rows the fixture inserted beyond there being several spans, none
#: named 'zzz'. Run live because the code is the contract.
MISPLACED_AGGREGATE = (
    "Query uses an aggregate function where one is not allowed, such as in WHERE "
    "or inside another aggregate. An alias with the same name as a column does this "
    "too, because later uses of that name refer to the aggregate."
)

CALLER_MISTAKES = [
    (
        "a column neither aggregated nor grouped",
        "SELECT name, count() FROM spans",
        "Query uses a column that is neither aggregated nor listed in GROUP BY.",
    ),
    (
        "an ungrouped column in ORDER BY",
        "SELECT count() FROM spans ORDER BY name",
        "Query uses a column that is neither aggregated nor listed in GROUP BY.",
    ),
    (
        "an aggregate inside an aggregate",
        "SELECT sum(count()) FROM spans",
        MISPLACED_AGGREGATE,
    ),
    (
        "an aggregate in WHERE",
        "SELECT count() FROM spans WHERE count() > 1",
        MISPLACED_AGGREGATE,
    ),
    (
        "an alias that shadows the column it aggregates",
        "SELECT sum(cost) AS cost, sum(cost) FROM spans",
        MISPLACED_AGGREGATE,
    ),
    (
        "a call with too many arguments",
        "SELECT round(duration_ms, 1, 2) FROM spans",
        "Query calls a function with the wrong number of arguments.",
    ),
    (
        "a scalar subquery with many rows",
        "SELECT (SELECT span_id FROM spans) FROM spans",
        "Query uses a subquery as a single value, but it does not return exactly one row.",
    ),
    (
        "a scalar subquery with no rows and a type that cannot be null",
        "SELECT (SELECT metadata FROM spans WHERE name = 'zzz') FROM spans",
        "Query uses a subquery as a single value, but it does not return exactly one row.",
    ),
    (
        "a modulo by zero",
        "SELECT count() % 0 FROM spans",
        "Query performs a division that is not allowed, such as by zero.",
    ),
]


@pytest.mark.parametrize("label,sql,detail", CALLER_MISTAKES, ids=[m[0] for m in CALLER_MISTAKES])
def test_a_mistake_in_the_caller_s_sql_is_a_client_error(http, label, sql, detail):
    # These used to answer 500 with a generic message, so the caller could not tell
    # a typo in their GROUP BY from an outage, and every one paged the gateway.
    resp = http(PROJECT_A).post(SQL_URL, json={"query": sql}, headers=AUTH_HEADER)
    assert resp.status_code == 400, f"{label}: {resp.status_code} {resp.text}"
    assert resp.json()["detail"] == detail
    _assert_no_leak(resp.text)


# ---------------------------------------------------------------------------
# 3. The row cap and its truncation sentinel
# ---------------------------------------------------------------------------

ORDERED = "SELECT span_id FROM spans ORDER BY span_id"


def test_exactly_max_rows_is_not_truncated(gateway, service):
    total = len(gateway.seeded.spans[PROJECT_A])
    result = service.run(ORDERED, PROJECT_A, max_rows=total)
    assert (result.row_count, result.truncated) == (total, False)


def test_one_more_row_than_max_rows_is_truncated_to_max_rows(gateway, service):
    ids = sorted(gateway.seeded.spans[PROJECT_A])
    result = service.run(ORDERED, PROJECT_A, max_rows=len(ids) - 1)
    assert (result.row_count, result.truncated) == (len(ids) - 1, True)
    assert [row[0] for row in result.rows] == ids[:-1], (
        "expected the first max_rows ids in order, with the sentinel row dropped"
    )


def test_a_larger_caller_limit_does_not_lift_the_cap(service):
    result = service.run(f"{ORDERED} LIMIT 1000", PROJECT_A, max_rows=10)
    assert (result.row_count, result.truncated) == (10, True)


def test_a_smaller_caller_limit_is_honoured(service):
    result = service.run(f"{ORDERED} LIMIT 5", PROJECT_A, max_rows=10)
    assert (result.row_count, result.truncated) == (5, False)


def test_the_route_reports_truncation(http, gateway):
    total = len(gateway.seeded.spans[PROJECT_A])
    resp = http(PROJECT_A).post(
        SQL_URL, json={"query": ORDERED, "max_rows": total - 1}, headers=AUTH_HEADER
    )
    body = resp.json()
    assert resp.status_code == 200
    assert (body["row_count"], body["truncated"], len(body["rows"])) == (total - 1, True, total - 1)


def test_the_default_ceiling_truncates_under_the_server_cap_instead_of_failing(service):
    """More rows exist than the profile allows in one result. The default ceiling sits one
    below that cap, so the sentinel row still fits and the query comes back truncated."""
    result = service.run("SELECT span_id FROM spans", PROJECT_CAP)
    assert result.truncated
    assert result.row_count == settings.clickhouse.sql_max_result_rows - 1


# ---------------------------------------------------------------------------
# 4. Resource caps
# ---------------------------------------------------------------------------


def test_the_profile_caps_are_the_ones_the_application_assumes(gateway):
    """The provisioning SQL and the application settings each carry the caps. The fallback
    client applies the settings' values, and the service's row ceiling is derived from
    them, so a drift between the two is a real defect on one path or the other."""
    elements = dict(
        (name, (value, writability))
        for name, value, writability in gateway.admin.query(
            "SELECT setting_name, value, writability FROM system.settings_profile_elements "
            "WHERE profile_name = 'sql_readonly_profile'"
        ).result_rows
    )
    ch = settings.clickhouse
    assert elements["readonly"][0] == "1"
    for name, expected in (
        ("max_execution_time", ch.sql_max_execution_time),
        ("max_result_rows", ch.sql_max_result_rows),
        ("max_result_bytes", ch.sql_max_result_bytes),
        ("max_memory_usage", ch.sql_max_memory_usage),
    ):
        assert elements[name] == (str(expected), "CONST"), name
    assert ch.sql_max_result_rows == PROFILE_MAX_RESULT_ROWS


def test_a_ceiling_at_the_cap_trips_the_server_limit_and_reports_it_safely(gateway, spy):
    """Why the default ceiling is one below the cap: at the cap, the sentinel row is the
    one that crosses it, and the whole query fails with Code 396."""
    at_cap = SqlQueryService(client=spy, max_rows_ceiling=PROFILE_MAX_RESULT_ROWS)
    with pytest.raises(SqlExecutionError) as exc:
        at_cap.run("SELECT span_id FROM spans", PROJECT_CAP)
    assert "396" in str(exc.value.__cause__), "the server cap did not fire"
    assert exc.value.is_client_error
    assert str(exc.value) == "Query result exceeded the maximum size allowed."
    _assert_no_leak(str(exc.value))


# ---------------------------------------------------------------------------
# 5. Real database errors never reach the caller as text
# ---------------------------------------------------------------------------

#: (label, query, whether ClickHouse's own message names the view or the bound project).
#: Most errors quote the rewritten scope, which is what makes them dangerous to return.
FAILING = [
    ("wrong argument type", "SELECT span_id + 1 FROM spans", True),
    ("unknown column", "SELECT no_such_column FROM spans", True),
    ("no common type", "SELECT if(1, span_id, 1) FROM spans", True),
    ("unparseable value", "SELECT toDate(span_id) FROM spans", False),
]


@pytest.mark.parametrize("label,sql,raw_is_internal", FAILING, ids=[f[0] for f in FAILING])
def test_a_real_database_error_is_reported_without_its_text(service, label, sql, raw_is_internal):
    with pytest.raises(SqlExecutionError) as exc:
        service.run(sql, PROJECT_A)
    raw = str(exc.value.__cause__)
    if raw_is_internal:
        # Prove the raw message really names the curated view or the bound project, so
        # the absence checked below is a scrub and not an error that had nothing in it.
        assert "spans_public_v1" in raw or PROJECT_A in raw, f"{label}: nothing to scrub in {raw}"
    _assert_no_leak(str(exc.value))
    assert sql not in str(exc.value)


@pytest.mark.parametrize("label,sql,raw_is_internal", FAILING, ids=[f[0] for f in FAILING])
def test_the_route_reports_a_real_database_error_without_its_text(
    http, label, sql, raw_is_internal
):
    resp = http(PROJECT_A).post(SQL_URL, json={"query": sql}, headers=AUTH_HEADER)
    assert resp.status_code in (400, 500), f"{label}: {resp.status_code}"
    _assert_no_leak(resp.text)
    assert sql not in resp.text
