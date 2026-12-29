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
