"""Unit tests for the trace deletion job's helpers, against a fake ClickHouse.

The whole flow, with Postgres and ClickHouse, is covered by the integration test.
"""

from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.parse import urlencode

import psycopg2
import pytest
from clickhouse_connect.driver.binding import bind_query
from fastapi.testclient import TestClient

from rest.main import app
from rest.services import trace_deletion
from rest.services.trace_deletion import (
    DELETE_CHUNK,
    LAST_TABLE,
    SOURCE_TABLES,
    WRITE_TIME,
    Request,
    RequestStep,
    TickReport,
    _aware,
    _drive,
    _event_records,
    _naive,
    chunks,
)
from rest.services.trace_ttl import PG_CONNECT_OPTIONS, TTL_TABLES
from shared.config import settings

COUNTED_AT = datetime(2026, 12, 1, 3, 0, 0)
NOW = datetime(2026, 12, 1, 3, 0, 0, tzinfo=UTC)
# What Postgres stores: its time columns hold UTC without a time zone.
NAIVE_NOW = NOW.replace(tzinfo=None)
HOUR = datetime(2026, 12, 1, 2, 0, 0, tzinfo=UTC)
NEXT_HOUR = datetime(2026, 12, 1, 3, 0, 0, tzinfo=UTC)


def _rows(rows):
    return SimpleNamespace(result_rows=rows)


class FakeClickHouse:
    """Answers each query from the first fixture whose key is in its SQL; records commands.

    A fixture is a list of rows, or a function of the query's parameters returning one.
    """

    def __init__(self, answers=None):
        self.answers = answers or {}
        self.queries: list[tuple[str, dict]] = []
        self.commands: list[tuple[str, dict]] = []

    def query(self, sql, parameters=None, settings=None):
        parameters = parameters or {}
        self.queries.append((sql, parameters))
        for key, answer in self.answers.items():
            if key in sql:
                return _rows(answer(parameters) if callable(answer) else answer)
        return _rows([])

    def command(self, sql, parameters=None):
        self.commands.append((sql, parameters or {}))


def _request(**overrides) -> Request:
    values = {
        "id": "del-1",
        "project_id": "p1",
        "workspace_id": "w1",
        "user_id": None,
        "status": "deleting",
        "trace_ids": ["t1", "t2", "t3"],
        "finding_ids": [],
        "session_ids": [],
        "requested_at": COUNTED_AT - timedelta(hours=7),
        "fixed_at": COUNTED_AT - timedelta(hours=7),
        "counted_at": COUNTED_AT,
        "postgres_at": None,
    }
    return Request(**(values | overrides))


class TestTables:
    def test_every_ttl_table_has_a_write_time(self):
        assert WRITE_TIME.keys() == TTL_TABLES.keys()

    def test_the_sources_go_in_ttl_order_and_signal_assignments_last(self):
        assert (*SOURCE_TABLES, LAST_TABLE) == tuple(TTL_TABLES)
        assert LAST_TABLE == "signal_assignments"


class TestHelpers:
    def test_chunks_split_ids_into_lists_of_at_most_the_size(self):
        assert chunks(["a", "b", "c"], 2) == [["a", "b"], ["c"]]

    def test_a_chunk_of_ids_fits_in_one_clickhouse_parameter(self):
        """Bound parameters travel in the URL, and ClickHouse refuses a field over 128 KiB."""
        ids = [f"{i:032x}" for i in range(DELETE_CHUNK)]

        # How clickhouse-connect's HTTP client sends them: bind, then URL-encode.
        _, bound = bind_query(f"SELECT 1 WHERE {trace_deletion._IN_CHUNK}", {"ids": ids}, UTC)
        encoded = urlencode({"param_ids": bound["param_ids"]})

        assert len(encoded) < 128 * 1024

    def test_no_ids_means_no_chunks(self):
        assert chunks([], 2) == []

    def test_a_naive_time_is_taken_as_utc(self):
        value = _aware(datetime(2026, 12, 1, 3))

        assert value == datetime(2026, 12, 1, 3, tzinfo=UTC)
        assert value.tzinfo is UTC

    def test_an_offset_time_is_moved_to_utc(self):
        value = _aware(datetime(2026, 11, 30, 22, tzinfo=timezone(timedelta(hours=-5))))

        assert value == datetime(2026, 12, 1, 3, tzinfo=UTC)
        assert value.tzinfo is UTC

    def test_naive_drops_the_zone_after_moving_to_utc(self):
        value = _naive(datetime(2026, 11, 30, 22, tzinfo=timezone(timedelta(hours=-5))))

        assert value == datetime(2026, 12, 1, 3)
        assert value.tzinfo is None


DELETE_SPANS = (
    "ALTER TABLE spans DELETE WHERE project_id = {p:String} AND trace_id IN {ids:Array(String)}"
)


class TestDrive:
    def test_submits_nothing_and_is_done_when_no_rows_remain(self):
        ch = FakeClickHouse()
        submitted: set[str] = set()

        assert _drive(ch, _request(), "spans", COUNTED_AT, {}, submitted, set()) is True

        assert ch.commands == [] and submitted == set()
        [(sql, parameters)] = ch.queries
        assert "FROM spans" in sql and "ch_create_time <= {at:DateTime64(6)}" in sql
        assert parameters == {
            "p": "p1",
            "ids": ["t1", "t2", "t3"],
            "at_64": COUNTED_AT.replace(tzinfo=UTC),
            "limit": DELETE_CHUNK,
        }

    def test_binds_the_count_time_to_the_microsecond(self):
        """A row written earlier in the count's second still keeps the table from being done."""
        ch = FakeClickHouse()
        counted_at = COUNTED_AT.replace(microsecond=123456)

        _drive(ch, _request(counted_at=counted_at), "spans", counted_at, {}, set(), set())

        [(sql, parameters)] = ch.queries
        _, bound = bind_query(sql, parameters, UTC)
        assert bound["param_at"] == "2026-12-01 03:00:00.123456"

    def test_reads_the_detector_tables_by_their_timestamp(self):
        ch = FakeClickHouse()

        _drive(ch, _request(), "detector_runs", COUNTED_AT, {}, set(), set())

        assert "timestamp <= {at:DateTime64(6)}" in ch.queries[0][0]

    def test_submits_one_delete_for_only_the_remaining_ids(self):
        ch = FakeClickHouse({"FROM spans": [("t2",)]})
        submitted: set[str] = set()

        assert _drive(ch, _request(), "spans", COUNTED_AT, {}, submitted, set()) is False

        assert ch.commands == [(DELETE_SPANS, {"p": "p1", "ids": ["t2"]})]
        assert submitted == {"spans"}

    def test_reads_the_remaining_ids_from_the_first_chunk_that_has_any(self):
        ids = [f"t{i}" for i in range(DELETE_CHUNK + 1)]
        last = ids[-1]
        ch = FakeClickHouse({"FROM spans": lambda p: [(last,)] if last in p["ids"] else []})

        assert _drive(ch, _request(trace_ids=ids), "spans", COUNTED_AT, {}, set(), set()) is False

        assert [len(p["ids"]) for _, p in ch.queries] == [DELETE_CHUNK, 1]
        assert ch.commands == [(DELETE_SPANS, {"p": "p1", "ids": [last]})]

    def test_waits_while_the_table_has_a_mutation_running(self, caplog):
        ch = FakeClickHouse({"FROM spans": [("t2",)]})

        with caplog.at_level("WARNING", logger="rest.services.trace_deletion"):
            done = _drive(ch, _request(), "spans", COUNTED_AT, {"spans": ""}, set(), set())

        assert done is False and ch.commands == []
        assert "spans" in caplog.text

    def test_logs_why_a_mutation_keeps_failing(self, caplog):
        ch = FakeClickHouse({"FROM spans": [("t2",)]})

        with caplog.at_level("ERROR", logger="rest.services.trace_deletion"):
            done = _drive(
                ch,
                _request(),
                "spans",
                COUNTED_AT,
                {"spans": "Memory limit exceeded"},
                set(),
                set(),
            )

        assert done is False and ch.commands == []
        assert [r.levelname for r in caplog.records] == ["ERROR"]
        assert "Memory limit exceeded" in caplog.text

    def test_logs_a_busy_table_once_per_tick_however_many_requests_wait_on_it(self, caplog):
        ch = FakeClickHouse({"FROM spans": [("t2",)]})
        busy, warned = {"spans": ""}, set()

        with caplog.at_level("WARNING", logger="rest.services.trace_deletion"):
            for request_id in ("del-1", "del-2", "del-3"):
                _drive(ch, _request(id=request_id), "spans", COUNTED_AT, busy, set(), warned)

        assert len(caplog.records) == 1
        assert warned == {"spans"}

    def test_submits_at_most_one_delete_per_table_in_a_tick(self):
        ch = FakeClickHouse({"FROM spans": [("t2",)]})

        assert _drive(ch, _request(), "spans", COUNTED_AT, {}, {"spans"}, set()) is False

        assert ch.commands == []


class TestEventRecords:
    def test_adds_up_each_meter_source_and_hour_over_the_chunks(self):
        ids = [f"t{i}" for i in range(DELETE_CHUNK + 1)]

        def first_chunk(p):
            return len(p["ids"]) == DELETE_CHUNK

        ch = FakeClickHouse(
            {
                "FROM traces": lambda p: [("user", HOUR, 2 if first_chunk(p) else 1)],
                "FROM spans": lambda p: (
                    [("user", HOUR, 5), ("agent", NEXT_HOUR, 1)]
                    if first_chunk(p)
                    else [("user", HOUR, 4)]
                ),
                "FROM detector_runs": [(NEXT_HOUR.replace(tzinfo=None), 1)],
            }
        )

        records = _event_records(ch, "p1", ids)

        naive_hour, naive_next = HOUR.replace(tzinfo=None), NEXT_HOUR.replace(tzinfo=None)
        assert records == {
            ("traces", "user", naive_hour): 3,
            ("spans", "user", naive_hour): 9,
            ("spans", "agent", naive_next): 1,
            ("detector_runs", "detector", naive_next): 2,
        }
        assert all(p["p"] == "p1" for _, p in ch.queries)

    def test_counts_only_qualifying_detector_runs_by_their_latest_version(self):
        ch = FakeClickHouse()

        _event_records(ch, "p1", ["t1"])

        [runs_sql] = [sql for sql, _ in ch.queries if "FROM detector_runs" in sql]
        assert trace_deletion.QUALIFYING_RUN in runs_sql
        assert "GROUP BY project_id, detector_id, run_id" in runs_sql
        assert "source = 'detector'" in runs_sql

    def test_no_alias_in_the_record_queries_reuses_a_column_name(self):
        ch = FakeClickHouse()

        _event_records(ch, "p1", ["t1"])

        for sql, _ in ch.queries:
            for column in ("source", "ch_create_time", "timestamp", "trace_id", "span_id"):
                assert f"AS {column}" not in sql

    def test_counts_spans_once_per_span_id(self):
        ch = FakeClickHouse()

        _event_records(ch, "p1", ["t1"])

        [spans_sql] = [sql for sql, _ in ch.queries if "FROM spans" in sql]
        assert "GROUP BY span_id" in spans_sql

    def test_no_ids_means_no_queries_and_no_records(self):
        ch = FakeClickHouse()

        assert _event_records(ch, "p1", []) == {}
        assert ch.queries == []


def _pg_cursor(conn):
    """The cursor that ``with conn, conn.cursor() as cur`` yields on a mocked connection."""
    return conn.cursor.return_value.__enter__.return_value


class TestSnapshotUserTraces:
    SNAPSHOT_SQL = (
        "SELECT DISTINCT trace_id FROM traces "
        "WHERE project_id = {p:String} AND user_id = {u:String}"
    )

    def test_reads_every_stored_version_of_the_users_traces(self):
        """No time bound: a trace rewritten since the request may keep only newer rows."""
        ch = FakeClickHouse({"FROM traces": [("t2",), ("t1",)]})

        ids = trace_deletion.snapshot_user_traces(ch, "p1", "u-1")

        [(sql, parameters)] = ch.queries
        assert " ".join(sql.split()) == self.SNAPSHOT_SQL
        assert parameters == {"p": "p1", "u": "u-1"}
        assert ids == ["t1", "t2"]


class TestFix:
    def test_takes_the_snapshot_of_a_request_made_without_one(self, monkeypatch):
        calls = []

        def snapshot(ch, project_id, user_id):
            calls.append((project_id, user_id))
            return ["t1", "t3"]

        monkeypatch.setattr(trace_deletion, "snapshot_user_traces", snapshot)
        conn = MagicMock()
        r = _request(status="pending", user_id="u-1", trace_ids=[], fixed_at=None)

        trace_deletion._fix(conn, FakeClickHouse(), r, NOW)

        assert calls == [("p1", "u-1")]
        update = _pg_cursor(conn).execute.call_args_list[-1].args
        assert "user_id=NULL" in update[0] and "fixed_at IS NULL" in update[0]
        assert update[1] == (["t1", "t3"], 2, NAIVE_NOW, NAIVE_NOW, "del-1")

    def test_keeps_a_trace_another_open_request_holds(self):
        """The other request may never finish, so this one deletes the shared trace too."""
        ch = FakeClickHouse({"FROM traces": [("shared",), ("b1",)]})
        conn = MagicMock()
        # Any read of the open requests finds another one holding the shared trace.
        _pg_cursor(conn).fetchall.return_value = [(["a1", "shared"],)]
        r = _request(status="pending", user_id="u-b", trace_ids=[], fixed_at=None)

        trace_deletion._fix(conn, ch, r, NOW)

        update = _pg_cursor(conn).execute.call_args_list[-1].args
        assert update[0].startswith("UPDATE trace_deletions SET trace_ids")
        assert update[1][:2] == (["b1", "shared"], 2)

    def test_does_not_bound_the_set_by_the_request_time(self):
        ch = FakeClickHouse({"FROM traces": [("t1",)]})
        r = _request(status="pending", user_id="u-1", trace_ids=[], fixed_at=None)

        trace_deletion._fix(MagicMock(), ch, r, NOW)

        [(sql, parameters)] = ch.queries
        assert parameters == {"p": "p1", "u": "u-1"}
        assert "ch_create_time" not in sql and "HAVING" not in sql

    def test_a_request_without_a_user_id_is_fixed_with_no_traces(self, caplog):
        ch = FakeClickHouse()
        conn = MagicMock()
        r = _request(status="pending", user_id=None, trace_ids=[], fixed_at=None)

        with caplog.at_level("WARNING", logger="rest.services.trace_deletion"):
            trace_deletion._fix(conn, ch, r, NOW)

        assert ch.queries == []
        [update] = [c.args for c in _pg_cursor(conn).execute.call_args_list]
        assert "fixed_at=%s" in update[0]
        assert update[1] == ([], 0, NAIVE_NOW, NAIVE_NOW, "del-1")
        assert "del-1" in caplog.text and caplog.records[0].levelname == "WARNING"


class TestSettled:
    OLD_WRITE = datetime(2026, 11, 30, 12, 0, 0)  # 15 hours before NOW: settled
    RUN_AT = datetime(2026, 11, 30, 12, 0, 0)

    def _ch(self, newest=OLD_WRITE, waiting=(), findings=()):
        return FakeClickHouse(
            {
                "greatest(": [(newest,)],
                "FINAL": list(waiting),
                "DISTINCT finding_id": [(f,) for f in findings],
            }
        )

    def _settled(self, ch, conn, caplog):
        r = _request(status="pending", counted_at=None)
        with caplog.at_level("INFO", logger="rest.services.trace_deletion"):
            return trace_deletion._settled(conn, ch, r, NOW)

    def test_a_waiting_run_holds_the_request_only_for_a_detector_grouping_it(self, caplog):
        """Signals off, or the run detected before they were switched on: nothing takes it."""
        conn = MagicMock()
        _pg_cursor(conn).fetchall.return_value = [
            ("d-later", self.RUN_AT + timedelta(minutes=1)),
        ]
        waiting = [("d-off", self.RUN_AT), ("d-later", self.RUN_AT)]

        assert self._settled(self._ch(waiting=waiting), conn, caplog) is True
        assert caplog.records == []

    def test_waits_for_a_run_its_detector_still_has_to_assign(self, caplog):
        conn = MagicMock()
        _pg_cursor(conn).fetchall.return_value = [("d-on", self.RUN_AT - timedelta(days=1))]

        assert self._settled(self._ch(waiting=[("d-on", self.RUN_AT)]), conn, caplog) is False
        assert "runs waiting for signal assignment" in caplog.text

    def test_waits_while_the_traces_had_a_recent_write(self, caplog):
        ch = self._ch(newest=NAIVE_NOW - timedelta(hours=1))

        assert self._settled(ch, MagicMock(), caplog) is False
        assert "recent writes" in caplog.text

    def test_waits_while_an_rca_of_its_findings_is_in_flight(self, caplog):
        conn = MagicMock()
        _pg_cursor(conn).fetchone.return_value = (1,)

        assert self._settled(self._ch(findings=["f1"]), conn, caplog) is False
        assert "RCA in flight" in caplog.text
        rca_sql, rca_params = _pg_cursor(conn).execute.call_args.args
        assert "detector_rcas" in rca_sql and rca_params[1] == ["f1"]


# When the Postgres step ran, and rows written either side of it, around the count.
POSTGRES_AT = COUNTED_AT + timedelta(minutes=10)
SINCE_COUNT = COUNTED_AT + timedelta(minutes=5)
SINCE_POSTGRES = POSTGRES_AT + timedelta(minutes=5)


def _row_written_at(written):
    """A ClickHouse table holding one row of ``t1``, written at ``written``."""
    return lambda p: [("t1",)] if p["at_64"] >= _aware(written) else []


class TestDelete:
    """The order a deleting request moves through its tables and its Postgres rows."""

    @pytest.fixture()
    def steps(self, monkeypatch):
        calls = SimpleNamespace(applied=[], postgres=[], finished=[], postgres_result=True)

        def delete_postgres(conn, r, now):
            calls.postgres.append(r.id)
            return calls.postgres_result

        monkeypatch.setattr(
            trace_deletion, "_apply", lambda conn, r, meter, now: calls.applied.append(meter)
        )
        monkeypatch.setattr(trace_deletion, "_delete_postgres", delete_postgres)
        monkeypatch.setattr(
            trace_deletion, "_finish", lambda conn, r, now: calls.finished.append(r.id)
        )
        return calls

    @staticmethod
    def _run(*tables_with_rows, **overrides):
        ch = FakeClickHouse({f"FROM {table} ": [("t1",)] for table in tables_with_rows})
        step = trace_deletion._delete(MagicMock(), ch, _request(**overrides), NOW, {}, set(), set())
        return step, ch

    @staticmethod
    def _read(ch, table):
        return any(f"FROM {table} " in sql for sql, _ in ch.queries)

    @pytest.mark.parametrize("table", ["detector_runs", "detector_findings"])
    def test_postgres_waits_while_a_detector_table_has_rows(self, steps, table):
        step, ch = self._run(table)

        assert step == "deleting"
        assert steps.postgres == [] and steps.finished == []
        assert not self._read(ch, "signal_assignments")

    def test_a_meters_records_are_applied_only_once_its_table_is_done(self, steps):
        step, _ = self._run("spans")

        assert steps.applied == ["traces", "detector_runs"]
        assert step == "deleting"

    def test_defers_while_the_postgres_rows_cannot_be_deleted_yet(self, steps):
        steps.postgres_result = False

        step, ch = self._run()

        assert step == "deferred"
        assert not self._read(ch, "signal_assignments") and steps.finished == []

    def test_the_tick_that_deletes_the_postgres_rows_ends_there(self, steps):
        """Every table is checked again from the next tick, against the new cutoff."""
        step, ch = self._run()

        assert steps.postgres == ["del-1"]
        assert step == "deleting" and steps.finished == []
        assert not self._read(ch, "signal_assignments")

    def test_drives_signal_assignments_once_the_postgres_rows_are_gone(self, steps):
        step, ch = self._run("signal_assignments", postgres_at=POSTGRES_AT)

        assert step == "deleting"
        assert [sql.split(" WHERE ")[0] for sql, _ in ch.commands] == [
            "ALTER TABLE signal_assignments DELETE"
        ]

    def test_does_not_delete_the_postgres_rows_twice(self, steps):
        step, ch = self._run("signal_assignments", postgres_at=NAIVE_NOW)

        assert steps.postgres == []
        assert self._read(ch, "signal_assignments") and step == "deleting"

    @pytest.mark.parametrize("table", ["traces", "spans", "signal_assignments"])
    def test_is_not_done_while_any_table_has_rows(self, steps, table):
        step, _ = self._run(table, postgres_at=POSTGRES_AT)

        assert step == "deleting" and steps.finished == []
        # The row is one the count saw, so its meter's records stay pending.
        assert table not in steps.applied

    def test_is_done_once_every_table_is_done(self, steps):
        step, _ = self._run(postgres_at=POSTGRES_AT)

        assert step == "done"
        assert steps.applied == ["traces", "spans", "detector_runs"]
        assert steps.finished == ["del-1"]

    @staticmethod
    def _cutoffs(ch, table):
        return [p["at_64"] for sql, p in ch.queries if f"FROM {table} " in sql]

    def test_before_the_postgres_step_the_cutoff_is_the_count(self, steps):
        ch = FakeClickHouse({"FROM detector_runs ": _row_written_at(SINCE_COUNT)})

        step = trace_deletion._delete(MagicMock(), ch, _request(), NOW, {}, set(), set())

        assert {p["at_64"] for _, p in ch.queries} == {_aware(COUNTED_AT)}
        assert ch.commands == []
        assert steps.postgres == ["del-1"] and step == "deleting"

    def test_after_the_postgres_step_a_row_written_since_the_count_must_go(self, steps):
        ch = FakeClickHouse({"FROM traces ": _row_written_at(SINCE_COUNT)})
        r = _request(postgres_at=POSTGRES_AT)

        step = trace_deletion._delete(MagicMock(), ch, r, NOW, {}, set(), set())

        assert step == "deleting" and steps.finished == []
        assert ch.commands == [
            (
                "ALTER TABLE traces DELETE WHERE project_id = {p:String} "
                "AND trace_id IN {ids:Array(String)}",
                {"p": "p1", "ids": ["t1"]},
            )
        ]
        # The rows the count recorded are gone, so the traces records still apply.
        assert self._cutoffs(ch, "traces") == [_aware(POSTGRES_AT), _aware(COUNTED_AT)]
        assert steps.applied == ["traces", "spans", "detector_runs"]

    def test_a_row_written_after_the_postgres_step_does_not_hold_the_request(self, steps):
        ch = FakeClickHouse({"FROM traces ": _row_written_at(SINCE_POSTGRES)})

        step = trace_deletion._delete(
            MagicMock(), ch, _request(postgres_at=POSTGRES_AT), NOW, {}, set(), set()
        )

        assert step == "done" and steps.finished == ["del-1"]
        assert ch.commands == []

    def test_the_cutoff_never_moves_before_the_count(self, steps):
        """A Postgres step within the count's clock margin keeps the count's cutoff."""
        ch = FakeClickHouse()
        r = _request(postgres_at=COUNTED_AT - timedelta(seconds=30))

        trace_deletion._delete(MagicMock(), ch, r, NOW, {}, set(), set())

        assert {p["at_64"] for _, p in ch.queries} == {_aware(COUNTED_AT)}


class TestDeletePostgres:
    @staticmethod
    def _conn():
        conn = MagicMock()
        _pg_cursor(conn).fetchone.return_value = None  # no RCA in flight
        _pg_cursor(conn).rowcount = 0
        return conn

    @staticmethod
    def _postgres_at(conn):
        [update] = [
            c.args
            for c in _pg_cursor(conn).execute.call_args_list
            if c.args[0].startswith("UPDATE trace_deletions")
        ]
        return update[1][0]

    def test_stamps_the_step_from_the_wall_clock_as_it_commits(self):
        conn = self._conn()
        r = _request()
        before = datetime.now(UTC).replace(tzinfo=None)

        assert trace_deletion._delete_postgres(conn, r, datetime(2026, 1, 1, tzinfo=UTC))

        postgres_at = self._postgres_at(conn)
        assert postgres_at >= before and postgres_at.tzinfo is None
        assert r.postgres_at == postgres_at

    def test_keeps_a_tick_time_later_than_the_clock(self):
        conn = self._conn()

        trace_deletion._delete_postgres(conn, _request(), datetime(2099, 1, 1, tzinfo=UTC))

        assert self._postgres_at(conn) == datetime(2099, 1, 1)

    def test_revokes_snapshots_for_the_project_and_all_affected_traces(self, monkeypatch):
        conn = self._conn()
        r = _request()
        monkeypatch.setattr(trace_deletion, "_rca_traces", lambda *_args: ({"agent-trace"}, []))
        assert trace_deletion._delete_postgres(conn, r, NOW)
        calls = _pg_cursor(conn).execute.call_args_list
        lock = next(
            i for i, c in enumerate(calls) if c.args[0].startswith("SELECT id FROM projects")
        )
        purge = next(
            i for i, c in enumerate(calls) if c.args[0].startswith("DELETE FROM trace_snapshots")
        )
        assert lock < purge
        assert calls[purge].args[1] == ("p1", ["agent-trace", "t1", "t2", "t3"])

    def test_deletes_the_labels_and_hits_of_the_rca_traces_it_adds(self, monkeypatch):
        conn = self._conn()
        r = _request()
        monkeypatch.setattr(
            trace_deletion, "_rca_traces", lambda *_args: ({"rcaattemptsincecount"}, [])
        )

        trace_deletion._delete_postgres(conn, r, NOW)

        deletes = {
            c.args[0].split()[2]: set(c.args[1][1])
            for c in _pg_cursor(conn).execute.call_args_list
            if c.args[0].startswith("DELETE FROM signal_hits")
            or c.args[0].startswith("DELETE FROM labels")
        }
        assert set(deletes) == {"signal_hits", "labels"}
        for trace_ids in deletes.values():
            assert "rcaattemptsincecount" in trace_ids
        assert "rcaattemptsincecount" in r.trace_ids


class FakePostgres:
    """A connection and cursor over the requests in memory, for ``_count``.

    It answers the read of the other counted requests' traces, applies the request
    update, and keeps the records written; every other read comes back empty.
    """

    def __init__(self, requests):
        self.requests = {r.id: r for r in requests}
        self.records: dict[tuple, int] = {}
        self._rows: list = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def cursor(self):
        return self

    def commit(self):
        pass

    def rollback(self):
        pass

    def execute(self, sql, params=None):
        self._rows = []
        if sql.startswith("SELECT trace_ids FROM trace_deletions") and "'deleting'" in sql:
            project_id, request_id = params
            self._rows = [
                (other.trace_ids,)
                for other in self.requests.values()
                if other.project_id == project_id
                and other.id != request_id
                and other.status == "deleting"
            ]
        elif sql.startswith("UPDATE trace_deletions SET trace_ids"):
            request = self.requests[params[-1]]
            request.trace_ids, request.status = params[0], "deleting"

    def executemany(self, sql, rows):
        for request_id, _, _, meter, source, hour, quantity, _ in rows:
            self.records[(request_id, meter, source, hour)] = quantity

    def fetchall(self):
        return self._rows


class StoredTraces(FakeClickHouse):
    """ClickHouse holding one row per stored trace, all in one hour, and their runs.

    The shared trace has a detector run, whose self-trace is a trace of its own.
    """

    def __init__(self):
        self.stored = {"a1", "b1", "shared", "runofshared"}
        self.runs = {"shared": "run-of-shared"}
        super().__init__(
            {
                "DISTINCT run_id": lambda p: [
                    (self.runs[t],) for t in p["ids"] if t in self.runs and t in self.stored
                ],
                "FROM traces ": self._traces,
            }
        )

    def _traces(self, p):
        count = sum(1 for t in p["ids"] if t in self.stored)
        return [("user", HOUR, count)] if count else []

    def delete(self, trace_ids):
        self.stored -= set(trace_ids)


class TestOverlappingRequests:
    """Two open requests share a trace whose rows carry both users' ids. It stays in both
    sets and both delete it, but whichever counts first records it."""

    @staticmethod
    def _requests():
        earlier = _request(
            id="del-a",
            status="pending",
            counted_at=None,
            trace_ids=["a1", "shared"],
            requested_at=COUNTED_AT - timedelta(hours=8),
        )
        later = _request(
            id="del-b",
            status="pending",
            counted_at=None,
            trace_ids=["b1", "shared"],
            requested_at=COUNTED_AT - timedelta(hours=7),
        )
        return earlier, later

    @staticmethod
    def _recorded(pg):
        return {key[0]: q for key, q in pg.records.items() if key[1] == "traces"}

    @pytest.mark.parametrize("counted_first", ["earlier", "later"])
    def test_the_request_counted_first_records_a_shared_trace(self, counted_first):
        earlier, later = self._requests()
        first, second = (earlier, later) if counted_first == "earlier" else (later, earlier)
        pg, ch = FakePostgres([earlier, later]), StoredTraces()

        trace_deletion._count(pg, ch, first, NOW)
        trace_deletion._count(pg, ch, second, NOW)

        # The first records its own trace, the shared one and the shared one's run
        # self-trace; the second only its own.
        assert self._recorded(pg) == {first.id: 3, second.id: 1}
        # Both still delete the shared trace and what derives from it.
        assert {"shared", "runofshared"} <= set(earlier.trace_ids)
        assert {"shared", "runofshared"} <= set(later.trace_ids)

    @pytest.mark.parametrize("later_status", ["deleting", "done"])
    def test_a_shared_trace_deleted_by_the_first_count_is_recorded_once(self, later_status):
        """The later request counts and deletes first, while the earlier one still settles."""
        earlier, later = self._requests()
        pg, ch = FakePostgres([earlier, later]), StoredTraces()

        trace_deletion._count(pg, ch, later, NOW)
        ch.delete(later.trace_ids)
        later.status = later_status
        trace_deletion._count(pg, ch, earlier, NOW)

        assert self._recorded(pg) == {"del-b": 3, "del-a": 1}

    def test_a_row_stored_after_a_done_request_is_recorded_again(self):
        """Its rows were deleted, so a later row under one of its ids is live usage."""
        earlier, later = self._requests()
        pg, ch = FakePostgres([earlier, later]), StoredTraces()

        trace_deletion._count(pg, ch, later, NOW)
        ch.delete(later.trace_ids)
        later.status = "done"
        ch.stored.add("shared")
        trace_deletion._count(pg, ch, earlier, NOW)

        assert self._recorded(pg) == {"del-b": 3, "del-a": 2}


class TestCount:
    def test_takes_the_count_time_after_the_count_has_read_the_rows(self):
        """Every row the count saw is at or before ``counted_at``, so it keeps its table open."""
        read_at = []

        def runs(_params):
            read_at.append(datetime.now(UTC))
            return []

        ch = FakeClickHouse({"FROM detector_runs": runs})
        conn = MagicMock()
        past = datetime(2026, 1, 1, tzinfo=UTC)

        trace_deletion._count(conn, ch, _request(status="pending", counted_at=None), past)

        [update] = [
            c.args for c in _pg_cursor(conn).execute.call_args_list if "counted_at" in c.args[0]
        ]
        counted_at, update_time = update[1][3], update[1][4]
        assert counted_at >= read_at[-1].replace(tzinfo=None) + trace_deletion.COUNT_MARGIN
        assert counted_at.tzinfo is None
        # Only the bound on rows that must be gone moves; the row's own times do not.
        assert update_time == counted_at - trace_deletion.COUNT_MARGIN

    def test_keeps_a_tick_time_later_than_the_clock(self):
        ch = FakeClickHouse()
        conn = MagicMock()
        future = datetime(2099, 1, 1, tzinfo=UTC)

        trace_deletion._count(conn, ch, _request(status="pending", counted_at=None), future)

        [update] = [
            c.args for c in _pg_cursor(conn).execute.call_args_list if "counted_at" in c.args[0]
        ]
        assert update[1][3] == datetime(2099, 1, 1) + trace_deletion.COUNT_MARGIN

    def test_the_margin_is_one_minute(self):
        assert timedelta(minutes=1) == trace_deletion.COUNT_MARGIN


class TestFinish:
    def test_marks_the_request_done_and_clears_the_user_id_hash(self):
        """Only open requests need the hash, for the one-open-request-per-user index."""
        conn = MagicMock()

        trace_deletion._finish(conn, _request(), NOW)

        [(sql, params)] = [c.args for c in _pg_cursor(conn).execute.call_args_list]
        assert "status='done'" in sql and "user_id_sha256=''" in sql
        assert params == (NAIVE_NOW, NAIVE_NOW, "del-1")


class TestTick:
    @pytest.fixture()
    def pg(self, monkeypatch):
        conn = MagicMock()
        conn.closed = 0
        conn.cursor.return_value.__enter__.return_value.fetchone.return_value = (True,)
        conn.connect_kwargs = {}

        def connect(_url, **kwargs):
            conn.connect_kwargs = kwargs
            return conn

        monkeypatch.setattr(trace_deletion.psycopg2, "connect", connect)
        monkeypatch.setattr(trace_deletion, "busy_tables", lambda _ch, _tables: {})
        monkeypatch.setattr(
            trace_deletion,
            "_open_requests",
            lambda _conn: [_request(id="broken"), _request(id="fine")],
        )
        return conn

    def test_a_request_that_fails_does_not_stop_the_next_one(self, pg, monkeypatch, caplog):
        def advance(conn, ch, r, *_args):
            if r.id == "broken":
                raise RuntimeError("ClickHouse is unreachable")
            return "deleting"

        monkeypatch.setattr(trace_deletion, "_advance", advance)

        with caplog.at_level("ERROR", logger="rest.services.trace_deletion"):
            report = trace_deletion.tick(FakeClickHouse())

        assert [(s.id, s.step) for s in report.requests] == [
            ("broken", "error"),
            ("fine", "deleting"),
        ]
        assert "trace deletion broken failed" in caplog.text
        assert "ClickHouse is unreachable" in caplog.text
        statements = [c.args[0] for c in _pg_cursor(pg).execute.call_args_list]
        assert statements[-1] == "SELECT pg_advisory_unlock(%s)"
        assert pg.rollback.call_count >= 2
        pg.close.assert_called_once()

    def test_every_request_it_works_on_goes_to_the_back_of_the_queue(self, pg, monkeypatch):
        """Whatever the step, a failure included, so open requests take turns.

        The next tick's read orders by this stamp; selecting by it needs Postgres, so the
        integration test covers the turns themselves.
        """

        def advance(conn, ch, r, *_args):
            if r.id == "broken":
                raise RuntimeError("ClickHouse is unreachable")
            return "settling"

        monkeypatch.setattr(trace_deletion, "_advance", advance)

        trace_deletion.tick(FakeClickHouse(), now=NOW)

        stamp = "UPDATE trace_deletions SET update_time=%s WHERE id=%s"
        # The failed request's rollback comes first, so its stamp is not undone.
        order = [
            ("rollback",) if name == "rollback" else args[1]
            for name, args, _kw in pg.mock_calls
            if name == "rollback" or (name.endswith(".execute") and args[0] == stamp)
        ]
        assert order[:3] == [("rollback",), (NAIVE_NOW, "broken"), (NAIVE_NOW, "fine")]
        # Each stamp is committed as the request's step ends.
        assert pg.__exit__.call_count == 2

    def test_connects_with_the_sweeps_statement_and_lock_timeouts(self, pg, monkeypatch):
        monkeypatch.setattr(trace_deletion, "_advance", lambda *_args: "settling")

        trace_deletion.tick(FakeClickHouse())

        assert pg.connect_kwargs == PG_CONNECT_OPTIONS
        assert "statement_timeout" in PG_CONNECT_OPTIONS["options"]
        assert "lock_timeout" in PG_CONNECT_OPTIONS["options"]

    def test_a_broken_connection_raises_its_own_error_not_a_cleanup_one(self, pg, monkeypatch):
        def leave_like_psycopg2(exc_type, exc, tb):
            # psycopg2 rolls back when an error leaves `with conn:`, and that rollback
            # raises InterfaceError on a closed connection.
            if exc is not None and pg.closed:
                raise psycopg2.InterfaceError("connection already closed")
            return False

        def advance(conn, *_args):
            with conn:
                conn.closed = 2  # what psycopg2 sets when the server side is gone
                raise psycopg2.OperationalError("server closed the connection unexpectedly")

        monkeypatch.setattr(trace_deletion, "_advance", advance)
        pg.__exit__.side_effect = leave_like_psycopg2
        pg.rollback.side_effect = psycopg2.InterfaceError("connection already closed")

        with pytest.raises(psycopg2.OperationalError, match="server closed"):
            trace_deletion.tick(FakeClickHouse())

        statements = [c.args[0] for c in _pg_cursor(pg).execute.call_args_list]
        assert "SELECT pg_advisory_unlock(%s)" not in statements
        pg.close.assert_called_once()

    def test_an_unlock_that_fails_is_logged_and_the_connection_still_closes(
        self, pg, monkeypatch, caplog
    ):
        monkeypatch.setattr(trace_deletion, "_advance", lambda *_args: "settling")
        pg.rollback.side_effect = psycopg2.InterfaceError("connection already closed")

        with caplog.at_level("ERROR", logger="rest.services.trace_deletion"):
            report = trace_deletion.tick(FakeClickHouse())

        assert [s.step for s in report.requests] == ["settling", "settling"]
        assert "could not release its lock" in caplog.text
        pg.close.assert_called_once()

    def test_does_nothing_while_another_tick_holds_the_lock(self, pg, monkeypatch):
        _pg_cursor(pg).fetchone.return_value = (False,)
        monkeypatch.setattr(trace_deletion, "_advance", MagicMock(side_effect=AssertionError))

        report = trace_deletion.tick(FakeClickHouse())

        assert report.locked is False and report.requests == []
        pg.close.assert_called_once()


TICK_URL = "/api/v1/internal/trace-deletions/tick"


@pytest.fixture()
def secret(monkeypatch):
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")
    return "test-secret"


@pytest.fixture()
def route(monkeypatch):
    calls = []
    ch = object()
    monkeypatch.setattr("rest.routers.internal.trace_deletions.get_clickhouse_client", lambda: ch)

    def fake_tick(client):
        calls.append(client)
        return TickReport(requests=[RequestStep("r1", "settling")])

    monkeypatch.setattr("rest.routers.internal.trace_deletions.tick", fake_tick)
    return SimpleNamespace(calls=calls, ch=ch)


class TestTickRoute:
    def test_ticks_with_the_full_client_and_reports_each_request(self, secret, route):
        resp = TestClient(app).post(TICK_URL, headers={"X-Internal-Secret": secret})

        assert resp.status_code == 200
        assert resp.json() == {"locked": True, "requests": [{"id": "r1", "step": "settling"}]}
        assert route.calls == [route.ch]

    @pytest.mark.parametrize("headers", [{}, {"X-Internal-Secret": "wrong"}])
    def test_rejects_a_caller_without_the_secret(self, secret, route, headers):
        resp = TestClient(app).post(TICK_URL, headers=headers)

        assert resp.status_code == 403
        assert route.calls == []
