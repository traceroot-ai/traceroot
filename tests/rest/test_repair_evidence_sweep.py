"""The repair evidence sweep with an in-memory object store and database: objects are
deleted before receipts are marked expired, a failed delete waits for the next sweep,
and the orphan pass removes only objects no live attempt owns, inside its own prefix.

The SQL runs against a real Postgres in ``tests/integration/test_repair_evidence_postgres.py``.
"""

from __future__ import annotations

from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from rest.services import repair_evidence as evidence
from rest.services import repair_evidence_sweep
from rest.services.repair_evidence import write_evidence
from rest.services.repair_evidence_sweep import sweep
from shared.config import settings
from tests.fixtures.repair_evidence import FakeS3, FakeStore

NOW = datetime(2026, 12, 10, 12, 0, 0)
SECRET = "test-internal-secret"
PROJECT = "proj-1"
ATTEMPT = "att_1"
SWEEP_URL = "/api/v1/internal/repair-evidence/sweep"


@pytest.fixture()
def store() -> FakeStore:
    fake = FakeStore()
    fake.add_attempt()
    return fake


@pytest.fixture()
def s3() -> FakeS3:
    return FakeS3()


def _write(store, s3, kind="reproduction_run", body=b"{}"):
    return write_evidence(store, s3, PROJECT, ATTEMPT, kind, body, None, NOW)


class TestExpiry:
    def test_deletes_objects_before_marking_receipts_expired(self, store, s3):
        _write(store, s3)
        _write(store, s3, kind="original_case", body=b'{"id":"c"}\n')
        store.due = [(PROJECT, ATTEMPT)]
        order: list[str] = []
        real_delete, real_mark = s3.delete_object, store.mark_evidence_expired
        s3.delete_object = lambda key: (order.append("delete"), real_delete(key))[1]
        store.mark_evidence_expired = lambda a, n: (order.append("mark"), real_mark(a, n))[1]
        report = sweep(store, s3, NOW)
        assert order == ["delete", "delete", "mark"]
        assert (report.expired_attempts, report.deleted_objects) == (1, 2)
        assert s3.objects == {}
        assert store.expired == [ATTEMPT]

    def test_a_failed_delete_leaves_the_receipts_for_the_next_sweep(self, store, s3):
        _write(store, s3)
        store.due = [(PROJECT, ATTEMPT)]
        s3.fail_delete_prefix = "repair-evidence/proj-1/"
        report = sweep(store, s3, NOW)
        assert report.failed_attempts == 1
        assert report.expired_attempts == 0
        assert store.expired == []

    def test_an_attempt_without_objects_is_still_marked(self, store, s3):
        store.due = [(PROJECT, ATTEMPT)]
        report = sweep(store, s3, NOW)
        assert (report.expired_attempts, report.deleted_objects) == (1, 0)
        assert store.expired == [ATTEMPT]

    def test_dry_run_deletes_and_marks_nothing(self, store, s3):
        _write(store, s3)
        store.due = [(PROJECT, ATTEMPT)]
        report = sweep(store, s3, NOW, dry_run=True)
        assert (report.expired_attempts, report.deleted_objects) == (1, 1)
        assert store.expired == [] and s3.deletes == []

    def test_works_off_a_backlog_in_bounded_batches(self, store, s3, monkeypatch):
        monkeypatch.setattr(repair_evidence_sweep, "EXPIRE_BATCH", 2)
        store.due = [(PROJECT, f"att_{n}") for n in range(5)]
        assert sweep(store, s3, NOW).expired_attempts == 2


class TestOrphans:
    def test_removes_objects_of_gone_projects_and_expired_attempts(self, store, s3):
        _write(store, s3)
        store.add_attempt(attempt_id="att_old", evidence_expired_at=NOW)
        store.add_attempt(project_id="proj-soft", attempt_id="att_soft")
        store.deleted_projects.add("proj-soft")
        for key in [
            "repair-evidence/proj-gone/att_9/reproduction_run",  # workspace hard-deleted
            "repair-evidence/proj-soft/att_soft/original_case",  # project soft-deleted
            "repair-evidence/proj-1/att_old/gate_output",  # a write raced the expiry
            "repair-evidence/proj-1/att_missing/gate_output",  # attempt row gone
            "repair-evidence/proj-2/att_1/gate_output",  # attempt is another project's
            "repair-evidence/proj-1/att_1/../escape",  # not in the scheme: left alone
        ]:
            s3.objects[key] = (b"x", "x")
        report = sweep(store, s3, NOW)
        assert sorted(s3.objects) == [
            "repair-evidence/proj-1/att_1/../escape",
            "repair-evidence/proj-1/att_1/reproduction_run",
        ]
        assert report.orphan_objects == 5
        assert report.unrecognized_keys == 1

    def test_dry_run_only_counts_orphans(self, store, s3):
        s3.objects["repair-evidence/proj-gone/att_9/reproduction_run"] = (b"x", "x")
        report = sweep(store, s3, NOW, dry_run=True)
        assert report.orphan_objects == 1
        assert "repair-evidence/proj-gone/att_9/reproduction_run" in s3.objects

    def test_never_touches_keys_outside_its_prefix(self, store, s3):
        s3.objects["events/ingest/proj-gone/x.pb"] = (b"x", "x")
        s3.objects["attachments/proj-gone/sha256/abc"] = (b"x", "x")
        sweep(store, s3, NOW)
        assert sorted(s3.objects) == [
            "attachments/proj-gone/sha256/abc",
            "events/ingest/proj-gone/x.pb",
        ]

    def test_stops_at_the_listing_bound(self, store, s3, monkeypatch):
        monkeypatch.setattr(repair_evidence_sweep, "MAX_LISTED_KEYS", 2)
        for n in range(4):
            s3.objects[f"repair-evidence/proj-gone/att_{n}/gate_output"] = (b"x", "x")
        report = sweep(store, s3, NOW)
        assert report.truncated is True
        assert report.orphan_objects == 2


class TestRoute:
    @pytest.fixture()
    def client(self, monkeypatch, store, s3):
        monkeypatch.setattr(settings, "internal_api_secret", SECRET)
        monkeypatch.setattr(
            "rest.routers.internal.repair_evidence.get_repair_evidence_store", lambda: store
        )
        monkeypatch.setattr("rest.routers.internal.repair_evidence.get_s3_service", lambda: s3)
        monkeypatch.setattr(evidence, "utc_now", lambda: NOW)
        return TestClient(app)

    def test_requires_the_internal_secret(self, client):
        assert client.post(SWEEP_URL, json={"dry_run": True}).status_code == 403

    def test_refuses_a_body_that_does_not_say_whether_to_delete(self, client):
        headers = {"X-Internal-Secret": SECRET}
        assert client.post(SWEEP_URL, json={}, headers=headers).status_code == 422
        assert (
            client.post(SWEEP_URL, json={"dry_run": False, "x": 1}, headers=headers).status_code
            == 422
        )
        assert client.post(SWEEP_URL, headers=headers).status_code == 422

    def test_reports_what_it_did(self, client, store, s3):
        _write(store, s3)
        store.due = [(PROJECT, ATTEMPT)]
        resp = client.post(
            SWEEP_URL, json={"dry_run": False}, headers={"X-Internal-Secret": SECRET}
        )
        assert resp.status_code == 200
        assert resp.json() == {
            "dry_run": False,
            "expired_attempts": 1,
            "deleted_objects": 1,
            "failed_attempts": 0,
            "orphan_objects": 0,
            "failed_objects": 0,
            "unrecognized_keys": 0,
            "truncated": False,
        }
