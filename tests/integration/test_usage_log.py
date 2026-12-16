"""The usage log (migration 019) against a live ClickHouse.

Every span inserted into ``spans`` must leave one row in ``usage_log``, and nothing
that later removes spans may take that row away. These tests insert through the
real materialized view, then delete in each way the product does, and check
the log is untouched.

Each test writes under its own project id, so the session-wide seed and the
other suites' rows never enter a count.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from db.clickhouse.client import ClickHouseClient

from .conftest import Gateway, _insert, _span

pytestmark = pytest.mark.integration


def _log_rows(gateway: Gateway, project: str) -> list[tuple]:
    return gateway.admin.query(
        "SELECT project_id, source, trace_id, span_id FROM usage_log "
        "WHERE project_id = {p:String} ORDER BY span_id",
        parameters={"p": project},
    ).result_rows


def _stored_spans(gateway: Gateway, project: str) -> int:
    return gateway.admin.query(
        "SELECT count() FROM spans WHERE project_id = {p:String}",
        parameters={"p": project},
    ).result_rows[0][0]


def _now() -> datetime:
    return datetime.now(UTC)


def test_each_inserted_span_is_logged_with_its_ids(gateway):
    project = "it_usage_log_insert"
    _insert(
        gateway.admin,
        "spans",
        [
            _span(project, "s1", "t1", _now()),
            _span(project, "s2", "t1", _now(), source="agent"),
        ],
    )

    assert _log_rows(gateway, project) == [
        (project, "user", "t1", "s1"),
        (project, "agent", "t1", "s2"),
    ]


def test_spans_written_by_the_ingest_client_are_logged(gateway):
    """Through the client ingest uses, with its insert settings."""
    project = "it_usage_log_client"
    ClickHouseClient(gateway.admin).insert_spans_batch(
        [
            {
                "span_id": "s1",
                "trace_id": "t1",
                "project_id": project,
                "span_start_time": _now(),
                "name": "span",
                "span_kind": "SPAN",
            }
        ]
    )

    assert _log_rows(gateway, project) == [(project, "user", "t1", "s1")]


def test_the_log_is_stamped_with_the_insert_time(gateway):
    project = "it_usage_log_clock"
    before = _now().replace(microsecond=0)
    _insert(gateway.admin, "spans", [_span(project, "s1", "t1", _now() - timedelta(days=3))])
    after = _now()

    recorded = gateway.admin.query(
        "SELECT recorded_at FROM usage_log WHERE project_id = {p:String}",
        parameters={"p": project},
    ).result_rows[0][0]
    # The span started three days ago; the log keeps when the span arrived.
    assert before - timedelta(seconds=1) <= recorded.replace(tzinfo=UTC) <= after


def test_a_span_written_twice_is_logged_twice(gateway):
    """Deduplication is the reader's job: the log keeps every arrival."""
    project = "it_usage_log_retry"
    row = _span(project, "s1", "t1", _now())
    _insert(gateway.admin, "spans", [row])
    _insert(gateway.admin, "spans", [row])

    assert len(_log_rows(gateway, project)) == 2


def test_deleting_spans_leaves_the_log_unchanged(gateway):
    """The retention sweep and delete-by-user both delete with ALTER TABLE ... DELETE."""
    project = "it_usage_log_delete"
    _insert(
        gateway.admin,
        "spans",
        [_span(project, f"s{i}", "t1", _now()) for i in range(3)],
    )
    logged = _log_rows(gateway, project)

    gateway.admin.command(
        "ALTER TABLE spans DELETE WHERE project_id = {p:String}",
        parameters={"p": project},
        settings={"mutations_sync": 2},
    )

    assert _stored_spans(gateway, project) == 0, "the delete did not remove the spans"
    assert _log_rows(gateway, project) == logged


def test_re_inserted_history_is_not_logged(gateway):
    """A rebuild keeps each row's original ch_create_time; it was logged when it first arrived."""
    project = "it_usage_log_history"
    old = _span(project, "old", "t-old", _now() - timedelta(days=40))
    old["ch_create_time"] = _now() - timedelta(days=2)
    recent = _span(project, "recent", "t-recent", _now())
    recent["ch_create_time"] = _now() - timedelta(hours=1)
    _insert(gateway.admin, "spans", [old, recent])

    gateway.admin.command(
        "INSERT INTO spans SELECT * FROM spans WHERE project_id = {p:String}",
        parameters={"p": project},
    )

    # The recent copy is logged again and left for the reader's lookback to dedupe.
    assert [row[3] for row in _log_rows(gateway, project)] == ["recent", "recent"]


def test_the_view_records_no_definer(gateway):
    """With no SQL SECURITY clause the server stores none, so no account's grants
    stand between a span insert and the log. An explicit DEFINER would have to name
    an account that differs between docker compose and the cloud."""
    statement = gateway.admin.query("SHOW CREATE TABLE usage_log_mv").result_rows[0][0]

    assert "DEFINER" not in statement
    assert "SQL SECURITY" not in statement


def test_a_failing_view_does_not_fail_the_insert_with_the_span_setting(gateway):
    """Span inserts pass materialized_views_ignore_errors so a broken usage_log_mv
    cannot stop ingest. Shown on a scratch table and view that always fail, never on
    the real ones, which other tests share."""
    admin = gateway.admin
    admin.command("CREATE TABLE it_mv_source (id String) ENGINE = MergeTree ORDER BY id")
    admin.command("CREATE TABLE it_mv_target (id String) ENGINE = MergeTree ORDER BY id")
    admin.command(
        "CREATE MATERIALIZED VIEW it_mv_failing TO it_mv_target AS "
        "SELECT id FROM it_mv_source WHERE throwIf(1, 'view failed') = 0"
    )
    try:
        with pytest.raises(Exception, match="view failed"):
            admin.insert("it_mv_source", [["without"]], column_names=["id"])

        admin.insert(
            "it_mv_source",
            [["with"]],
            column_names=["id"],
            settings={"materialized_views_ignore_errors": 1},
        )

        stored = admin.query("SELECT id FROM it_mv_source WHERE id = 'with'").result_rows
        assert stored == [("with",)]
        assert admin.query("SELECT count() FROM it_mv_target").result_rows[0][0] == 0
    finally:
        admin.command("DROP VIEW IF EXISTS it_mv_failing")
        admin.command("DROP TABLE IF EXISTS it_mv_target")
        admin.command("DROP TABLE IF EXISTS it_mv_source")
