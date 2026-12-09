"""Live tests for the public views' tenant check (migration 020), at the database.

The views return rows only for the project the query id names (``tenant_query_id``), so a
validator or rewriter defect that lets SQL name another project reads nothing. Every
check here runs against the migrated server the ``gateway`` fixture builds; see
``conftest.py`` for the environment it needs. Without it every test here skips.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Iterator

import pytest
import sqlglot

from db.clickhouse.client import ClickHouseClient
from rest.services.sql import rewriter
from rest.services.sql.errors import SqlValidationError
from rest.services.sql.schema import TABLE_VIEW_MAP
from rest.services.sql.service import SqlQueryService, tenant_query_id
from shared.config import settings
from tests.sql_view_guards import assert_scans_guarded

from .conftest import (
    DATABASE,
    DIRECT_CALLS,
    MIGRATIONS,
    OPEN_BOUNDS,
    PROJECT_A,
    PROJECT_B,
    PROJECT_SEP,
    PROJECT_SEP_PREFIX,
    Gateway,
    _direct_count,
    _seeded_count,
)

pytestmark = pytest.mark.integration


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


def _gateway_views(gateway: Gateway) -> dict[str, str]:
    """Every view the gateway could read through, as the migrated server holds it: one
    granted to the read-only account, one the writer defines (and so reads the physical
    tables as), or one named like a public view. A new public view is found by any of
    the three, whether or not the contract maps it yet."""
    return dict(
        gateway.admin.query(
            "SELECT name, as_select FROM system.tables "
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


def test_every_gateway_view_checks_the_tenant_on_every_table_read(gateway):
    """The backstop lives in the views, so it covers only the scans that carry it. A view
    added later without the check, or a scope inside one without it, fails here rather
    than answering for whichever project the SQL names."""
    for view, body in _gateway_views(gateway).items():
        assert_scans_guarded(view, sqlglot.parse_one(body, read="clickhouse"))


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
# Composite queries: every view call in one statement shares its query id
# ---------------------------------------------------------------------------


def _spans(arg: str) -> str:
    return f"spans_public_v1(project_id = {{{arg}:String}}, {OPEN_BOUNDS})"


def _traces(arg: str) -> str:
    return f"traces_public_v1(project_id = {{{arg}:String}}, {OPEN_BOUNDS})"


#: Statements that read project ``a`` and name project ``b`` in another part of the same
#: query, as SQL past a validator or rewriter defect might. Each answers (what it read
#: of ``a``, what it read of ``b``); the second item names the views each side reads,
#: "exists" for a side that reports only whether it saw any row. Two scalar subqueries
#: never read the same view: ClickHouse 25.2 answers both with the first one's result
#: when they differ only in the view's arguments, with or without the tenant check.
COMPOSITE = {
    "join": (
        "SELECT countIf(a.span_id != ''), countIf(b.trace_id != '') "
        f"FROM {_spans('a')} AS a FULL OUTER JOIN {_traces('b')} AS b "
        "ON a.trace_id = b.trace_id",
        ("spans", "traces"),
    ),
    "union all": (
        "SELECT countIf(side = 'a'), countIf(side = 'b') FROM ("
        f"SELECT 'a' AS side FROM {_spans('a')} "
        f"UNION ALL SELECT 'b' AS side FROM {_spans('b')})",
        ("spans", "spans"),
    ),
    "in-subquery": (
        f"SELECT (SELECT count() FROM {_spans('a')}), toUInt64(1 IN (SELECT 1 FROM {_spans('b')}))",
        ("spans", "exists"),
    ),
    "scalar subquery": (
        f"SELECT (SELECT count() FROM {_spans('a')}), (SELECT count() FROM {_traces('b')})",
        ("spans", "traces"),
    ),
    "cte": (
        f"WITH mine AS (SELECT span_id FROM {_spans('a')}), "
        f"theirs AS (SELECT trace_id FROM {_traces('b')}) "
        "SELECT (SELECT count() FROM mine), (SELECT count() FROM theirs)",
        ("spans", "traces"),
    ),
    # The caller's alias of the views' own name does not reach inside them.
    "outer query_tenant alias": (
        "WITH {b:String} AS query_tenant "
        f"SELECT (SELECT count() FROM {_spans('a')}), (SELECT count() FROM {_traces('b')})",
        ("spans", "traces"),
    ),
}


@pytest.mark.parametrize("label", sorted(COMPOSITE))
def test_a_composite_query_reads_nothing_of_the_project_its_id_does_not_name(gateway, label):
    """Under A's id, A's part answers in full and B's part reads nothing. The same SQL
    under B's id shows that B's part does read B's rows when the id names B."""
    sql, (a_side, b_side) = COMPOSITE[label]
    binds = {"a": PROJECT_A, "b": PROJECT_B}

    def seen(project: str, side: str) -> int:
        return 1 if side == "exists" else _seeded_count(gateway.seeded, side, project)

    assert seen(PROJECT_A, a_side) > 0 and seen(PROJECT_B, b_side) > 0
    as_a = gateway.ro_query(PROJECT_A, sql, parameters=binds).result_rows
    assert as_a == [(seen(PROJECT_A, a_side), 0)], label
    as_b = gateway.ro_query(PROJECT_B, sql, parameters=binds).result_rows
    assert as_b == [(0, seen(PROJECT_B, b_side))], label


# ---------------------------------------------------------------------------
# The query id contract, from tenant_query_id() through the views' own expression
# ---------------------------------------------------------------------------

#: Project ids the round trip must give back unchanged: ':' inside, an id that itself
#: ends in the uuid shape, multibyte characters (whose byte and character counts
#: differ), and lengths.
ROUND_TRIP_PROJECTS = [
    PROJECT_A,
    PROJECT_SEP,
    "a:b:c",
    f"p:{uuid.UUID(int=0)}",
    "проект-1",
    "with space",
    "x",
    "y" * 256,
]


def _query_tenant_expressions(gateway: Gateway) -> dict[str, str]:
    """Each public view's tenant expression, as the migrated server holds it. A view
    repeats it on every table read; all of its copies must agree, so one that drifts
    fails here before the round trip."""
    found = {}
    for view in TABLE_VIEW_MAP.values():
        ddl = gateway.admin.query(
            "SELECT create_table_query FROM system.tables "
            "WHERE database = {db:String} AND name = {v:String}",
            parameters={"db": DATABASE, "v": view},
        ).result_rows[0][0]
        copies = re.findall(
            r"\{project_id:String\} = (if\(match\(initialQueryID\(\), .+?, NULL\))\)", ddl
        )
        assert copies, f"{view} has no tenant check"
        assert len(set(copies)) == 1, f"{view}: its tenant checks differ: {set(copies)}"
        found[view] = copies[0]
    return found


@pytest.mark.parametrize("project", ROUND_TRIP_PROJECTS)
def test_the_views_read_back_the_project_tenant_query_id_wrote(gateway, project):
    """The Python side builds the id and the SQL side parses it; each view's own
    expression, evaluated under the id the service would send, gives the project back."""
    for view, expression in _query_tenant_expressions(gateway).items():
        query_id = tenant_query_id(project)
        got = gateway.ro.query(f"SELECT {expression}", query_id=query_id).result_rows
        assert got == [(project,)], (view, query_id)


# ---------------------------------------------------------------------------
# What the check costs, from the server's own query log
# ---------------------------------------------------------------------------

#: Statements over project ``p`` whose cost is compared with and without the check.
COST_SHAPES = {
    "spans count": "SELECT count() FROM {view}(project_id = {{p:String}}, " + OPEN_BOUNDS + ")",
    "spans by name": (
        "SELECT name, count() FROM {view}(project_id = {{p:String}}, "
        + OPEN_BOUNDS
        + ") GROUP BY name"
    ),
    "traces count": "SELECT count() FROM {view}(project_id = {{p:String}}, " + OPEN_BOUNDS + ")",
}
_PUBLIC = {"spans": "spans_public_v1", "traces": "traces_public_v1"}
_CHECK_FREE = {"spans": "spans_without_tenant_check", "traces": "traces_without_tenant_check"}


@pytest.fixture
def check_free_views(gateway: Gateway) -> Iterator[None]:
    """Migration 020's Down bodies, the views as they were before the check, created under
    other names by the admin for the length of one test. No definer, no grant, and no
    ``_public_`` in the name, so nothing the gateway can read."""
    down = (MIGRATIONS / "020_check_tenant_in_public_sql_views.sql").read_text()
    down = down.split("-- +goose Down")[1]
    down = "\n".join(line for line in down.splitlines() if not line.lstrip().startswith("--"))
    created = []
    try:
        for statement in (s.strip() for s in down.split(";")):
            if not statement.startswith("CREATE VIEW"):
                continue
            statement = statement.replace("DEFINER = sql_gateway_writer SQL SECURITY DEFINER", "")
            for table, view in _PUBLIC.items():
                statement = statement.replace(f"VIEW {view}", f"VIEW {_CHECK_FREE[table]}")
            gateway.admin.command(statement)
            created.append(statement.split()[2])
        assert sorted(created) == sorted(_CHECK_FREE.values())
        yield
    finally:
        for view in _CHECK_FREE.values():
            gateway.admin.command(f"DROP VIEW IF EXISTS {view}")


def _read_rows(gateway: Gateway, query_id: str) -> int:
    return gateway.admin.query(
        "SELECT read_rows FROM system.query_log "
        "WHERE type = 'QueryFinish' AND query_id = {q:String}",
        parameters={"q": query_id},
    ).result_rows[0][0]


@pytest.mark.usefixtures("check_free_views")
@pytest.mark.parametrize("shape", sorted(COST_SHAPES))
def test_the_check_reads_what_the_view_without_it_reads_and_nothing_on_a_mismatch(gateway, shape):
    """The check names no column, so the server folds it to a constant once per query:
    with the id matching, the scan reads exactly the rows the check-free view reads; with
    another tenant's id, it reads none at all rather than reading and discarding them."""
    table = shape.split()[0]
    binds = {"p": PROJECT_A}
    free_id, match_id, other_id = (tenant_query_id(p) for p in (PROJECT_A, PROJECT_A, PROJECT_B))
    free_sql = COST_SHAPES[shape].format(view=_CHECK_FREE[table])
    checked_sql = COST_SHAPES[shape].format(view=_PUBLIC[table])

    gateway.admin.query(free_sql, parameters=binds, settings={"query_id": free_id})
    gateway.ro.query(checked_sql, parameters=binds, query_id=match_id)
    gateway.ro.query(checked_sql, parameters=binds, query_id=other_id)
    gateway.admin.command("SYSTEM FLUSH LOGS")

    free = _read_rows(gateway, free_id)
    assert free > 0, "the check-free view read nothing, so there is nothing to compare"
    assert _read_rows(gateway, match_id) == free
    assert _read_rows(gateway, other_id) == 0
