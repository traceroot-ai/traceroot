"""Live tests for the public views' tenant check (migration 020), at the database.

The views return rows only for the project the query id names (``tenant_query_id``), so a
validator or rewriter defect that lets SQL name another project reads nothing. Every
check here runs against the migrated server the ``gateway`` fixture builds; see
``conftest.py`` for the environment it needs. Without it every test here skips.
"""

from __future__ import annotations

import uuid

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
