"""Open and read requests to delete one user's trace data.

``request_deletion`` records a request and ``get_deletion`` reports its progress. The
deletion itself runs in the background (``rest/services/trace_deletion.py``).
"""

import hashlib
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

import psycopg2

from shared.config import settings


@dataclass(frozen=True)
class DeletionView:
    id: str
    status: str
    requested_at: datetime
    completed_at: datetime | None
    traces: int | None


_VIEW_COLUMNS = "id, status, requested_at, completed_at, trace_count"


def _utc(value: datetime) -> datetime:
    """Timezone-aware UTC; a naive value from a Postgres ``timestamp`` is taken to be UTC."""
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _view(row) -> DeletionView:
    id_, status, requested_at, completed_at, traces = row
    return DeletionView(
        id=id_,
        status=status,
        requested_at=_utc(requested_at),
        completed_at=_utc(completed_at) if completed_at else None,
        traces=traces,
    )


_INSERT = (
    "INSERT INTO trace_deletions (id, project_id, workspace_id, user_id, "
    "user_id_sha256, status, requested_at, update_time) "
    "VALUES (%s, %s, %s, %s, %s, 'pending', "
    "now() AT TIME ZONE 'utc', now() AT TIME ZONE 'utc') "
    "ON CONFLICT (project_id, user_id_sha256) WHERE status <> 'done' DO NOTHING "
    f"RETURNING {_VIEW_COLUMNS}"
)
_SELECT_OPEN = (
    f"SELECT {_VIEW_COLUMNS} FROM trace_deletions "
    "WHERE project_id = %s AND user_id_sha256 = %s AND status <> 'done'"
)


def request_deletion(project_id: str, workspace_id: str, user_id: str) -> DeletionView:
    """Open a request to delete ``user_id``'s trace data, or return the one already open."""
    digest = hashlib.sha256(user_id.encode()).hexdigest()
    conn = psycopg2.connect(settings.database_url)
    try:
        with conn.cursor() as cur:
            # The open request can finish between a conflicting insert and the select
            # that reads it, so the insert is tried twice; the second one succeeds.
            for _ in range(2):
                cur.execute(
                    _INSERT,
                    (f"tdel_{uuid.uuid4().hex}", project_id, workspace_id, user_id, digest),
                )
                row = cur.fetchone()
                if row is None:
                    cur.execute(_SELECT_OPEN, (project_id, digest))
                    row = cur.fetchone()
                if row is not None:
                    break
            else:
                raise RuntimeError("Could not open or find a trace deletion request")
        conn.commit()
        return _view(row)
    finally:
        conn.close()


def get_deletion(project_id: str, deletion_id: str) -> DeletionView | None:
    """The request, if it belongs to ``project_id``."""
    conn = psycopg2.connect(settings.database_url)
    try:
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT {_VIEW_COLUMNS} FROM trace_deletions WHERE id = %s AND project_id = %s",
                (deletion_id, project_id),
            )
            row = cur.fetchone()
        return _view(row) if row else None
    finally:
        conn.close()
