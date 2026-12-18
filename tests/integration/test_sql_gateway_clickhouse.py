"""Live security and correctness tests for the SQL gateway, at the database.

Unit tests prove the validator and rewriter in isolation. These prove that what the
rewriter renders is accepted by a real ClickHouse, and that the guarantees hold where
they have to hold: every gateway query below runs as the read-only account, against
every migration applied as written and accounts provisioned from the repository's
own bootstrap SQL. See ``conftest.py`` for the environment the suite needs; without it
every test here skips.

Out of scope until the service and endpoint exist: reserved request parameters, the
``max_rows + 1`` truncation boundary, and error sanitisation at the service and HTTP
layers.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Callable

import pytest
from clickhouse_connect.driver.exceptions import DatabaseError

from db.clickhouse.client import ClickHouseClient
from rest.services.sql import rewriter
from rest.services.sql.errors import SqlValidationError
from rest.services.sql.schema import PUBLIC_TABLES, TABLE_VIEW_MAP
from rest.services.sql.service import (
    _DESCRIBE,
    SqlQueryService,
    _described_columns,
    tenant_query_id,
)
from shared.config import settings

from .conftest import (
    DATABASE,
    EVAL_PARTITION,
    PROFILE_MAX_RESULT_ROWS,
    PROJECT_A,
    PROJECT_B,
    PROJECT_CAP,
    PROJECT_SEM,
    PROJECT_SEP,
    PROJECT_SEP_PREFIX,
    PROJECTS_WIDE,
    WIDE_TRACES_PER_PROJECT,
    Gateway,
    Seeded,
)

pytestmark = pytest.mark.integration

# `trace_ids` is declared by the spans view only. The traces view ignores it, as
# ClickHouse does any argument a view does not declare, so one constant serves both.
OPEN_BOUNDS = (
    "start_time = toDateTime64('1900-01-01 00:00:00.000', 3), "
    "end_time = toDateTime64('2299-12-31 23:59:59.999', 3), "
    "trace_ids = []"
)


def _render(sql: str, project: str, *, open_bounds: bool = False) -> tuple[str, dict]:
    """Render as the gateway would. ``open_bounds`` renders the same query without the
    time window or the trace IDs, which is the reference a bounded query must agree with."""
    if not open_bounds:
        return rewriter.scope_and_render(sql, project)
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(rewriter, "_bounds_by_table", lambda tree: {})
        return rewriter.scope_and_render(sql, project)


def _rows(gw: Gateway, sql: str, project: str, *, open_bounds: bool = False) -> list[tuple]:
    rendered, binds = _render(sql, project, open_bounds=open_bounds)
    return gw.ro_query(project, rendered, parameters=binds or None).result_rows


def _values(rows: list[tuple]) -> set:
    return {row[0] for row in rows}


def _code(exc: BaseException) -> int | None:
    match = re.search(r"Code: (\d+)", str(exc))
    return int(match.group(1)) if match else None


@pytest.fixture(params=["bound", "literal"])
def scoping_mode(request, monkeypatch):
    """Both ways the rewriter can scope a query: a server-side bound parameter, or a
    validated literal. Which one ships is the question this suite answers."""
    monkeypatch.setattr(rewriter, "USE_BOUND_PARAM", request.param == "bound")
    return request.param


# ---------------------------------------------------------------------------
# 1. The rendered SQL is accepted by ClickHouse
# ---------------------------------------------------------------------------


def test_the_server_recorded_the_definer_the_migration_names(gateway):
    """What the migration declares and what the server stored are different facts.

    The isolation rests on the view body running under the writer's grants. A view
    created without the clause, or with another account, reads under the caller's
    own privileges instead, and every other check here still passes: the read-only
    user is still refused the physical tables, and the views still return rows.

    Asserted against the live server rather than the migration text, which a
    separate unit test already covers, and in CI rather than only in the chart's
    verification hook, which is off by default.
    """
    for view in ("spans_public_v1", "traces_public_v1"):
        ddl = gateway.admin.query(f"SHOW CREATE VIEW {view}").result_rows[0][0]
        # A real newline: clickhouse_connect returns the DDL unescaped, unlike the
        # clickhouse-client CLI, which prints it with literal \n sequences. Splitting
        # on the escaped form never matched, so this compared the whole definition and
        # a view whose body merely contained the phrase would have passed.
        header = ddl.split("\nAS ", 1)[0]
        assert "DEFINER = sql_gateway_writer SQL SECURITY DEFINER" in header, (
            f"{view} was created as {header!r}, which does not name the writer as its definer"
        )


def test_rendered_sql_executes_in_both_scoping_modes(gateway, scoping_mode):
    rendered, binds = rewriter.scope_and_render("SELECT count() FROM spans", PROJECT_A)
    if scoping_mode == "bound":
        assert binds == {"scope_project_id": PROJECT_A}
        assert PROJECT_A not in rendered, "bound mode must keep the project out of the SQL"
    else:
        assert binds == {}
        assert f"'{PROJECT_A}'" in rendered
    rows = gateway.ro_query(PROJECT_A, rendered, parameters=binds or None).result_rows
    assert rows == [(len(gateway.seeded.spans[PROJECT_A]),)]


# ---------------------------------------------------------------------------
# 2. Cross-project isolation, in every structural position
# ---------------------------------------------------------------------------


def _non_root(seeded: Seeded, project: str) -> set[str]:
    return {s for s in seeded.spans[project] if not s.endswith("-s0")}


ISOLATION: list[tuple[str, str, Callable[[Seeded, str], set]]] = [
    ("flat", "SELECT span_id FROM spans", lambda s, p: s.spans[p]),
    (
        "filtered",
        "SELECT span_id FROM spans WHERE span_kind = 'LLM'",
        lambda s, p: {x for x in s.spans[p] if x.endswith("-s1")},
    ),
    (
        "derived table",
        "SELECT span_id FROM (SELECT span_id FROM spans) AS d",
        lambda s, p: s.spans[p],
    ),
    (
        "IN subquery",
        "SELECT trace_id FROM traces WHERE trace_id IN (SELECT trace_id FROM spans)",
        lambda s, p: s.traces[p],
    ),
    (
        "EXISTS",
        "SELECT trace_id FROM traces WHERE EXISTS (SELECT 1 FROM spans WHERE span_kind = 'LLM')",
        lambda s, p: s.traces[p],
    ),
    ("CTE", "WITH x AS (SELECT span_id FROM spans) SELECT span_id FROM x", lambda s, p: s.spans[p]),
    (
        "UNION ALL",
        "SELECT trace_id AS id FROM traces UNION ALL SELECT span_id AS id FROM spans",
        lambda s, p: s.traces[p] | s.spans[p],
    ),
    (
        "UNION DISTINCT",
        "SELECT trace_id AS id FROM traces UNION DISTINCT SELECT trace_id AS id FROM spans",
        lambda s, p: s.traces[p],
    ),
    (
        "JOIN",
        "SELECT s.span_id FROM spans AS s INNER JOIN traces AS t ON s.trace_id = t.trace_id",
        lambda s, p: s.spans[p],
    ),
    (
        "LEFT JOIN",
        "SELECT t.trace_id FROM traces AS t LEFT JOIN spans AS s ON s.trace_id = t.trace_id",
        lambda s, p: s.traces[p],
    ),
    (
        "self join",
        "SELECT c.span_id FROM spans AS c INNER JOIN spans AS p ON c.parent_span_id = p.span_id",
        _non_root,
    ),
    (
        "nested window",
        "SELECT span_id FROM spans WHERE span_start_time >= '2026-09-01' "
        "AND trace_id IN (SELECT trace_id FROM traces WHERE trace_start_time >= '1999-01-01')",
        lambda s, p: s.spans[p],
    ),
    ("scalar subquery", "SELECT (SELECT count() FROM spans) AS n", lambda s, p: {len(s.spans[p])}),
    ("aggregate", "SELECT uniqExact(trace_id) FROM spans", lambda s, p: {len(s.traces[p])}),
    (
        "cross join",
        "SELECT count() FROM spans CROSS JOIN traces",
        lambda s, p: {len(s.spans[p]) * len(s.traces[p])},
    ),
]


@pytest.mark.parametrize("project", [PROJECT_A, PROJECT_B])
@pytest.mark.parametrize("label,sql,expected", ISOLATION, ids=[case[0] for case in ISOLATION])
def test_a_project_sees_exactly_its_own_rows(gateway, scoping_mode, project, label, sql, expected):
    """Exact set equality, not "no foreign id": the two tenants differ in size, so a query
    that leaked, or one that dropped rows, fails either way."""
    got = _values(_rows(gateway, sql, project))
    assert got == expected(gateway.seeded, project), f"{label} as {project} in {scoping_mode} mode"


# ---------------------------------------------------------------------------
# 3. What the read-only account can and cannot do, asked of the database directly
# ---------------------------------------------------------------------------


def _ro_error(gateway: Gateway, sql: str, project: str | None = None, **kw) -> int | None:
    with pytest.raises(DatabaseError) as exc:
        if project is None:
            gateway.ro.query(sql, **kw)
        else:
            gateway.ro_query(project, sql, **kw)
    return _code(exc.value)


@pytest.mark.parametrize("table", ["spans", "traces"])
def test_readonly_account_is_denied_the_physical_tables(gateway, table):
    assert _ro_error(gateway, f"SELECT count() FROM {table}") == 497


# Tables that always exist. `system.query_log` is created on the first log flush, so on a
# fresh server it answers "unknown table" rather than proving a denial.
@pytest.mark.parametrize(
    "table", ["system.users", "system.grants", "system.settings_profiles", "system.processes"]
)
def test_readonly_account_is_denied_sensitive_system_tables(gateway, table):
    assert _ro_error(gateway, f"SELECT count() FROM {table}") == 497


def test_readonly_account_can_see_only_the_views(gateway):
    rows = gateway.ro.query(
        f"SELECT name FROM system.tables WHERE database = '{DATABASE}' ORDER BY name"
    ).result_rows
    assert rows == [("spans_public_v1",), ("traces_public_v1",)]


@pytest.mark.parametrize(
    "statement",
    [
        "INSERT INTO spans (span_id, trace_id, project_id, span_start_time, name, span_kind) "
        "VALUES ('x', 'x', 'proj_a', now64(3), 'x', 'x')",
        "CREATE TABLE sneaky (a UInt8) ENGINE = Memory",
        "ALTER TABLE spans DELETE WHERE 1",
        "TRUNCATE TABLE traces",
        "DROP VIEW spans_public_v1",
    ],
)
def test_readonly_account_cannot_write_or_change_schema(gateway, statement):
    assert _ro_error(gateway, statement) in {164, 497}


def test_readonly_account_cannot_override_its_caps(gateway):
    """`readonly = 1` refuses any per-query setting, a looser cap included."""
    sql = f"SELECT 1 SETTINGS max_result_rows = {PROFILE_MAX_RESULT_ROWS * 100}"
    assert _ro_error(gateway, sql) == 164


def test_readonly_account_cannot_turn_the_query_cache_on(gateway):
    """The cache keys on SQL text and settings, not on the query id, so one tenant's
    cached answer could be served to another. `readonly = 1` already refuses this, which
    is why the CONST below is asserted separately rather than inferred from it."""
    sql = f"SELECT count() FROM spans_public_v1(project_id = '{PROJECT_A}', {OPEN_BOUNDS})"
    assert _ro_error(gateway, f"{sql} SETTINGS use_query_cache = 1", PROJECT_A) == 164


#: Everything the bootstrap profile holds, as system.settings_profile_elements reports it.
PROFILE = {
    "readonly": ("1", None),
    "max_execution_time": ("30", "CONST"),
    "max_result_rows": (str(PROFILE_MAX_RESULT_ROWS), "CONST"),
    "max_result_bytes": ("536870912", "CONST"),
    "max_memory_usage": ("4294967296", "CONST"),
    "use_query_cache": ("0", "CONST"),
}


def _profile(gateway: Gateway) -> dict[str, tuple[str, str | None]]:
    return {
        name: (value, writability)
        for name, value, writability in gateway.admin.query(
            "SELECT setting_name, value, writability FROM system.settings_profile_elements "
            "WHERE profile_name = 'sql_readonly_profile'"
        ).result_rows
    }


def test_the_profile_pins_the_query_cache_off(gateway):
    assert _profile(gateway)["use_query_cache"] == ("0", "CONST")


def test_bootstrap_over_an_old_profile_brings_it_up_to_date(gateway):
    """`CREATE ... IF NOT EXISTS` leaves an existing profile as it was, so a server
    provisioned before the query cache setting only gets it from the ALTER. Run twice to
    show the whole bootstrap is idempotent."""
    gateway.admin.command(
        "ALTER SETTINGS PROFILE sql_readonly_profile SETTINGS readonly = 1, "
        "max_execution_time = 30 CONST, max_result_rows = 100000 CONST, "
        "max_result_bytes = 536870912 CONST, max_memory_usage = 4294967296 CONST"
    )
    assert "use_query_cache" not in _profile(gateway), "the old shape was not restored"
    gateway.rerun_bootstrap()
    gateway.rerun_bootstrap()
    assert _profile(gateway) == PROFILE
    # The accounts kept their passwords and the views' tenant check still holds.
    assert _direct_count(gateway, "spans", PROJECT_B, tenant_query_id(PROJECT_A)) == 0
    assert _direct_count(gateway, "spans", PROJECT_A, tenant_query_id(PROJECT_A)) == len(
        gateway.seeded.spans[PROJECT_A]
    )


# ---------------------------------------------------------------------------
# 3b. The views check the tenant in the query id (migration 020)
# ---------------------------------------------------------------------------

#: A direct view call naming PROJECT_B, which user SQL can never write (the rewriter
#: refuses a view name). These go to the database with no rewriter involved, standing in
#: for a validator or rewriter defect that lets SQL through naming another project: the
#: service's query id still names the authenticated project, so the views answer with
#: nothing. That is no defence against a leaked read-only password, since whoever holds
#: it also chooses the query id.
DIRECT_CALLS = {
    "spans": "SELECT count() FROM spans_public_v1(project_id = {p:String}, " + OPEN_BOUNDS + ")",
    "traces": "SELECT count() FROM traces_public_v1(project_id = {p:String}, " + OPEN_BOUNDS + ")",
}


def _seeded_count(seeded: Seeded, table: str, project: str) -> int:
    return len((seeded.spans if table == "spans" else seeded.traces)[project])


def _direct_count(gateway: Gateway, table: str, project: str, query_id: str | None) -> int:
    # The id exactly as given, or none at all, rather than one the helper builds.
    return gateway.ro.query(
        DIRECT_CALLS[table], parameters={"p": project}, query_id=query_id
    ).result_rows[0][0]


@pytest.mark.parametrize("table", sorted(DIRECT_CALLS))
def test_another_tenant_s_query_id_reads_nothing_through_a_direct_view_call(gateway, table):
    """The backstop under the rewriter: naming project B in the view call is not enough
    when the query id says project A. Before the views' tenant check, this returned B's
    rows."""
    assert _seeded_count(gateway.seeded, table, PROJECT_B) > 0
    as_a = gateway.ro_query(PROJECT_A, DIRECT_CALLS[table], parameters={"p": PROJECT_B})
    assert as_a.result_rows == [(0,)]
    as_b = gateway.ro_query(PROJECT_B, DIRECT_CALLS[table], parameters={"p": PROJECT_B})
    assert as_b.result_rows == [(_seeded_count(gateway.seeded, table, PROJECT_B),)]
    own = gateway.ro_query(PROJECT_A, DIRECT_CALLS[table], parameters={"p": PROJECT_A})
    assert own.result_rows == [(_seeded_count(gateway.seeded, table, PROJECT_A),)]


#: Query ids that name no tenant. The server generates a bare uuid when none is sent, or
#: when the id sent is empty; the others are the near misses of the shape the check accepts.
NO_TENANT_IDS = {
    "missing": None,
    "empty, so server-generated": "",
    "garbage": "not-a-tenant-query-id",
    "empty project": f":{uuid.uuid4()}",
    "project plus 37 junk": PROJECT_B + "!" * 37,
    "upper-case uuid": f"{PROJECT_B}:{str(uuid.uuid4()).upper()}",
    "no separator": f"{PROJECT_B}-{uuid.uuid4()}",
    "bare uuid": str(uuid.uuid4()),
}


@pytest.mark.parametrize("table", sorted(DIRECT_CALLS))
@pytest.mark.parametrize("label", sorted(NO_TENANT_IDS))
def test_a_query_id_naming_no_tenant_reads_nothing(gateway, table, label):
    query_id = NO_TENANT_IDS[label]
    assert _direct_count(gateway, table, PROJECT_B, query_id) == 0, label
    # An empty tenant must not match an empty project id either.
    assert _direct_count(gateway, table, "", query_id) == 0, label


@pytest.mark.parametrize("table", sorted(DIRECT_CALLS))
def test_a_project_id_containing_the_separator_reads_its_own_rows_only(gateway, table):
    """The tenant is cut off the query id by length, not split on ':'."""
    sep, prefix = PROJECT_SEP, PROJECT_SEP_PREFIX
    for project in (sep, prefix):
        assert _direct_count(gateway, table, project, tenant_query_id(project)) == (
            _seeded_count(gateway.seeded, table, project)
        ), project
    assert _direct_count(gateway, table, sep, tenant_query_id(prefix)) == 0
    assert _direct_count(gateway, table, prefix, tenant_query_id(sep)) == 0


def test_the_service_reads_a_project_whose_id_contains_the_separator(gateway):
    result = SqlQueryService(gateway.ro).run("SELECT span_id FROM spans", PROJECT_SEP)
    assert {row[0] for row in result.rows} == gateway.seeded.spans[PROJECT_SEP]


def test_the_application_account_still_reads_every_project(gateway):
    """The tenant check is in the views, not on the tables, so the application account
    reads the physical tables exactly as before."""
    for table in ("spans", "traces"):
        for project in (PROJECT_A, PROJECT_B):
            got = gateway.admin.query(
                f"SELECT count() FROM {table} WHERE project_id = {{p:String}}",
                parameters={"p": project},
            ).result_rows
            assert got == [(_seeded_count(gateway.seeded, table, project),)], (table, project)
    # Another table of the database, filled by the usage view on every span insert.
    assert gateway.admin.query("SELECT count() > 0 FROM usage_log").result_rows == [(1,)]


def test_the_database_holds_no_row_policy(gateway):
    """The views carry the tenant check; a row policy beside it would add a per-row
    cost and a second answer to which rows a project reads."""
    policies = gateway.admin.query(
        "SELECT count() FROM system.row_policies WHERE database = {db:String}",
        parameters={"db": DATABASE},
    ).result_rows
    assert policies == [(0,)]


def test_the_self_host_fallback_is_scoped_by_the_views(gateway):
    """With no read-only account the service runs on the privileged client. The tenant
    check is in the view body, so it applies to that caller too: the service's query id
    is what lets it read, and a direct call without one, or naming another project,
    reads nothing.

    Only through the views. The privileged account itself is unrestricted, so SQL that
    reached a physical table on this path would read every tenant; the last assertion
    pins that limit so nobody reads more into the backstop than it gives."""
    ch = settings.clickhouse
    fallback = ClickHouseClient(gateway.admin).with_default_settings(
        {
            "max_execution_time": ch.sql_max_execution_time,
            "max_result_rows": ch.sql_max_result_rows,
            "max_result_bytes": ch.sql_max_result_bytes,
            "max_memory_usage": ch.sql_max_memory_usage,
            "use_query_cache": 0,
        }
    )
    result = SqlQueryService(fallback).run("SELECT count() FROM spans", PROJECT_A)
    assert result.rows == [[len(gateway.seeded.spans[PROJECT_A])]]
    traces = SqlQueryService(fallback).run("SELECT count() FROM traces", PROJECT_A)
    assert traces.rows == [[len(gateway.seeded.traces[PROJECT_A])]]
    direct = fallback.query(DIRECT_CALLS["spans"], parameters={"p": PROJECT_B}).result_rows
    assert direct == [(0,)]
    as_a = fallback.query(
        DIRECT_CALLS["spans"], parameters={"p": PROJECT_B}, query_id=tenant_query_id(PROJECT_A)
    ).result_rows
    assert as_a == [(0,)]
    physical = fallback.query(
        "SELECT uniqExact(project_id) >= 2 FROM spans", query_id=tenant_query_id(PROJECT_A)
    ).result_rows
    assert physical == [(1,)], "the privileged account is not scoped outside the views"


#: The tenant check as the server renders it in ``system.tables.create_table_query``.
TENANT_CHECK = (
    "({project_id:String} = if(match(initialQueryID(), "
    "'^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'), "
    "substring(initialQueryID(), 1, length(initialQueryID()) - 37), NULL))"
)
#: A project scope as the server renders it (in parentheses only beside other conjuncts).
PROJECT_SCOPE = "project_id = {project_id:String}"


def _gateway_views(gateway: Gateway) -> dict[str, str]:
    """Every view the gateway could read through, as the migrated server holds it: one
    granted to the read-only account, one the writer defines (and so reads the physical
    tables as), or one named like a public view. A new public view is found by any of
    the three, whether or not the contract maps it yet."""
    return dict(
        gateway.admin.query(
            "SELECT name, create_table_query FROM system.tables "
            "WHERE database = {db:String} AND engine = 'View' AND ("
            "  name IN (SELECT table FROM system.grants "
            "           WHERE user_name = 'sql_gateway_ro' AND database = {db:String})"
            "  OR create_table_query LIKE '%DEFINER = sql\\_gateway\\_writer %'"
            "  OR name LIKE '%\\_public\\_%')",
            parameters={"db": DATABASE},
        ).result_rows
    )


def test_the_public_views_are_found(gateway):
    assert set(TABLE_VIEW_MAP.values()) <= set(_gateway_views(gateway))


def test_every_gateway_view_checks_the_tenant_on_every_project_scope(gateway):
    """The backstop lives in the views, so it covers only the scans that carry it. A view
    added later without the check, or a scope inside one without it, fails here rather
    than answering for whichever project the SQL names."""
    for view, ddl in _gateway_views(gateway).items():
        scopes = ddl.count(PROJECT_SCOPE)
        checks = ddl.count(TENANT_CHECK)
        assert scopes >= 1, f"{view} binds no project scope"
        assert checks == scopes, f"{view}: {scopes} project scopes but {checks} tenant checks"
        # The argument appears nowhere else: once in each scope and once in each check.
        assert ddl.count("{project_id:String}") == scopes + checks, view


@pytest.mark.parametrize("table", sorted(DIRECT_CALLS))
def test_the_matching_query_id_reads_the_project_s_rows(gateway, table):
    for project in (PROJECT_A, PROJECT_B):
        assert _direct_count(gateway, table, project, tenant_query_id(project)) == (
            _seeded_count(gateway.seeded, table, project)
        ), project


def test_the_rewriter_still_refuses_a_direct_view_call(gateway):
    with pytest.raises(SqlValidationError):
        rewriter.scope_and_render(
            f"SELECT span_id FROM spans_public_v1(project_id = '{PROJECT_B}', {OPEN_BOUNDS})",
            PROJECT_A,
        )


# ---------------------------------------------------------------------------
# 4. Dangerous query classes never reach the database
# ---------------------------------------------------------------------------

REJECTED = [
    ("DDL", "CREATE TABLE t (a UInt8) ENGINE = Memory"),
    ("DROP", "DROP TABLE spans"),
    ("mutation", "ALTER TABLE spans DELETE WHERE 1"),
    ("TRUNCATE", "TRUNCATE TABLE spans"),
    ("INSERT", "INSERT INTO spans (span_id) VALUES ('x')"),
    ("SYSTEM", "SYSTEM FLUSH LOGS"),
    ("SET", "SET max_result_rows = 1"),
    ("GRANT", "GRANT SELECT ON spans TO someone"),
    ("multi-statement", "SELECT span_id FROM spans; DROP TABLE spans"),
    ("system table", "SELECT name FROM system.tables"),
    (
        "system table in a subquery",
        "SELECT span_id FROM spans WHERE trace_id IN (SELECT name FROM system.tables)",
    ),
    (
        "system table in a union arm",
        "SELECT span_id FROM spans UNION ALL SELECT name FROM system.databases",
    ),
    ("qualified table", f"SELECT span_id FROM {DATABASE}.spans"),
    ("table function url", "SELECT * FROM url('http://example.com/x', CSV, 'a String')"),
    ("table function remote", "SELECT * FROM remote('localhost', default.spans)"),
    ("table function file", "SELECT * FROM file('/etc/passwd', 'LineAsString')"),
    ("table function numbers", "SELECT * FROM numbers(10)"),
    ("blocked function", "SELECT dictGet('d', 'x', toUInt64(1))"),
    ("blocked function sleep", "SELECT sleep(3)"),
    ("non-allowlisted function", "SELECT currentUser()"),
    ("project_id column", "SELECT project_id FROM spans"),
    ("project_id predicate", f"SELECT span_id FROM spans WHERE project_id = '{PROJECT_B}'"),
    ("project_id alias", "SELECT span_id AS project_id FROM spans"),
    ("FINAL", "SELECT span_id FROM spans FINAL"),
    ("SETTINGS", "SELECT span_id FROM spans SETTINGS max_result_rows = 1000000"),
    ("FORMAT", "SELECT span_id FROM spans FORMAT JSON"),
    # Caller placeholders such as {t:String} are deliberately not listed: whether one is
    # refused depends on whether the query service binds caller parameters, so this list
    # keeps only the placeholders that stay refused either way.
    (
        "reserved placeholder",
        "SELECT span_id FROM spans WHERE trace_id = {scope_project_id:String}",
    ),
    ("identifier placeholder column", "SELECT {c:Identifier} FROM spans"),
    ("identifier placeholder table", "SELECT * FROM {t:Identifier}"),
    ("internal view name", "SELECT span_id FROM spans_public_v1"),
    (
        "internal view call",
        f"SELECT span_id FROM spans_public_v1(project_id = '{PROJECT_B}', {OPEN_BOUNDS})",
    ),
    ("CTE shadowing a public table", "WITH spans AS (SELECT * FROM traces) SELECT * FROM spans"),
]


@pytest.mark.parametrize("label,sql", REJECTED, ids=[case[0] for case in REJECTED])
def test_dangerous_queries_are_rejected_before_execution(gateway, label, sql, monkeypatch):
    """Rejected while rendering, so no statement is ever sent. The spy makes that explicit
    rather than inferred from the exception."""
    sent = []
    monkeypatch.setattr(gateway.ro, "query", lambda *a, **kw: sent.append(a))
    with pytest.raises(SqlValidationError):
        rendered, binds = rewriter.scope_and_render(sql, PROJECT_A)
        gateway.ro.query(rendered, parameters=binds or None)
    assert sent == [], f"{label} reached the database"


# ---------------------------------------------------------------------------
# 5. The profile's caps fire
# ---------------------------------------------------------------------------


def test_result_row_cap_fires_for_the_readonly_account(gateway):
    rendered, binds = rewriter.scope_and_render("SELECT span_id FROM spans", PROJECT_CAP)
    assert _ro_error(gateway, rendered, PROJECT_CAP, parameters=binds or None) == 396


def test_aggregates_over_capped_data_still_answer(gateway):
    """The cap is on result rows, not rows read, so the same data summarised is fine."""
    assert _rows(gateway, "SELECT count() FROM spans", PROJECT_CAP) == [
        (PROFILE_MAX_RESULT_ROWS + 50,)
    ]


# ---------------------------------------------------------------------------
# 6. View semantics the security story relies on
# ---------------------------------------------------------------------------

IN_WINDOW = {"sem-b0901", "sem-b0901h", "sem-b0904", "sem-dedup"}


def test_internal_traffic_is_not_visible(gateway):
    spans = _values(_rows(gateway, "SELECT span_id FROM spans", PROJECT_SEM))
    traces = _values(_rows(gateway, "SELECT trace_id FROM traces", PROJECT_SEM))
    assert "sem-internal-s0" not in spans and "sem-internal" not in traces
    # A span whose newest version was retracted to internal traffic: the filter applies to
    # the deduplicated row, so the older customer version cannot answer for it.
    assert "sem-retract" not in spans


def test_dedup_returns_the_newest_version_of_a_corrected_span(gateway):
    physical = gateway.admin.query(
        "SELECT count() FROM spans WHERE span_id = 'sem-dedup'"
    ).result_rows
    assert physical == [(2,)], "the fixture needs two physical versions to mean anything"
    rows = _rows(
        gateway, "SELECT span_id, name FROM spans WHERE span_id = 'sem-dedup'", PROJECT_SEM
    )
    assert rows == [("sem-dedup", "v2")]


def test_evaluation_trace_stays_hidden_after_a_merge(gateway):
    def visible():
        traces = _values(_rows(gateway, "SELECT trace_id FROM traces", PROJECT_SEM))
        spans = _values(_rows(gateway, "SELECT span_id FROM spans", PROJECT_SEM))
        return "sem-eval" in traces, {"sem-eval-scorer", "sem-eval-child"} & spans

    assert visible() == (False, set())
    versions = gateway.admin.query(
        "SELECT count() FROM traces WHERE trace_id = 'sem-eval'"
    ).result_rows
    assert versions == [(2,)], "both trace versions must exist before this test merges them"

    # Only this case's partition, so no other test's seeded versions are merged away.
    gateway.admin.command(f"OPTIMIZE TABLE traces PARTITION {EVAL_PARTITION} FINAL")
    gateway.admin.command(f"OPTIMIZE TABLE spans PARTITION {EVAL_PARTITION} FINAL")
    flags = gateway.admin.query(
        "SELECT groupArray(is_evaluation) FROM traces WHERE trace_id = 'sem-eval'"
    ).result_rows
    assert flags == [([0],)], "the merge should have deleted the flagged trace version"

    assert visible() == (False, set()), "the flagged span must keep the trace excluded"


def test_unbounded_traces_query_reads_every_row_of_a_wide_project(gateway):
    """A query with no time filter gets the open bounds, and on `traces` those used to be
    outside the range a Date can hold. The sort key is `toDate(trace_start_time)`, so the
    primary-key analysis wrapped the lower bound to 2079 and pruned every granule it could
    date: this project returned about a third of its rows. Seeded wide on purpose, since a
    single small granule cannot be pruned and hides the defect."""
    project = PROJECTS_WIDE[1]
    physical = gateway.admin.query(
        f"SELECT count() FROM traces WHERE project_id = '{project}'"
    ).result_rows
    assert physical == [(WIDE_TRACES_PER_PROJECT,)]
    for sql in (
        "SELECT count() FROM traces",
        "SELECT count() FROM traces WHERE trace_start_time >= '1960-01-01'",
    ):
        assert _rows(gateway, sql, project) == [(WIDE_TRACES_PER_PROJECT,)], sql


def test_half_open_window_includes_its_start_and_excludes_its_end(gateway):
    sql = (
        "SELECT span_id FROM spans "
        "WHERE span_start_time >= '2026-09-01 00:00:00' AND span_start_time < '2026-09-05 00:00:00'"
    )
    assert _values(_rows(gateway, sql, PROJECT_SEM)) == IN_WINDOW
    assert _values(_rows(gateway, sql, PROJECT_SEM, open_bounds=True)) == IN_WINDOW


#: A window that splits ``sem-dedup``'s two versions: v1 at 10:00:00 is inside it,
#: v2 at 10:05:00 is not. Written twice, once with the comparisons that match the
#: view's own bounds and once with the two that have to be shifted a millisecond to.
SPLIT_WINDOW = [
    (
        "inclusive start, exclusive end",
        "span_start_time >= '2026-09-02 10:00:00.000' AND span_start_time < '2026-09-02 10:02:30.000'",
    ),
    (
        "exclusive start, inclusive end",
        "span_start_time > '2026-09-02 09:59:59.999' AND span_start_time <= '2026-09-02 10:02:29.999'",
    ),
]


def test_a_window_the_rewriter_cannot_mirror_is_refused_not_answered_wrongly(gateway):
    """The live version of why the refusal exists.

    ``sem-dedup`` has two versions five minutes apart. Bounded exactly, the window
    resolves it among the versions inside itself and returns v1. Wrapped in a
    function the bound never reaches the view, so the dedup picks v2 and the
    caller's own predicate drops it: the row is gone with no error. Refusing is
    what makes that outcome unreachable, so this asserts the refusal rather than
    the wrong answer it replaces.
    """
    direct = "span_start_time >= '2026-09-02 10:00:00' AND span_start_time < '2026-09-02 10:02:30'"
    assert _values(_rows(gateway, f"SELECT span_id FROM spans WHERE {direct}", PROJECT_SEM)) == {
        "sem-dedup"
    }

    wrapped = (
        "toDateTime(span_start_time) >= toDateTime('2026-09-02 10:00:00') "
        "AND toDateTime(span_start_time) < toDateTime('2026-09-02 10:02:30')"
    )
    with pytest.raises(SqlValidationError, match="cannot be scoped"):
        _rows(gateway, f"SELECT span_id FROM spans WHERE {wrapped}", PROJECT_SEM)


@pytest.mark.parametrize("label,predicate", SPLIT_WINDOW, ids=[c[0] for c in SPLIT_WINDOW])
def test_a_window_spelled_either_way_resolves_the_same_row(gateway, label, predicate):
    """The reason ``>`` and ``<=`` are mapped rather than read as no bound.

    Both predicates describe the identical set of instants. An unmapped side reaches
    the view open, so the dedup runs over every version rather than the ones in the
    window: v2 at 10:05 wins, the caller's own filter then drops it, and the v1 that
    was genuinely in the window disappears. Measured on 25.2 before the fix: the
    first spelling returned ``v1`` and the second returned nothing.
    """
    rows = _rows(gateway, f"SELECT span_id, name FROM spans WHERE {predicate}", PROJECT_SEM)
    assert rows == [("sem-dedup", "v1")], label


#: One window each, spelled as sugar and as the pair of comparisons it expands to.
#: BETWEEN closes both ends, so the pair it is measured against ends on the same
#: instant rather than on the exclusive end the half-open cases above use.
SUGARED_WINDOW = [
    (
        "BETWEEN",
        "span_start_time BETWEEN '2026-09-01 00:00:00' AND '2026-09-04 23:59:59.999'",
        "span_start_time >= '2026-09-01 00:00:00' AND span_start_time <= '2026-09-04 23:59:59.999'",
    ),
    (
        "equality",
        "span_start_time = '2026-09-01 00:00:00'",
        "span_start_time >= '2026-09-01 00:00:00' AND span_start_time <= '2026-09-01 00:00:00'",
    ),
]


@pytest.mark.parametrize(
    "label,sugared,expanded", SUGARED_WINDOW, ids=[s[0] for s in SUGARED_WINDOW]
)
def test_sugar_reads_the_rows_its_expansion_reads(gateway, label, sugared, expanded):
    """Two spellings of one window, so the gateway has to answer them alike.

    Measured against production on 2026-09-19, the sugared spelling was refused
    outright while the pair ran. The expected rows are read live from the pair
    rather than written down here, so the two spellings cannot agree by being
    wrong together.
    """
    rows = _values(_rows(gateway, f"SELECT span_id FROM spans WHERE {sugared}", PROJECT_SEM))
    assert rows, label
    assert rows == _values(
        _rows(gateway, f"SELECT span_id FROM spans WHERE {expanded}", PROJECT_SEM)
    )
    # And through a view told nothing about the window: the bounds prune the scan,
    # they never change the answer.
    assert (
        _values(
            _rows(
                gateway,
                f"SELECT span_id FROM spans WHERE {sugared}",
                PROJECT_SEM,
                open_bounds=True,
            )
        )
        == rows
    ), label


@pytest.mark.parametrize(
    "label,sql",
    [
        (
            "timezone-carrying bounds",
            "SELECT span_id FROM spans WHERE span_start_time >= toDateTime('2026-09-01 09:00:00', 'Asia/Tokyo') "
            "AND span_start_time < toDateTime('2026-09-04 20:00:00', 'America/New_York')",
        ),
        (
            "bounds of mixed types",
            "SELECT span_id FROM spans WHERE span_start_time >= toDateTime('2026-08-01 00:00:00') "
            "AND span_start_time >= '2026-09-01' AND span_start_time < 1788566400",
        ),
    ],
)
def test_bounded_query_matches_its_unbounded_form(gateway, label, sql):
    """Both windows are 2026-09-01 00:00 to 2026-09-05 00:00 UTC, written differently."""
    assert _values(_rows(gateway, sql, PROJECT_SEM)) == IN_WINDOW, label
    assert _values(_rows(gateway, sql, PROJECT_SEM, open_bounds=True)) == IN_WINDOW, label


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT s.span_id FROM spans AS s INNER JOIN traces AS t ON s.trace_id = t.trace_id "
        "WHERE s.span_start_time >= t.trace_start_time",
        "SELECT span_id FROM spans WHERE span_start_time >= (SELECT min(span_start_time) FROM spans)",
        # Scopeable on its lower side and not on its upper: the expansion has to
        # account for each half on its own, or the good half answers for the one
        # left open and the view resolves rows over a window nobody asked for.
        "SELECT span_id FROM spans WHERE span_start_time BETWEEN '2026-09-01' AND span_end_time",
    ],
    ids=["column reference bound", "scalar subquery bound", "half-scopeable BETWEEN"],
)
def test_a_non_constant_bound_is_refused(gateway, sql):
    # These used to run with that side left open, which agreed with the open-bounds
    # form and so looked correct. It is only wrong where a row has versions that
    # straddle the window, and then it is wrong silently.
    with pytest.raises(SqlValidationError, match="cannot be scoped"):
        _rows(gateway, sql, PROJECT_A)


@pytest.mark.parametrize(
    "project,sql",
    [
        (PROJECT_SEM, "SELECT span_id, name FROM spans WHERE trace_id = 'sem-user'"),
        (PROJECT_A, "SELECT span_id, name FROM spans WHERE trace_id IN ('a-t1', 'a-t2', 'b-t1')"),
    ],
    ids=["equality", "IN list"],
)
def test_a_trace_filter_reads_the_rows_it_reads_unhoisted(gateway, project, sql):
    """The trace IDs prune the scan; they never change the answer.

    The reference is the same query through a view handed no trace IDs and no window,
    so the caller's own filter alone decides which rows come back.
    """
    rendered, _ = _render(sql, project)
    assert "trace_ids = []" not in rendered, "the filter was not hoisted, so this proves nothing"
    rows = sorted(_rows(gateway, sql, project))
    assert rows, sql
    assert rows == sorted(_rows(gateway, sql, project, open_bounds=True)), sql


def test_a_self_join_reads_every_trace_on_the_side_its_filter_does_not_name(gateway):
    """``spans.`` names the unaliased side only. Narrowing ``other`` to the same trace
    would leave the join only the matches inside it."""
    sql = (
        "SELECT other.trace_id FROM spans JOIN spans AS other"
        " ON other.span_kind = spans.span_kind WHERE spans.trace_id = 'a-t1'"
    )
    rows = sorted(_rows(gateway, sql, PROJECT_A))
    assert len(_values(rows)) > 1, "every match came from the filtered trace"
    assert rows == sorted(_rows(gateway, sql, PROJECT_A, open_bounds=True))


def test_a_retracted_span_stays_hidden_when_filtered_by_its_trace(gateway):
    """``sem-retract``'s newest version is internal traffic. Narrowing the dedup to its
    trace must still resolve it to that version, so its older ``source = 'user'`` version
    cannot answer for it; the corrected ``sem-dedup`` in the same trace still reads as v2."""
    rows = dict(
        _rows(gateway, "SELECT span_id, name FROM spans WHERE trace_id = 'sem-user'", PROJECT_SEM)
    )
    assert "sem-retract" not in rows
    assert rows["sem-dedup"] == "v2"


def _index_columns(gw: Gateway, sql: str, project: str) -> list[tuple[str, set[str]]]:
    """Each table read in the query's plan, with the primary-key columns its index
    lookup uses. ``EXPLAIN indexes = 1`` lists only the key columns a condition
    actually constrains."""
    rendered, binds = _render(sql, project)
    plan = gw.ro_query(
        project, f"EXPLAIN indexes = 1 {rendered}", parameters=binds or None
    ).result_rows
    reads: list[tuple[str, set[str]]] = []
    index = keys_depth = None
    for (line,) in plan:
        text, depth = line.strip(), len(line) - len(line.lstrip())
        if text.startswith("ReadFromMergeTree"):
            reads.append((text, set()))
            index = keys_depth = None
        elif text in ("MinMax", "Partition", "PrimaryKey", "Skip"):
            index, keys_depth = text, None
        elif text == "Keys:" and index == "PrimaryKey":
            keys_depth = depth
        elif keys_depth is not None and depth > keys_depth:
            reads[-1][1].add(text)
        else:
            keys_depth = None
    return reads


@pytest.mark.parametrize(
    "project,sql,narrowed",
    [
        (PROJECT_SEM, "SELECT span_id FROM spans WHERE trace_id = 'sem-user'", True),
        (PROJECT_A, "SELECT span_id FROM spans WHERE trace_id IN ('a-t1', 'a-t2')", True),
        # A function of the column is not hoisted, so it filters after the dedup.
        (PROJECT_SEM, "SELECT span_id FROM spans WHERE lower(trace_id) = 'sem-user'", False),
    ],
    ids=["equality", "IN list", "not hoisted"],
)
def test_a_hoisted_trace_filter_reaches_every_scan_s_primary_key(gateway, project, sql, narrowed):
    """The dedup and both evaluation-exclusion sub-selects look ``trace_id`` up in the
    primary key. Reading fewer granules than the table holds is no evidence of that,
    because the project ID prunes as well, with or without a trace filter."""
    reads = _index_columns(gateway, sql, project)
    assert all(("trace_id" in columns) == narrowed for _, columns in reads), reads
    assert len(reads) == 3, reads


# ---------------------------------------------------------------------------
# 7. What the views return is what the contract says
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("table,view", sorted(TABLE_VIEW_MAP.items()))
def test_view_columns_and_types_match_the_contract(gateway, table, view):
    """Types are canonicalised by the server on both sides, since `Decimal64(9)` and
    `Decimal(18, 9)` are one type spelled two ways."""

    def canonical(type_name: str) -> str:
        return gateway.admin.query(
            "SELECT toTypeName(defaultValueOfTypeName({t:String}))", parameters={"t": type_name}
        ).result_rows[0][0]

    described = gateway.ro.query(
        f"DESCRIBE (SELECT * FROM {view}(project_id = '{PROJECT_A}', {OPEN_BOUNDS}))"
    ).result_rows
    got = [(name, canonical(type_name)) for name, type_name, *_ in described]
    want = [(c.name, canonical(c.type)) for c in PUBLIC_TABLES[table].columns]
    assert got == want


# ---------------------------------------------------------------------------
# 8. A result with no rows is described by the server that answered it
# ---------------------------------------------------------------------------

#: A project nothing was ever seeded for, so every query over it is scoped to
#: nothing and comes back empty. That is the ordinary shape of a time-windowed
#: query over a quiet day, and the only path on which the driver reports no
#: column metadata at all.
EMPTY_PROJECT = "proj_never_seeded"

#: Shapes the gateway allows whose answer can be empty, and whose names or types
#: a reader of the statement gets wrong. The repeated alias is two columns both
#: called `a`, an unaliased expression is named by its canonical form rather than
#: the text written, a column taken from a joined alias keeps that qualifier, and
#: the two ARRAY JOIN shapes put an alias of their own in the row.
#:
#: An aggregate with no GROUP BY is deliberately absent: `SELECT count()` answers
#: one row whatever the scope matches, so the driver always describes it and this
#: path is never reached. `count()` is covered through the grouped and windowed
#: forms, whose answers do go empty.
DESCRIBED: list[tuple[str, str]] = [
    ("star", "SELECT * FROM spans"),
    ("explicit", "SELECT span_id, name FROM spans"),
    ("aliased", "SELECT span_id AS a, name AS b FROM spans"),
    ("repeated alias", "SELECT span_id AS a, a FROM spans"),
    ("unaliased expression", "SELECT duration_ms * 2 FROM spans"),
    ("window", "SELECT span_id, count() OVER () FROM spans"),
    ("group by", "SELECT name, count() AS hits FROM spans GROUP BY name"),
    (
        "array join over a map",
        "SELECT span_id, k FROM spans AS s ARRAY JOIN mapKeys(s.metadata) AS k",
    ),
    ("array join beside a star", "SELECT * FROM spans AS s ARRAY JOIN mapKeys(s.metadata) AS k"),
    ("cte", "WITH x AS (SELECT span_id FROM spans) SELECT span_id FROM x"),
    ("scalar cte", "WITH 1 AS one SELECT one, span_id FROM spans"),
    (
        "join of both views",
        "SELECT s.span_id, t.name FROM spans AS s INNER JOIN traces AS t "
        "ON s.trace_id = t.trace_id",
    ),
    (
        "star over a join",
        "SELECT * FROM spans AS s INNER JOIN traces AS t ON s.trace_id = t.trace_id",
    ),
    ("union", "SELECT span_id AS id FROM spans UNION ALL SELECT trace_id AS id FROM traces"),
    ("mixed-case table", "SELECT span_id FROM SPANS"),
]


def _run(gw: Gateway, sql: str, project: str):
    return SqlQueryService(gw.ro, max_rows_ceiling=200).run(sql, project)


def test_describing_an_empty_result_needs_no_privilege_the_gateway_lacks(gateway, scoping_mode):
    """The assumption the whole design rests on, asserted rather than assumed.

    The account runs `DESCRIBE` over the same wrapped statement, on the same
    connection, with the scope bind supplied, holding nothing but SELECT on the
    two curated views. If that ever needs a privilege the bootstrap does not
    grant, an empty answer silently loses its column list and only this fails.
    """
    scoped, binds = rewriter.scope_and_render("SELECT span_id, name FROM spans", EMPTY_PROJECT)
    wrapped = f"SELECT * FROM (\n{scoped}\n) LIMIT 101"
    # The service's own helper, so a change to the statement it sends is a change
    # to what this asserts the account may run.
    described = _described_columns(gateway.ro, wrapped, binds, EMPTY_PROJECT)
    assert [(c.name, c.type) for c in described] == [("span_id", "String"), ("name", "String")]


@pytest.mark.parametrize("label,sql", DESCRIBED, ids=[case[0] for case in DESCRIBED])
def test_an_empty_result_is_described_as_a_full_one_would_be(gateway, label, sql):
    """The same statement over a seeded project and over an empty one must agree.

    Exact equality of names AND types, against the driver's own metadata from a
    run that had rows behind it. That reference is the whole point: it is what
    the caller would have received, so a describe that merely returns something
    plausible fails here.
    """
    answered = _run(gateway, sql, PROJECT_A)
    empty = _run(gateway, sql, EMPTY_PROJECT)
    assert answered.rows, f"{label} returned no rows for a seeded project, so it proves nothing"
    assert empty.rows == []
    assert [(c.name, c.type) for c in empty.columns] == [(c.name, c.type) for c in answered.columns]


def test_describing_an_empty_result_reads_none_of_its_rows(gateway):
    """The describe is a question about the shape, not a second execution.

    Measured on the capped project, where a run of the same statement reads every
    row: the describe selects no marks at all. A describe that started reading
    parts would double the cost of every empty answer.
    """
    scoped, binds = rewriter.scope_and_render("SELECT span_id, name FROM spans", PROJECT_CAP)
    wrapped = f"SELECT * FROM (\n{scoped}\n) LIMIT 101"
    # The statement the service sends, not a copy of it, so a change to that
    # statement is measured here rather than silently left unmeasured.
    describe_id = gateway.ro_query(
        PROJECT_CAP, _DESCRIBE.format(sql=wrapped), parameters=binds or None
    ).summary["query_id"]
    select_id = gateway.ro_query(PROJECT_CAP, wrapped, parameters=binds or None).summary["query_id"]

    gateway.admin.command("SYSTEM FLUSH LOGS")
    costs = dict(
        gateway.admin.query(
            "SELECT query_id, ProfileEvents['SelectedMarks'] FROM system.query_log "
            "WHERE type = 'QueryFinish' AND query_id IN ({d:String}, {s:String})",
            parameters={"d": describe_id, "s": select_id},
        ).result_rows
    )
    assert costs[describe_id] == 0
    assert costs[select_id] > 0, "the reference query read no parts, so the comparison is empty"


# ---------------------------------------------------------------------------
# 9. The server records the tenant query id the service sent
# ---------------------------------------------------------------------------


def test_the_server_records_the_tenant_query_id_the_service_sent(gateway, monkeypatch):
    """Each statement reaches ClickHouse under the id the service built, unchanged.

    The public views read the tenant from that id, so what matters is the id the server
    holds, not the argument the service passed. Run as the read-only account over a
    project with no rows, which sends both statements an answer can cost: the query and
    the describe of its empty result. The query log is then read as the admin for every
    statement that account ran with this test's marker in it, so a statement sent
    without an id shows up as one the server named itself.
    """
    import rest.services.sql.service as service_module

    sent: list[str] = []
    build = service_module.tenant_query_id

    def recording(project_id: str) -> str:
        query_id = build(project_id)
        sent.append(query_id)
        return query_id

    monkeypatch.setattr(service_module, "tenant_query_id", recording)
    marker = f"qid_{uuid.uuid4().hex}"

    result = _run(gateway, f"SELECT span_id AS {marker} FROM spans", EMPTY_PROJECT)
    assert result.rows == []
    assert [c.name for c in result.columns] == [marker], "the describe did not run or failed"

    gateway.admin.command("SYSTEM FLUSH LOGS")
    logged = gateway.admin.query(
        "SELECT query_id, initial_query_id, query FROM system.query_log "
        "WHERE type = 'QueryFinish' AND user = 'sql_gateway_ro' "
        "AND position(query, {m:String}) > 0",
        parameters={"m": marker},
    ).result_rows

    assert sorted(row[2].lstrip().split(None, 1)[0] for row in logged) == ["DESCRIBE", "SELECT"]
    assert len(sent) == 2
    assert sorted(row[0] for row in logged) == sorted(sent)
    shape = re.compile(rf"^{re.escape(EMPTY_PROJECT)}:[0-9a-f-]{{36}}$")
    for query_id, initial_query_id, _ in logged:
        assert shape.fullmatch(query_id), query_id
        assert initial_query_id == query_id
