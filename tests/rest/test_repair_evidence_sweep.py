"""The repair evidence sweep with an in-memory object store and database.

Objects are deleted before receipts are marked expired; a failed listing or delete
leaves that attempt for the next sweep and the others go on; batches repeat until
nothing is due or time runs out; the orphan pass removes only objects no live attempt
owns, inside its own prefix, and resumes where the last sweep stopped.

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
from rest.services.repair_evidence_sweep import RedisSweepCursor, sweep
from shared.config import settings
from tests.fixtures.repair_evidence import FakeCursor, FakeS3, FakeStore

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


def _write(store, s3, kind="reproduction_run", body=b"{}", attempt=ATTEMPT):
    return write_evidence(store, s3, PROJECT, attempt, kind, body, None, NOW)


class Ticker:
    """A clock that moves ``step`` seconds each time it is read."""

    def __init__(self, step: float) -> None:
        self.now = 0.0
        self.step = step

    def __call__(self) -> float:
        self.now += self.step
        return self.now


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

    def test_a_failed_delete_leaves_that_attempt_for_the_next_sweep(self, store, s3):
        store.add_attempt(attempt_id="att_2")
        _write(store, s3)
        _write(store, s3, attempt="att_2")
        store.due = [(PROJECT, ATTEMPT), (PROJECT, "att_2")]
        s3.fail_delete_prefix = "repair-evidence/proj-1/att_1/"
        report = sweep(store, s3, NOW)
        assert (report.failed_attempts, report.expired_attempts) == (1, 1)
        assert store.expired == ["att_2"]

    def test_a_failed_listing_skips_only_that_attempt(self, store, s3):
        # One failed listing must not stop the sweep, its orphan pass included.
        store.add_attempt(attempt_id="att_2")
        _write(store, s3)
        _write(store, s3, attempt="att_2")
        s3.objects["repair-evidence/proj-gone/att_9/gate_output"] = (b"x", "x")
        store.due = [(PROJECT, ATTEMPT), (PROJECT, "att_2")]
        s3.fail_list_prefix = "repair-evidence/proj-1/att_1/"
        report = sweep(store, s3, NOW)
        assert (report.failed_attempts, report.expired_attempts) == (1, 1)
        assert store.expired == ["att_2"]
        assert report.orphan_objects == 1
        assert "repair-evidence/proj-gone/att_9/gate_output" not in s3.objects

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

    def test_works_off_a_backlog_in_one_sweep(self, store, s3, monkeypatch):
        monkeypatch.setattr(repair_evidence_sweep, "EXPIRE_BATCH", 2)
        store.due = [(PROJECT, f"att_{n}") for n in range(5)]
        report = sweep(store, s3, NOW)
        assert report.expired_attempts == 5
        assert report.expiry_incomplete is False

    def test_stops_when_the_time_budget_is_spent(self, store, s3, monkeypatch):
        monkeypatch.setattr(repair_evidence_sweep, "EXPIRY_BUDGET_SECONDS", 3.5)
        store.due = [(PROJECT, f"att_{n}") for n in range(10)]
        report = sweep(store, s3, NOW, clock=Ticker(1.0))
        assert report.expiry_incomplete is True
        assert 0 < report.expired_attempts < 10

    def test_an_attempt_another_sweep_marked_is_not_counted_twice(self, store, s3):
        store.due = [(PROJECT, ATTEMPT)]
        store.marked_elsewhere.add(ATTEMPT)
        report = sweep(store, s3, NOW)
        assert (report.expired_attempts, report.deleted_objects) == (0, 0)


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

    def test_marks_the_receipts_of_attempts_whose_objects_it_removed(self, store, s3):
        # A write that raced the expiry left a receipt saying its object is stored.
        store.add_attempt(attempt_id="att_old", evidence_expired_at=NOW)
        s3.objects["repair-evidence/proj-1/att_old/gate_output"] = (b"late", "x")
        sweep(store, s3, NOW)
        assert store.receipts_expired_for == [(PROJECT, "att_old")]

    def test_a_key_under_another_project_leaves_the_real_attempts_receipts_alone(self, store, s3):
        _write(store, s3)
        s3.objects["repair-evidence/proj-2/att_1/gate_output"] = (b"x", "x")
        sweep(store, s3, NOW)
        assert list(s3.objects) == ["repair-evidence/proj-1/att_1/reproduction_run"]
        assert store.receipts_expired_for == [("proj-2", "att_1")]

    def test_stops_soon_after_its_time_budget_however_slow_a_delete_is(self, store, s3):
        for n in range(3_000):
            s3.objects[f"repair-evidence/proj-gone/att_{n:04d}/gate_output"] = (b"x", "x")
        spent = 0.0
        real_delete = s3.delete_object

        def slow_delete(key: str) -> None:
            nonlocal spent
            spent += 0.1
            real_delete(key)

        s3.delete_object = slow_delete
        report = sweep(store, s3, NOW, cursor=FakeCursor(), clock=lambda: spent)
        assert report.orphans_incomplete is True
        # The detector service gives up on the request after 300 seconds.
        assert spent < 270

    def test_dry_run_only_counts_orphans(self, store, s3):
        s3.objects["repair-evidence/proj-gone/att_9/reproduction_run"] = (b"x", "x")
        cursor = FakeCursor("repair-evidence/proj-a/")
        report = sweep(store, s3, NOW, dry_run=True, cursor=cursor)
        assert report.orphan_objects == 1
        assert "repair-evidence/proj-gone/att_9/reproduction_run" in s3.objects
        assert store.receipts_expired_for == []
        assert cursor.value == "repair-evidence/proj-a/"

    def test_never_touches_keys_outside_its_prefix(self, store, s3):
        s3.objects["events/ingest/proj-gone/x.pb"] = (b"x", "x")
        s3.objects["attachments/proj-gone/sha256/abc"] = (b"x", "x")
        sweep(store, s3, NOW)
        assert sorted(s3.objects) == [
            "attachments/proj-gone/sha256/abc",
            "events/ingest/proj-gone/x.pb",
        ]

    def test_resumes_past_its_listing_cap_on_the_next_sweep(self, store, s3, monkeypatch):
        # Six live keys sort before the orphan; each sweep lists at most five.
        monkeypatch.setattr(repair_evidence_sweep, "MAX_LISTED_KEYS", 5)
        for n in range(6):
            store.add_attempt(attempt_id=f"att_a{n}")
            s3.objects[f"repair-evidence/proj-1/att_a{n}/gate_output"] = (b"x", "x")
        orphan = "repair-evidence/proj-zz/att_9/gate_output"
        s3.objects[orphan] = (b"x", "x")
        cursor = FakeCursor()

        first = sweep(store, s3, NOW, cursor=cursor)
        assert first.orphans_incomplete is True
        assert orphan in s3.objects
        assert cursor.value == "repair-evidence/proj-1/att_a4/gate_output"

        second = sweep(store, s3, NOW, cursor=cursor)
        assert orphan not in s3.objects
        assert second.orphans_incomplete is False
        assert cursor.value is None  # reached the end: the next sweep starts over

    def test_stops_when_the_time_budget_is_spent_and_resumes(self, store, s3, monkeypatch):
        monkeypatch.setattr(repair_evidence_sweep, "SWEEP_BUDGET_SECONDS", 3.5)
        for n in range(6):
            s3.objects[f"repair-evidence/proj-gone/att_{n}/gate_output"] = (b"x", "x")
        cursor = FakeCursor()
        report = sweep(store, s3, NOW, cursor=cursor, clock=Ticker(1.0))
        assert report.orphans_incomplete is True
        assert cursor.value is not None
        # Everything listed before stopping was settled.
        assert all(key > cursor.value for key in s3.objects)

    def test_a_failed_listing_keeps_what_it_settled(self, store, s3):
        for n in range(3):
            s3.objects[f"repair-evidence/proj-gone/att_{n}/gate_output"] = (b"x", "x")
        s3.fail_list_prefix = "repair-evidence/"
        s3.fail_list_after = 2
        cursor = FakeCursor()
        report = sweep(store, s3, NOW, cursor=cursor)
        assert (report.orphan_listing_failed, report.orphan_settle_failed) == (True, False)
        # The second attempt may have had more keys to list, so it waits.
        assert report.orphan_objects == 1
        assert cursor.value == "repair-evidence/proj-gone/att_0/gate_output"

    @pytest.fixture()
    def raced(self, store, s3) -> list[str]:
        """Three objects of one attempt on record whose evidence has expired."""
        store.add_attempt(attempt_id="att_old", evidence_expired_at=NOW)
        kinds = ["baseline_cases", "gate_output", "original_case"]
        keys = [f"repair-evidence/proj-1/att_old/{kind}" for kind in kinds]
        for key in keys:
            s3.objects[key] = (b"late", "x")
        return keys

    def test_a_delete_that_fails_in_a_full_batch_keeps_the_attempts_receipts(
        self, store, s3, raced, monkeypatch
    ):
        monkeypatch.setattr(repair_evidence_sweep, "ORPHAN_BATCH", 2)
        s3.fail_delete_prefix = raced[0]
        report = sweep(store, s3, NOW)
        assert list(s3.objects) == [raced[0]]
        assert report.failed_objects == 1
        assert store.receipts_expired_for == []

    def test_the_key_cap_never_stops_inside_an_attempt(self, store, s3, raced, monkeypatch):
        monkeypatch.setattr(repair_evidence_sweep, "MAX_LISTED_KEYS", 2)
        orphan = "repair-evidence/proj-2/att_9/gate_output"
        s3.objects[orphan] = (b"x", "x")
        cursor = FakeCursor()
        report = sweep(store, s3, NOW, cursor=cursor)
        assert report.orphans_incomplete is True
        assert list(s3.objects) == [orphan]
        assert store.receipts_expired_for == [(PROJECT, "att_old")]
        assert cursor.value == raced[-1]

    def test_an_attempt_cut_off_by_a_failed_listing_waits_whole(self, store, s3, raced):
        first = "repair-evidence/proj-0/att_1/gate_output"
        s3.objects[first] = (b"x", "x")
        s3.fail_list_prefix = "repair-evidence/"
        s3.fail_list_after = 3
        cursor = FakeCursor()
        report = sweep(store, s3, NOW, cursor=cursor)
        assert report.orphan_listing_failed is True
        assert sorted(s3.objects) == raced
        assert store.receipts_expired_for == [("proj-0", "att_1")]
        assert cursor.value == first

    def test_counts_only_the_orphans_it_deleted(self, store, s3):
        for n in range(3):
            s3.objects[f"repair-evidence/proj-gone/att_{n}/gate_output"] = (b"x", "x")
        s3.fail_delete_prefix = "repair-evidence/proj-gone/att_1/"
        report = sweep(store, s3, NOW)
        assert (report.orphan_objects, report.failed_objects) == (2, 1)
        assert list(s3.objects) == ["repair-evidence/proj-gone/att_1/gate_output"]
        # A receipt whose object stayed is not marked gone.
        assert store.receipts_expired_for == [("proj-gone", "att_0"), ("proj-gone", "att_2")]

    def test_a_database_failure_is_not_reported_as_a_listing_failure(self, store, s3, monkeypatch):
        # Two keys settle, then the database fails on the third: the next sweep
        # resumes after the second.
        monkeypatch.setattr(repair_evidence_sweep, "ORPHAN_BATCH", 2)
        for n in range(3):
            s3.objects[f"repair-evidence/proj-gone/att_{n}/gate_output"] = (b"x", "x")
        answers = [set()]

        def live_attempts(pairs):
            if not answers:
                raise RuntimeError("database is down")
            return answers.pop()

        monkeypatch.setattr(store, "live_attempts", live_attempts)
        cursor = FakeCursor()
        report = sweep(store, s3, NOW, cursor=cursor)
        assert (report.orphan_listing_failed, report.orphan_settle_failed) == (False, True)
        assert report.orphan_objects == 2
        assert list(s3.objects) == ["repair-evidence/proj-gone/att_2/gate_output"]
        assert cursor.value == "repair-evidence/proj-gone/att_1/gate_output"


class FakeRedis:
    def __init__(self, fail: bool = False) -> None:
        self.data: dict[str, tuple[str, int | None]] = {}
        self.fail = fail

    def _check(self) -> None:
        if self.fail:
            raise ConnectionError("redis is down")

    def get(self, key):
        self._check()
        return self.data.get(key, (None, None))[0]

    def set(self, key, value, ex=None):
        self._check()
        self.data[key] = (value, ex)

    def delete(self, key):
        self._check()
        self.data.pop(key, None)


class TestRedisCursor:
    def test_keeps_the_resume_key_for_a_week(self):
        redis = FakeRedis()
        cursor = RedisSweepCursor(redis)
        cursor.set("repair-evidence/p/a/gate_output")
        assert cursor.get() == "repair-evidence/p/a/gate_output"
        assert redis.data[RedisSweepCursor.KEY][1] == 7 * 24 * 3600
        cursor.clear()
        assert cursor.get() is None

    def test_ignores_a_value_outside_the_scheme(self):
        redis = FakeRedis()
        redis.data[RedisSweepCursor.KEY] = ("events/ingest/x", None)
        assert RedisSweepCursor(redis).get() is None

    def test_an_unreachable_redis_means_starting_over(self):
        cursor = RedisSweepCursor(FakeRedis(fail=True))
        assert cursor.get() is None
        cursor.set("repair-evidence/p/a/gate_output")
        cursor.clear()


class TestRoute:
    @pytest.fixture()
    def client(self, monkeypatch, store, s3):
        monkeypatch.setattr(settings, "internal_api_secret", SECRET)
        monkeypatch.setattr(
            "rest.routers.internal.repair_evidence.get_repair_evidence_store", lambda: store
        )
        monkeypatch.setattr("rest.routers.internal.repair_evidence.get_s3_service", lambda: s3)
        monkeypatch.setattr(
            "rest.routers.internal.repair_evidence.get_sweep_cursor", lambda: FakeCursor()
        )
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
            "expiry_incomplete": False,
            "orphan_objects": 0,
            "failed_objects": 0,
            "unrecognized_keys": 0,
            "orphans_incomplete": False,
            "orphan_listing_failed": False,
            "orphan_settle_failed": False,
        }
