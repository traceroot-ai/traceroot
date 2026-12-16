"""Repair evidence and its sweep against the migrated Postgres schema, with an
in-memory object store.

Runs only when ``REPAIR_EVIDENCE_TEST_DATABASE_URL`` points at a disposable database
that ``prisma migrate deploy`` has set up; CI does that in the agent trace contract
job. Every row it writes belongs to workspaces created here and deleted afterwards.
"""

from __future__ import annotations

import json
import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path

import psycopg2
import pytest

from rest.services.repair_evidence import (
    RepairEvidenceError,
    RepairEvidenceStore,
    read_evidence,
    utc_now,
    write_evidence,
)
from rest.services.repair_evidence_sweep import sweep
from tests.fixtures.repair_evidence import FakeS3

PARITY = json.loads(
    (
        Path(__file__).parents[2]
        / "frontend/packages/core/src/repair-attempts/__tests__/retention-parity.json"
    ).read_text()
)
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


def _attempt_row(seed, attempt: str) -> tuple:
    with seed.conn.cursor() as cur:
        cur.execute(
            "SELECT state, state_reason, row_version, evidence_expired_at IS NOT NULL "
            "FROM repair_attempts WHERE id = %s",
            (attempt,),
        )
        return cur.fetchone()


def _receipts_expired(seed, attempt: str) -> list[bool]:
    with seed.conn.cursor() as cur:
        cur.execute(
            "SELECT expired_at IS NOT NULL FROM repair_receipts WHERE attempt_id = %s ORDER BY kind",
            (attempt,),
        )
        return [row[0] for row in cur.fetchall()]


@pytest.mark.parametrize(
    ("ttl", "kept_days"),
    [(7, 7), (20, 20), (None, 90), (120, 90), (0, 90)],
)
def test_sweep_expires_at_the_shorter_of_90_days_and_the_raw_project_ttl(
    seed, store, ttl, kept_days
):
    s3 = FakeS3()
    now = utc_now()
    project = seed.project(seed.workspace(), ttl=ttl)
    young = seed.attempt(project, changed=now - timedelta(days=kept_days - 1))
    old = seed.attempt(project, changed=now - timedelta(days=kept_days, minutes=1))
    for attempt in (young, old):
        # Written while still fresh; the clock then moves past the young one's age.
        write_evidence(
            store,
            s3,
            project,
            attempt,
            "baseline_run",
            b"{}",
            None,
            now - timedelta(days=kept_days + 5),
        )

    sweep(store, s3, now)

    assert [key for key in s3.objects if project in key] == [
        f"repair-evidence/{project}/{young}/baseline_run"
    ]
    assert _receipts_expired(seed, young) == [False]
    assert _receipts_expired(seed, old) == [True]
    assert _attempt_row(seed, old) == ("expired", "evidence_expired", 1, True)
    assert _attempt_row(seed, young) == ("pending", None, 0, False)


def test_sweep_keeps_the_outcome_of_a_finished_attempt(seed, store):
    s3 = FakeS3()
    now = utc_now()
    project = seed.project(seed.workspace())
    published = seed.attempt(project, state="published", changed=now - timedelta(days=91))
    sweep(store, s3, now)
    assert _attempt_row(seed, published) == ("published", None, 1, True)


def test_sweep_keeps_a_running_attempt_running(seed, store):
    # A running stage's lease decides what happens to it; the sweep only records
    # that its evidence is gone, which also makes its holder's row version stale.
    s3 = FakeS3()
    now = utc_now()
    project = seed.project(seed.workspace())
    running = seed.attempt(project, state="reproducing", changed=now - timedelta(days=91))
    lease_expires = now + timedelta(minutes=10)
    with seed.conn.cursor() as cur:
        cur.execute(
            "UPDATE repair_attempts SET lease_owner = 'worker-a', lease_expires_at = %s "
            "WHERE id = %s",
            (lease_expires, running),
        )
    seed.conn.commit()
    write_evidence(store, s3, project, running, "setup_output", b"out", 0, now - timedelta(days=95))

    sweep(store, s3, now)

    assert _attempt_row(seed, running) == ("reproducing", None, 1, True)
    with seed.conn.cursor() as cur:
        cur.execute(
            "SELECT lease_owner, lease_expires_at FROM repair_attempts WHERE id = %s", (running,)
        )
        assert cur.fetchone() == ("worker-a", lease_expires)
    assert [key for key in s3.objects if running in key] == []
    assert _receipts_expired(seed, running) == [True]


def test_sweep_expires_free_plan_evidence_while_billing_is_on(seed, store, monkeypatch):
    # The trace TTL sweep leaves Free projects alone while billing is on; repair
    # evidence holds payloads copied from traces and is swept on every plan.
    monkeypatch.setenv("ENABLE_BILLING", "true")
    s3 = FakeS3()
    now = utc_now()
    workspace = seed.workspace()
    with seed.conn.cursor() as cur:
        cur.execute("UPDATE workspaces SET billing_plan = 'free' WHERE id = %s", (workspace,))
    seed.conn.commit()
    project = seed.project(workspace, ttl=7)
    attempt = seed.attempt(project, changed=now - timedelta(days=8))
    write_evidence(
        store, s3, project, attempt, "baseline_run", b"{}", None, now - timedelta(days=9)
    )

    sweep(store, s3, now)

    assert [key for key in s3.objects if project in key] == []
    assert _attempt_row(seed, attempt) == ("expired", "evidence_expired", 1, True)


def test_soft_deleted_project_evidence_is_swept_at_the_next_run(seed, store):
    s3 = FakeS3()
    project = seed.project(seed.workspace())
    attempt = seed.attempt(project)
    write_evidence(store, s3, project, attempt, "original_case", b"{}\n", None, utc_now())
    seed.soft_delete(project)
    sweep(store, s3, utc_now())
    assert [key for key in s3.objects if project in key] == []
    assert _receipts_expired(seed, attempt) == [True]


def test_workspace_hard_delete_leaves_no_objects_after_the_next_sweep(seed, store):
    s3 = FakeS3()
    workspace = seed.workspace()
    project = seed.project(workspace)
    attempt = seed.attempt(project)
    for kind in ("original_case", "baseline_run", "baseline_cases"):
        write_evidence(store, s3, project, attempt, kind, b"{}", None, utc_now())
    with seed.conn.cursor() as cur:
        cur.execute("DELETE FROM workspaces WHERE id = %s", (workspace,))
        cur.execute("SELECT count(*) FROM repair_attempts WHERE project_id = %s", (project,))
        assert cur.fetchone()[0] == 0
    seed.conn.commit()
    assert len([key for key in s3.objects if project in key]) == 3

    report = sweep(store, s3, utc_now())

    assert [key for key in s3.objects if project in key] == []
    assert report.orphan_objects >= 3


def test_no_payload_remains_in_repair_rows_after_the_sweep(seed, store):
    s3 = FakeS3()
    now = utc_now()
    project = seed.project(seed.workspace(), ttl=3)
    attempt = seed.attempt(project, changed=now - timedelta(days=4))
    payload = f'{{"case":"{PAYLOAD_MARKER}","token":"{SECRET_MARKER}"}}\n'.encode()
    write_evidence(
        store, s3, project, attempt, "reproduction_output", payload, 1, now - timedelta(days=4)
    )
    assert PAYLOAD_MARKER not in seed.repair_rows_text([project])

    sweep(store, s3, now)

    rows = seed.repair_rows_text([project])
    assert attempt in rows  # the payload-free receipt stays
    assert PAYLOAD_MARKER not in rows
    assert SECRET_MARKER not in rows
    assert [key for key in s3.objects if project in key] == []
    assert _receipts_expired(seed, attempt) == [True]


def test_a_write_that_raced_the_expiry_is_removed_by_the_next_sweep(seed, store):
    s3 = FakeS3()
    project = seed.project(seed.workspace())
    attempt = seed.attempt(project, changed=utc_now() - timedelta(days=91))
    sweep(store, s3, utc_now())
    # The object and its receipt land after the sweep deleted the prefix and marked
    # the attempt.
    key = f"repair-evidence/{project}/{attempt}/gate_output"
    s3.objects[key] = (b"late", "x")
    with seed.conn.cursor() as cur:
        cur.execute(
            "INSERT INTO repair_receipts (id, attempt_id, kind, sha256, size_bytes, "
            "content_type, object_key, exit_code) VALUES (%s, %s, 'gate_output', %s, 4, "
            "'application/octet-stream', %s, 18)",
            (uuid.uuid4().hex, attempt, "a" * 64, key),
        )
    seed.conn.commit()
    sweep(store, s3, utc_now())
    assert [key for key in s3.objects if project in key] == []
    assert _receipts_expired(seed, attempt) == [True]


def test_receipts_are_marked_only_for_the_attempt_in_the_named_project(seed, store):
    workspace = seed.workspace()
    project, other = seed.project(workspace), seed.project(workspace)
    attempt = seed.attempt(project)
    write_evidence(store, FakeS3(), project, attempt, "original_case", b"{}", None, utc_now())
    assert store.mark_receipts_expired([(other, attempt)], utc_now()) == 0
    assert _receipts_expired(seed, attempt) == [False]
    assert store.mark_receipts_expired([(other, attempt), (project, attempt)], utc_now()) == 1
    assert _receipts_expired(seed, attempt) == [True]


def _utc(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(UTC).replace(tzinfo=None)


@pytest.mark.parametrize("vector", PARITY["expiryVectors"])
def test_the_sweep_finds_evidence_due_at_the_same_instant_as_the_web_app(seed, store, vector):
    # The shared vector the web app's repairEvidenceExpiresAt and the evidence
    # routes' evidence_expires_at are also tested against.
    project = seed.project(seed.workspace(), ttl=vector["traceTtlDays"])
    attempt = seed.attempt(
        project,
        changed=_utc(vector["lastStateChangeAt"]),
        trace_start=_utc(vector["sourceTraceStartTime"]),
    )
    expires = _utc(vector["expiresAt"])

    def due(now: datetime) -> bool:
        return (project, attempt) in store.due_attempts(now, 10_000)

    assert not due(expires - timedelta(microseconds=1))
    assert due(expires)


def test_a_soft_deleted_project_is_swept_before_older_expired_evidence(seed, store):
    now = utc_now()
    old = seed.attempt(seed.project(seed.workspace()), changed=now - timedelta(days=400))
    soft_project = seed.project(seed.workspace())
    soft = seed.attempt(soft_project, changed=now)
    seed.soft_delete(soft_project)
    due = [attempt for _, attempt in store.due_attempts(now, 10_000)]
    assert due.index(soft) < due.index(old)
    assert soft not in [attempt for _, attempt in store.due_attempts(now, 10_000, skip=[soft])]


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
