"""Unit tests for the trace TTL sweep and its internal endpoint.

The live ClickHouse behaviour (rows actually gone, other projects untouched, the spans
projection still serving reads) is in tests/integration/test_trace_ttl_clickhouse.py.
"""

import time
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from clickhouse_connect.driver.binding import format_bind_value
from fastapi.testclient import TestClient

from rest.main import app
from rest.services import trace_ttl
from rest.services.trace_ttl import (
    MIN_TTL_DAYS,
    TTL_TABLES,
    ExpiryGroup,
    expired_rows_filter,
    expiry_groups,
    sweep,
)
from shared.config import settings

NOW = datetime(2026, 12, 1, 3, 0, 0, tzinfo=UTC)


def _rows(rows):
    return SimpleNamespace(result_rows=rows)


class FakeClickHouse:
    """Records commands; answers the busy-table read and dry-run counts from fixtures."""

    def __init__(self, busy=(), counts=None):
        # Each busy table, with its mutation's latest failure reason ("" while running).
        self.busy = busy if isinstance(busy, dict) else dict.fromkeys(busy, "")
        self.counts = counts or {}
        self.commands: list[tuple[str, dict]] = []
        self.queries: list[tuple[str, dict]] = []

    def query(self, sql, parameters=None, settings=None):
        self.queries.append((sql, parameters or {}))
        if "system.mutations" in sql:
            return _rows([(t, r) for t, r in self.busy.items() if t in parameters["tables"]])
        table = sql.split(" FROM ")[1].split()[0]
        return _rows(list(self.counts.get(table, {}).items()))

    def command(self, sql, parameters=None):
        self.commands.append((sql, parameters or {}))


class TestExpiryGroups:
    def test_groups_projects_by_ttl_with_the_cutoff_that_many_days_back(self):
        groups = expiry_groups([("p1", 45), ("p2", 90), ("p3", 45)], NOW)

        assert groups == [
            ExpiryGroup(days=45, cutoff=NOW - timedelta(days=45), project_ids=("p1", "p3")),
            ExpiryGroup(days=90, cutoff=NOW - timedelta(days=90), project_ids=("p2",)),
        ]

    def test_a_ttl_below_the_floor_deletes_at_the_floor(self):
        groups = expiry_groups([("short", 1), ("week", 7), ("floor", MIN_TTL_DAYS)], NOW)

        assert groups == [
            ExpiryGroup(
                days=MIN_TTL_DAYS,
                cutoff=NOW - timedelta(days=MIN_TTL_DAYS),
                project_ids=("short", "week", "floor"),
            )
        ]

    def test_cutoffs_are_utc_aware_whatever_the_input_offset(self):
        offset_now = NOW.astimezone(timezone(timedelta(hours=-5)))

        [group] = expiry_groups([("p1", 30)], offset_now)

        assert group.cutoff == NOW - timedelta(days=30)
        assert group.cutoff.tzinfo is UTC

    def test_a_naive_now_is_taken_as_utc(self):
        [group] = expiry_groups([("p1", 30)], NOW.replace(tzinfo=None))

        assert group.cutoff == NOW - timedelta(days=30)
        assert group.cutoff.tzinfo is UTC

    def test_a_cutoff_binds_as_utc_on_a_host_that_is_not_on_utc(self, monkeypatch):
        """clickhouse-connect binds a naive datetime as local time; an aware one doesn't move."""
        monkeypatch.setenv("TZ", "America/Toronto")
        time.tzset()
        try:
            [group] = expiry_groups([("p1", 30)], NOW)
            _, parameters = expired_rows_filter("span_start_time", [group])

            assert format_bind_value(parameters["cutoff_0"]) == "2026-11-01 03:00:00"
        finally:
            monkeypatch.undo()
            time.tzset()

    def test_no_projects_means_no_groups(self):
        assert expiry_groups([], NOW) == []


class TestExpiredRowsFilter:
    def test_one_bound_clause_per_group_joined_with_or(self):
        groups = expiry_groups([("p1", 30), ("p2", 60)], NOW)

        condition, parameters = expired_rows_filter("span_start_time", groups)

        assert condition == (
            "(project_id IN {projects_0:Array(String)} "
            "AND span_start_time < {cutoff_0:DateTime64(3)}) OR "
            "(project_id IN {projects_1:Array(String)} "
            "AND span_start_time < {cutoff_1:DateTime64(3)})"
        )
        assert parameters == {
            "projects_0": ["p1"],
            "cutoff_0": NOW - timedelta(days=30),
            "projects_1": ["p2"],
            "cutoff_1": NOW - timedelta(days=60),
        }


class TestSweep:
    def test_submits_one_delete_per_table_covering_every_project(self):
        ch = FakeClickHouse()

        report = sweep(ch, [("p1", 30), ("p2", 60)], NOW)

        assert [sql.split(" DELETE ")[0] for sql, _ in ch.commands] == [
            f"ALTER TABLE {table}" for table in TTL_TABLES
        ]
        for (sql, parameters), column in zip(ch.commands, TTL_TABLES.values(), strict=True):
            assert f"{column} < {{cutoff_0:DateTime64(3)}}" in sql
            assert parameters["projects_0"] == ["p1"]
            assert parameters["projects_1"] == ["p2"]
        assert report.projects == 2
        assert [(t.table, t.status) for t in report.tables] == [
            (table, "deleting") for table in TTL_TABLES
        ]

    def test_skips_a_table_whose_earlier_mutation_is_still_running(self):
        ch = FakeClickHouse(busy=["spans"])

        report = sweep(ch, [("p1", 30)], NOW)

        assert "ALTER TABLE spans DELETE" not in " ".join(sql for sql, _ in ch.commands)
        assert len(ch.commands) == len(TTL_TABLES) - 1
        assert {t.table: t.status for t in report.tables}["spans"] == "busy"

    def test_reports_a_table_whose_mutation_keeps_failing_and_logs_why(self, caplog):
        ch = FakeClickHouse(busy={"spans": "Code: 241. Memory limit exceeded"})

        with caplog.at_level("ERROR", logger="rest.services.trace_ttl"):
            report = sweep(ch, [("p1", 30)], NOW)

        assert "ALTER TABLE spans DELETE" not in " ".join(sql for sql, _ in ch.commands)
        assert {t.table: t.status for t in report.tables}["spans"] == "failing"
        assert "Memory limit exceeded" in caplog.text

    def test_does_nothing_when_no_project_has_a_ttl(self):
        ch = FakeClickHouse()

        report = sweep(ch, [], NOW)

        assert ch.commands == [] and ch.queries == []
        assert report.projects == 0 and report.tables == []

    def test_a_dry_run_counts_per_project_and_deletes_nothing(self):
        ch = FakeClickHouse(busy=["spans"], counts={"traces": {"p1": 4}, "spans": {"p1": 9}})

        report = sweep(ch, [("p1", 30)], NOW, dry_run=True)

        assert ch.commands == []
        assert not any("system.mutations" in sql for sql, _ in ch.queries)
        tables = {t.table: t for t in report.tables}
        assert tables["traces"].status == "counted" and tables["traces"].rows == {"p1": 4}
        assert tables["spans"].rows == {"p1": 9}
        assert tables["detector_runs"].rows == {}
        assert report.dry_run is True


class TestLoadProjectTtls:
    ROWS = (("p1", 30, "pro"), ("p2", 365, "starter"), ("p3", 30, "free"))

    @pytest.fixture()
    def pg(self, monkeypatch):
        cursor = MagicMock()
        cursor.fetchall.return_value = self.ROWS
        conn = MagicMock()
        conn.cursor.return_value.__enter__.return_value = cursor
        monkeypatch.setattr(trace_ttl.psycopg2, "connect", lambda _url: conn)
        return SimpleNamespace(cursor=cursor, conn=conn)

    def test_reads_every_project_with_a_ttl_including_deleted_ones(self, pg, monkeypatch):
        monkeypatch.setattr(trace_ttl, "is_billing_enabled", lambda: False)

        assert trace_ttl.load_project_ttls() == [("p1", 30), ("p2", 365), ("p3", 30)]

        sql = pg.cursor.execute.call_args.args[0]
        assert "trace_ttl_days IS NOT NULL" in sql
        assert "trace_ttl_days > 0" in sql
        assert "delete_time" not in sql
        pg.conn.close.assert_called_once()

    def test_leaves_out_free_plan_projects_while_billing_is_on(self, pg, monkeypatch):
        monkeypatch.setattr(trace_ttl, "is_billing_enabled", lambda: True)

        assert trace_ttl.load_project_ttls() == [("p1", 30), ("p2", 365)]


URL = "/api/v1/internal/trace-ttl/sweep"


@pytest.fixture()
def secret(monkeypatch):
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")
    return "test-secret"


@pytest.fixture()
def route(monkeypatch):
    calls = []
    ch = object()
    monkeypatch.setattr("rest.routers.internal.trace_ttl.get_clickhouse_client", lambda: ch)
    monkeypatch.setattr("rest.routers.internal.trace_ttl.load_project_ttls", lambda: [("p1", 30)])

    def fake_sweep(client, project_ttls, now, dry_run=False):
        calls.append((client, project_ttls, now, dry_run))
        return trace_ttl.SweepReport(
            projects=len(project_ttls),
            dry_run=dry_run,
            tables=[trace_ttl.TableSweep(table="traces", status="deleting")],
        )

    monkeypatch.setattr("rest.routers.internal.trace_ttl.sweep", fake_sweep)
    return SimpleNamespace(calls=calls, ch=ch)


class TestSweepRoute:
    def test_sweeps_with_the_full_client_and_reports_each_table(self, secret, route):
        resp = TestClient(app).post(
            URL, headers={"X-Internal-Secret": secret}, json={"dry_run": False}
        )

        assert resp.status_code == 200
        assert resp.json() == {
            "projects": 1,
            "dry_run": False,
            "tables": [{"table": "traces", "status": "deleting", "rows": {}}],
        }
        [(client, project_ttls, now, dry_run)] = route.calls
        assert client is route.ch and project_ttls == [("p1", 30)] and dry_run is False
        assert now.tzinfo is not None

    def test_passes_a_dry_run_through(self, secret, route):
        resp = TestClient(app).post(
            URL, headers={"X-Internal-Secret": secret}, json={"dry_run": True}
        )

        assert resp.status_code == 200
        assert route.calls[0][3] is True

    @pytest.mark.parametrize("body", [{}, {"dryRun": True}, {"dry-run": True}])
    def test_refuses_a_body_that_does_not_say_whether_to_delete(self, secret, route, body):
        resp = TestClient(app).post(URL, headers={"X-Internal-Secret": secret}, json=body)

        assert resp.status_code == 422
        assert route.calls == []

    def test_refuses_a_missing_body_instead_of_sweeping(self, secret, route):
        resp = TestClient(app).post(URL, headers={"X-Internal-Secret": secret})

        assert resp.status_code == 422
        assert route.calls == []

    @pytest.mark.parametrize("headers", [{}, {"X-Internal-Secret": "wrong"}])
    def test_rejects_a_caller_without_the_secret(self, secret, route, headers):
        resp = TestClient(app).post(URL, headers=headers)

        assert resp.status_code == 403
        assert route.calls == []
