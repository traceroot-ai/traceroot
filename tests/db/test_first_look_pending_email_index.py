"""Prisma sends the whole migration as one query. Multiple statements would
put the concurrent build inside a transaction, which PostgreSQL rejects.
"""

from pathlib import Path

import sqlglot
from sqlglot import exp

MIGRATION = (
    Path(__file__).resolve().parents[2]
    / "frontend/packages/core/prisma/migrations"
    / "20261229000000_first_look_pending_email/migration.sql"
)


def test_pending_email_index_builds_concurrently_in_one_statement():
    (index,) = [s for s in sqlglot.parse(MIGRATION.read_text(), read="postgres") if s]
    assert isinstance(index, exp.Create)
    assert isinstance(index.this, exp.Index)
    assert index.args["concurrently"]
    # A retry must not silently accept an invalid index left by a failed build.
    assert not index.args.get("exists")


def test_pending_email_index_matches_the_ordered_queue_scan():
    index = sqlglot.parse_one(MIGRATION.read_text(), read="postgres")
    expected = sqlglot.parse_one(
        """
        CREATE INDEX loop_runs_first_look_email_due_idx ON loop_runs
          ((COALESCE((metadata->>'firstLookEmailAttempts')::int, 0)), finished_at, id)
        WHERE trigger = 'first_look' AND status IN ('succeeded', 'quiet')
          AND metadata->>'firstLookEmail' IN ('pending', 'sending')
        """,
        read="postgres",
    )
    assert index.this == expected.this
