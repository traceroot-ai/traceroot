"""Repair evidence against the migrated Postgres schema, with an in-memory object store.

Runs only when ``REPAIR_EVIDENCE_TEST_DATABASE_URL`` points at a disposable database
that ``prisma migrate deploy`` has set up; CI does that in the agent trace contract
job. Every row it writes belongs to workspaces created here and deleted afterwards.
"""

from __future__ import annotations

import json
import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

import psycopg2
import pytest

from rest.services.repair_evidence import (
    RepairEvidenceError,
    RepairEvidenceStore,
    read_evidence,
    utc_now,
    write_evidence,
)
from tests.fixtures.repair_evidence import FakeS3

DATABASE = os.environ.get("REPAIR_EVIDENCE_TEST_DATABASE_URL")
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not DATABASE, reason="requires a disposable, migrated Postgres database"),
]
PAYLOAD_MARKER = "CUSTOMER-PAYLOAD-7c1e"
SECRET_MARKER = "sk-live-0123456789abcdef"


class Seed:
    """Workspaces, projects and attempts written straight to the tables."""

    def __init__(self, conn) -> None:
        self.conn = conn
        self.tag = uuid.uuid4().hex[:8]
        self.workspaces: list[str] = []

    def workspace(self, plan: str = "free") -> str:
        workspace = f"ws-repair-{self.tag}-{len(self.workspaces)}"
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO workspaces (id, name, billing_plan) VALUES (%s, %s, %s)",
                (workspace, workspace, plan),
            )
        self.conn.commit()
        self.workspaces.append(workspace)
        return workspace

    def project(self, workspace: str, ttl: int | None = None) -> str:
        project = f"p-repair-{uuid.uuid4().hex[:10]}"
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO projects (id, workspace_id, name, trace_ttl_days) "
                "VALUES (%s, %s, %s, %s)",
                (project, workspace, project, ttl),
            )
        self.conn.commit()
        return project

    def attempt(
        self,
        project: str,
        state: str = "pending",
        changed: datetime | None = None,
        trace_start: datetime | None = None,
    ) -> str:
        """An attempt last changed at ``changed``, copied from a trace started at
        ``trace_start`` (by default the same instant)."""
        attempt = f"att_{uuid.uuid4().hex[:12]}"
        changed = changed or utc_now()
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO repair_attempts (id, project_id, initiator_user_id, idempotency_key, "
                "input_version, input, input_sha256, source_trace_start_time, state, "
                "last_state_change_at, create_time) "
                "VALUES (%s, %s, 'u1', %s, 1, %s, %s, %s, %s, %s, %s)",
                (
                    attempt,
                    project,
                    attempt,
                    json.dumps({"version": 1}),
                    "f" * 64,
                    trace_start or changed,
                    state,
                    changed,
                    changed,
                ),
            )
        self.conn.commit()
        return attempt

    def soft_delete(self, project: str) -> None:
        with self.conn.cursor() as cur:
            cur.execute("UPDATE projects SET delete_time = %s WHERE id = %s", (utc_now(), project))
        self.conn.commit()

    def repair_rows_text(self, projects: list[str]) -> str:
        """Every column of every repair row of these projects, as JSON text."""
        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT row_to_json(a)::text FROM repair_attempts a WHERE a.project_id = ANY(%s) "
                "UNION ALL SELECT row_to_json(r)::text FROM repair_receipts r "
                "JOIN repair_attempts a ON a.id = r.attempt_id WHERE a.project_id = ANY(%s)",
                (projects, projects),
            )
            return "\n".join(row[0] for row in cur.fetchall())

    def cleanup(self) -> None:
        self.conn.rollback()
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM workspaces WHERE id = ANY(%s)", (self.workspaces,))
        self.conn.commit()


@pytest.fixture()
def seed():
    conn = psycopg2.connect(DATABASE)
    seeded = Seed(conn)
    try:
        yield seeded
    finally:
        seeded.cleanup()
        conn.close()


@pytest.fixture()
def store() -> RepairEvidenceStore:
    return RepairEvidenceStore(DATABASE)


def test_write_then_read_back_checked(seed, store):
    s3 = FakeS3()
    project = seed.project(seed.workspace())
    attempt = seed.attempt(project)
    body = f'{{"input":"{PAYLOAD_MARKER}","key":"{SECRET_MARKER}"}}\n'.encode()

    result = write_evidence(store, s3, project, attempt, "original_case", body, None, utc_now())
    again = write_evidence(store, s3, project, attempt, "original_case", body, None, utc_now())
    assert (result.created, again.created) == (True, False)

    data, digest, content_type = read_evidence(
        store, s3, project, attempt, "original_case", result.sha256, utc_now()
    )
    assert data == body
    assert digest == result.sha256
    assert content_type == "application/x-ndjson"

    with seed.conn.cursor() as cur:
        cur.execute(
            "SELECT kind, sha256, size_bytes, object_key, exit_code, expired_at "
            "FROM repair_receipts WHERE attempt_id = %s",
            (attempt,),
        )
        assert cur.fetchall() == [
            (
                "original_case",
                result.sha256,
                len(body),
                f"repair-evidence/{project}/{attempt}/original_case",
                None,
                None,
            )
        ]
    rows = seed.repair_rows_text([project])
    assert PAYLOAD_MARKER not in rows
    assert SECRET_MARKER not in rows


def test_other_bytes_for_a_stored_kind_are_refused(seed, store):
    s3 = FakeS3()
    project = seed.project(seed.workspace())
    attempt = seed.attempt(project)
    write_evidence(store, s3, project, attempt, "gate_output", b"one", 18, utc_now())
    with pytest.raises(RepairEvidenceError) as raised:
        write_evidence(store, s3, project, attempt, "gate_output", b"two", 18, utc_now())
    assert raised.value.status == 409


def test_concurrent_identical_writes_record_one_receipt(seed, store):
    s3 = FakeS3()
    project = seed.project(seed.workspace())
    attempt = seed.attempt(project)

    def write(_):
        return write_evidence(
            store, s3, project, attempt, "reproduction_run", b"{}", None, utc_now()
        )

    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(write, range(6)))
    assert sum(r.created for r in results) == 1
    with seed.conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM repair_receipts WHERE attempt_id = %s", (attempt,))
        assert cur.fetchone()[0] == 1


def test_another_projects_attempt_is_not_found(seed, store):
    s3 = FakeS3()
    workspace = seed.workspace()
    project, other = seed.project(workspace), seed.project(workspace)
    attempt = seed.attempt(project)
    write_evidence(store, s3, project, attempt, "baseline_run", b"{}", None, utc_now())
    for call in (
        lambda: write_evidence(store, s3, other, attempt, "baseline_cases", b"", None, utc_now()),
        lambda: read_evidence(store, s3, other, attempt, "baseline_run", None, utc_now()),
    ):
        with pytest.raises(RepairEvidenceError) as raised:
            call()
        assert raised.value.status == 404


def test_soft_deleted_project_evidence_is_unreadable_at_once(seed, store):
    s3 = FakeS3()
    project = seed.project(seed.workspace())
    attempt = seed.attempt(project)
    write_evidence(store, s3, project, attempt, "baseline_run", b"{}", None, utc_now())
    seed.soft_delete(project)
    for call in (
        lambda: read_evidence(store, s3, project, attempt, "baseline_run", None, utc_now()),
        lambda: write_evidence(store, s3, project, attempt, "baseline_cases", b"", None, utc_now()),
    ):
        with pytest.raises(RepairEvidenceError) as raised:
            call()
        assert raised.value.status == 404


def test_evidence_expires_with_the_trace_it_was_copied_from(seed, store):
    # A case copied 29 days into a trace's life under a 7-day TTL: the trace's copy
    # is already past the trace's own expiry, however recent the attempt is.
    s3 = FakeS3()
    now = utc_now()
    project = seed.project(seed.workspace(), ttl=7)
    attempt = seed.attempt(project, changed=now, trace_start=now - timedelta(days=29))
    with pytest.raises(RepairEvidenceError) as raised:
        write_evidence(store, s3, project, attempt, "original_case", b"{}\n", None, now)
    assert raised.value.status == 410
    assert s3.objects == {}


def test_project_retention_below_thirty_days_expires_reads_and_writes(seed, store):
    s3 = FakeS3()
    project = seed.project(seed.workspace(), ttl=7)
    attempt = seed.attempt(project, changed=utc_now() - timedelta(days=6))
    write_evidence(store, s3, project, attempt, "baseline_run", b"{}", None, utc_now())
    later = utc_now() + timedelta(days=2)
    with pytest.raises(RepairEvidenceError) as raised:
        read_evidence(store, s3, project, attempt, "baseline_run", None, later)
    assert raised.value.status == 410
    with pytest.raises(RepairEvidenceError) as raised:
        write_evidence(store, s3, project, attempt, "baseline_cases", b"", None, later)
    assert raised.value.status == 410


@pytest.mark.parametrize("plan", ["free", "pro"])
def test_free_plan_evidence_expires_like_any_other_while_billing_is_on(
    seed, store, monkeypatch, plan
):
    # The trace TTL sweep leaves Free projects alone while billing is on; repair
    # evidence holds payloads copied from traces and expires on every plan.
    monkeypatch.setenv("ENABLE_BILLING", "true")
    s3 = FakeS3()
    project = seed.project(seed.workspace(plan=plan), ttl=7)
    attempt = seed.attempt(project, changed=utc_now() - timedelta(days=6))
    write_evidence(store, s3, project, attempt, "baseline_run", b"{}", None, utc_now())
    later = utc_now() + timedelta(days=2)
    for call in (
        lambda: read_evidence(store, s3, project, attempt, "baseline_run", None, later),
        lambda: write_evidence(store, s3, project, attempt, "baseline_cases", b"", None, later),
    ):
        with pytest.raises(RepairEvidenceError) as raised:
            call()
        assert raised.value.status == 410
