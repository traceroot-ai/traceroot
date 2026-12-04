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
    """The retention sweep deletes with ALTER TABLE ... DELETE; so will delete-by-user."""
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
    """A rebuild copies rows with their original ch_create_time; that is not new usage."""
    project = "it_usage_log_history"
    old = _span(project, "old", "t-old", _now() - timedelta(days=40))
    old["ch_create_time"] = _now() - timedelta(days=2)
    recent = _span(project, "recent", "t-recent", _now())
    recent["ch_create_time"] = _now() - timedelta(hours=1)
    _insert(gateway.admin, "spans", [old, recent])

    # The recent copy is logged again and left for the reader's lookback to dedupe.
    assert [row[3] for row in _log_rows(gateway, project)] == ["recent"]


def test_the_view_records_no_definer(gateway):
    """With no SQL SECURITY clause the server stores none, so no account's grants
    stand between a span insert and the log. An explicit DEFINER would have to name
    an account that differs between docker compose and the cloud."""
    statement = gateway.admin.query("SHOW CREATE TABLE usage_log_mv").result_rows[0][0]

    assert "DEFINER" not in statement
    assert "SQL SECURITY" not in statement
