"""Repair evidence: storage keys, write-once storage, checked reads, the internal
routes and the retention sweep, with an in-memory object store and database.

The SQL itself runs against a real Postgres in
``tests/integration/test_repair_evidence_postgres.py``.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from rest.services import repair_evidence as evidence
from rest.services.repair_evidence import (
    EVIDENCE_KINDS,
    OUTPUT_KINDS,
    SWEEP_EXPIRES_STATES,
    ReceiptRecord,
    RepairEvidenceError,
    evidence_key,
    parse_evidence_key,
    read_evidence,
    retention_days,
    write_evidence,
)
from shared.config import settings
from tests.fixtures.repair_evidence import FakeS3, FakeStore

PARITY = json.loads(
    (
        Path(__file__).parents[2]
        / "frontend/packages/core/src/repair-attempts/__tests__/retention-parity.json"
    ).read_text()
)
NOW = datetime(2026, 12, 10, 12, 0, 0)
SECRET = "test-internal-secret"
PROJECT = "proj-1"
ATTEMPT = "att_1"


@pytest.fixture()
def store() -> FakeStore:
    fake = FakeStore()
    fake.add_attempt()
    return fake


@pytest.fixture()
def s3() -> FakeS3:
    return FakeS3()


def _write(store, s3, kind="reproduction_run", body=b'{"status":"completed"}', exit_code=None):
    return write_evidence(store, s3, PROJECT, ATTEMPT, kind, body, exit_code, NOW)


class TestKeys:
    def test_key_is_built_from_validated_parts(self):
        assert evidence_key("proj-1", "att_1", "gate_output") == (
            "repair-evidence/proj-1/att_1/gate_output"
        )
        assert parse_evidence_key("repair-evidence/proj-1/att_1/gate_output") == (
            "proj-1",
            "att_1",
            "gate_output",
        )

    @pytest.mark.parametrize(
        ("project_id", "attempt_id", "kind"),
        [
            ("..", "att_1", "gate_output"),
            ("proj-1", "../other", "gate_output"),
            ("proj/1", "att_1", "gate_output"),
            ("proj-1", "att_1", "../../etc"),
            ("proj-1", "att_1", "anything"),
            ("", "att_1", "gate_output"),
            ("p" * 129, "att_1", "gate_output"),
            ("proj-1", ".hidden", "gate_output"),
        ],
    )
    def test_traversal_and_unknown_parts_are_refused(self, project_id, attempt_id, kind):
        with pytest.raises(ValueError):
            evidence_key(project_id, attempt_id, kind)

    @pytest.mark.parametrize(
        "key",
        [
            "repair-evidence/proj-1/att_1",
            "repair-evidence/proj-1/att_1/gate_output/extra",
            "repair-evidence/../att_1/gate_output",
            "events/ingest/proj-1/att_1/gate_output",
            "repair-evidence/proj-1/att_1/not_a_kind",
        ],
    )
    def test_keys_outside_the_scheme_do_not_parse(self, key):
        assert parse_evidence_key(key) is None

    def test_kinds_match_the_web_app(self):
        assert list(EVIDENCE_KINDS) == PARITY["evidenceKinds"]
        assert sorted(OUTPUT_KINDS) == sorted(PARITY["outputKinds"])
        assert list(SWEEP_EXPIRES_STATES) == PARITY["sweepExpiresStates"]


class TestRetention:
    @pytest.mark.parametrize(("ttl", "days"), PARITY["retentionDays"])
    def test_matches_the_web_app(self, ttl, days):
        assert retention_days(ttl) == days


class TestWrite:
    def test_stores_once_and_records_a_digest_only_receipt(self, store, s3):
        body = b'{"status":"completed","input":"sk-live-SECRET"}'
        result = _write(store, s3, body=body)
        assert result.created is True
        assert result.sha256 == hashlib.sha256(body).hexdigest()
        key = "repair-evidence/proj-1/att_1/reproduction_run"
        assert s3.objects[key] == (body, "application/json")
        receipt = store.receipts[(ATTEMPT, "reproduction_run")]
        assert receipt.object_key == key
        assert "SECRET" not in repr(receipt)

    def test_same_bytes_again_is_idempotent(self, store, s3):
        first = _write(store, s3)
        again = _write(store, s3)
        assert (first.created, again.created) == (True, False)
        assert again.sha256 == first.sha256

    def test_different_bytes_for_a_stored_kind_are_refused(self, store, s3):
        _write(store, s3, body=b"one")
        with pytest.raises(RepairEvidenceError) as raised:
            _write(store, s3, body=b"two")
        assert raised.value.status == 409
        assert s3.objects["repair-evidence/proj-1/att_1/reproduction_run"][0] == b"one"

    def test_an_object_without_a_receipt_is_never_overwritten(self, store, s3):
        # A crash between the put and the receipt leaves the object; a retry with
        # other bytes must not replace it.
        s3.objects["repair-evidence/proj-1/att_1/reproduction_run"] = (b"first", "x")
        with pytest.raises(RepairEvidenceError) as raised:
            _write(store, s3, body=b"second")
        assert raised.value.status == 409
        assert (ATTEMPT, "reproduction_run") not in store.receipts
        # The same bytes complete the interrupted write.
        assert _write(store, s3, body=b"first").created is True

    def test_exit_code_is_part_of_the_receipt(self, store, s3):
        result = _write(store, s3, kind="reproduction_output", body=b"raw out", exit_code=17)
        assert result.exit_code == 17
        with pytest.raises(RepairEvidenceError) as raised:
            _write(store, s3, kind="reproduction_output", body=b"raw out", exit_code=0)
        assert raised.value.status == 409

    def test_exit_code_only_on_output_kinds(self, store, s3):
        with pytest.raises(RepairEvidenceError) as raised:
            _write(store, s3, kind="candidate_diff", body=b"diff", exit_code=0)
        assert raised.value.status == 422

    def test_missing_cross_project_or_deleted_attempts_are_not_found(self, store, s3):
        with pytest.raises(RepairEvidenceError) as raised:
            write_evidence(store, s3, "proj-2", ATTEMPT, "reproduction_run", b"x", None, NOW)
        assert raised.value.status == 404
        store.deleted_projects.add(PROJECT)
        with pytest.raises(RepairEvidenceError) as raised:
            _write(store, s3)
        assert raised.value.status == 404
        assert s3.puts == []

    @pytest.mark.parametrize(
        "attempt",
        [
            {"evidence_expired_at": NOW},
            {"last_state_change_at": NOW - timedelta(days=90)},
            {"last_state_change_at": NOW - timedelta(days=8), "trace_ttl_days": 7},
        ],
    )
    def test_expired_attempts_take_no_new_evidence(self, store, s3, attempt):
        store.add_attempt(**attempt)
        with pytest.raises(RepairEvidenceError) as raised:
            _write(store, s3)
        assert raised.value.status == 410
        assert s3.puts == []


class TestRead:
    def test_returns_the_bytes_checked_against_the_receipt(self, store, s3):
        written = _write(store, s3, body=b"evidence")
        data, digest, content_type = read_evidence(
            store, s3, PROJECT, ATTEMPT, "reproduction_run", written.sha256, NOW
        )
        assert (data, digest, content_type) == (b"evidence", written.sha256, "application/json")

    def test_a_tampered_object_is_an_error(self, store, s3):
        _write(store, s3, body=b"evidence")
        s3.tamper("repair-evidence/proj-1/att_1/reproduction_run", b"evidencf")
        with pytest.raises(RepairEvidenceError) as raised:
            read_evidence(store, s3, PROJECT, ATTEMPT, "reproduction_run", None, NOW)
        assert raised.value.status == 500

    def test_a_truncated_object_is_an_error(self, store, s3):
        _write(store, s3, body=b"evidence")
        s3.tamper("repair-evidence/proj-1/att_1/reproduction_run", b"evid")
        with pytest.raises(RepairEvidenceError) as raised:
            read_evidence(store, s3, PROJECT, ATTEMPT, "reproduction_run", None, NOW)
        assert raised.value.status == 500

    def test_an_unexpected_digest_is_refused(self, store, s3):
        _write(store, s3, body=b"evidence")
        with pytest.raises(RepairEvidenceError) as raised:
            read_evidence(store, s3, PROJECT, ATTEMPT, "reproduction_run", "0" * 64, NOW)
        assert raised.value.status == 409

    def test_missing_receipt_or_object_is_not_found(self, store, s3):
        with pytest.raises(RepairEvidenceError) as raised:
            read_evidence(store, s3, PROJECT, ATTEMPT, "reproduction_run", None, NOW)
        assert raised.value.status == 404
        _write(store, s3)
        del s3.objects["repair-evidence/proj-1/att_1/reproduction_run"]
        with pytest.raises(RepairEvidenceError) as raised:
            read_evidence(store, s3, PROJECT, ATTEMPT, "reproduction_run", None, NOW)
        assert raised.value.status == 404

    def test_soft_deleted_project_is_not_found(self, store, s3):
        _write(store, s3)
        store.deleted_projects.add(PROJECT)
        with pytest.raises(RepairEvidenceError) as raised:
            read_evidence(store, s3, PROJECT, ATTEMPT, "reproduction_run", None, NOW)
        assert raised.value.status == 404

    def test_expired_evidence_is_gone(self, store, s3):
        _write(store, s3)
        store.add_attempt(last_state_change_at=NOW - timedelta(days=91))
        with pytest.raises(RepairEvidenceError) as raised:
            read_evidence(store, s3, PROJECT, ATTEMPT, "reproduction_run", None, NOW)
        assert raised.value.status == 410

    def test_a_receipt_pointing_outside_its_own_key_is_refused(self, store, s3):
        _write(store, s3)
        receipt = store.receipts[(ATTEMPT, "reproduction_run")]
        store.receipts[(ATTEMPT, "reproduction_run")] = ReceiptRecord(
            **{**receipt.__dict__, "object_key": "repair-evidence/proj-2/att_9/reproduction_run"}
        )
        with pytest.raises(RepairEvidenceError) as raised:
            read_evidence(store, s3, PROJECT, ATTEMPT, "reproduction_run", None, NOW)
        assert raised.value.status == 500


class TestRoutes:
    @pytest.fixture()
    def client(self, monkeypatch, store, s3):
        monkeypatch.setattr(settings, "internal_api_secret", SECRET)
        monkeypatch.setattr(
            "rest.routers.internal.repair_evidence.get_repair_evidence_store", lambda: store
        )
        monkeypatch.setattr("rest.routers.internal.repair_evidence.get_s3_service", lambda: s3)
        monkeypatch.setattr(evidence, "utc_now", lambda: NOW)
        return TestClient(app)

    def _url(self, project=PROJECT, attempt=ATTEMPT, kind="reproduction_output"):
        return f"/api/v1/internal/repair-evidence/{project}/{attempt}/{kind}"

    def test_requires_the_internal_secret(self, client):
        assert client.put(self._url(), content=b"x").status_code == 403
        assert client.get(self._url()).status_code == 403

    def test_write_then_read(self, client):
        headers = {"X-Internal-Secret": SECRET}
        put = client.put(self._url() + "?exit_code=1", content=b"raw output", headers=headers)
        assert put.status_code == 200, put.text
        body = put.json()
        assert body == {
            "kind": "reproduction_output",
            "sha256": hashlib.sha256(b"raw output").hexdigest(),
            "size_bytes": 10,
            "exit_code": 1,
            "created": True,
        }
        got = client.get(self._url(), params={"sha256": body["sha256"]}, headers=headers)
        assert got.status_code == 200
        assert got.content == b"raw output"
        assert got.headers["x-evidence-sha256"] == body["sha256"]
        assert got.headers["cache-control"] == "no-store"
        assert got.headers["content-type"].startswith("application/octet-stream")

    def test_caller_content_type_is_ignored(self, client, s3):
        headers = {"X-Internal-Secret": SECRET, "Content-Type": "text/html"}
        client.put(self._url(kind="reproduction_run"), content=b"{}", headers=headers)
        assert s3.objects[f"repair-evidence/{PROJECT}/{ATTEMPT}/reproduction_run"][1] == (
            "application/json"
        )

    @pytest.mark.parametrize(
        "path",
        [
            "/api/v1/internal/repair-evidence/%2e%2e/att_1/reproduction_run",
            "/api/v1/internal/repair-evidence/proj-1/%2E%2E/reproduction_run",
            "/api/v1/internal/repair-evidence/proj-1/att_1/not_a_kind",
            "/api/v1/internal/repair-evidence/proj-1/att%2F1/reproduction_run",
            "/api/v1/internal/repair-evidence/proj-1/att_1/reproduction_run%2F..",
        ],
    )
    def test_refuses_paths_outside_the_key_scheme(self, client, s3, path):
        resp = client.put(path, content=b"x", headers={"X-Internal-Secret": SECRET})
        assert resp.status_code in (404, 422)
        assert s3.puts == []

    def test_refuses_an_exit_code_on_a_non_output_kind(self, client, s3):
        resp = client.put(
            self._url(kind="candidate_diff") + "?exit_code=0",
            content=b"diff",
            headers={"X-Internal-Secret": SECRET},
        )
        assert resp.status_code == 422
        assert s3.puts == []

    def test_refuses_an_oversized_body(self, client, monkeypatch, s3):
        monkeypatch.setattr(evidence, "MAX_EVIDENCE_BYTES", 8)
        resp = client.put(self._url(), content=b"123456789", headers={"X-Internal-Secret": SECRET})
        assert resp.status_code == 413
        assert s3.puts == []

    def test_refuses_a_malformed_expected_digest(self, client):
        resp = client.get(
            self._url(), params={"sha256": "XYZ"}, headers={"X-Internal-Secret": SECRET}
        )
        assert resp.status_code == 422


def test_utc_now_is_naive_utc():
    now = evidence.utc_now()
    assert now.tzinfo is None
    assert abs(now - datetime.now(UTC).replace(tzinfo=None)) < timedelta(seconds=5)
