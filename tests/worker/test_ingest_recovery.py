"""MinIO-based recovery for batches whose Celery fast-path enqueue was lost."""

from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest

from worker import ingest_tasks
from worker.ingest_tasks import INGEST_RECOVERY_GRACE, recover_orphaned_ingest_batches


@pytest.fixture(autouse=True)
def empty_queue(monkeypatch):
    monkeypatch.setattr(ingest_tasks, "get_ingest_queue_depth", lambda: 0)


def _object(key: str, age: timedelta):
    return {"Key": key, "LastModified": datetime.now(UTC) - age}


def test_recovery_enqueues_old_objects_with_metadata_and_stable_ids(monkeypatch):
    service = MagicMock()
    key = "events/ingest/project-1/2026/12/08/12/batch.pb.gz"
    service.list_objects_page.return_value = {"Contents": [_object(key, INGEST_RECOVERY_GRACE * 2)]}
    service.object_metadata.return_value = {"received-at": "2026-12-08T12:00:00+00:00"}
    enqueue = MagicMock()
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: service)
    monkeypatch.setattr(ingest_tasks.process_s3_traces, "apply_async", enqueue)

    result = recover_orphaned_ingest_batches.run()

    assert result == {"queued": 1, "skipped": 0, "truncated": False, "backpressured": False}
    kwargs = enqueue.call_args.kwargs
    assert kwargs["kwargs"] == {
        "s3_key": key,
        "project_id": "project-1",
        "received_at": "2026-12-08T12:00:00+00:00",
    }
    assert kwargs["task_id"].startswith("ingest-recovery-")


def test_recovery_skips_fresh_and_malformed_objects(monkeypatch):
    service = MagicMock()
    service.list_objects_page.return_value = {
        "Contents": [
            _object("events/ingest/p/2026/new.pb", INGEST_RECOVERY_GRACE / 2),
            _object("events/ingest/", INGEST_RECOVERY_GRACE * 2),
            _object("events/ingest//2026/12/bad.pb", INGEST_RECOVERY_GRACE * 2),
        ]
    }
    enqueue = MagicMock()
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: service)
    monkeypatch.setattr(ingest_tasks.process_s3_traces, "apply_async", enqueue)

    result = recover_orphaned_ingest_batches.run()

    assert result["queued"] == 0
    assert result["skipped"] == 3
    enqueue.assert_not_called()
    service.object_metadata.assert_not_called()


def test_recovery_retries_enqueue_failure_on_a_later_sweep(monkeypatch):
    service = MagicMock()
    key = "events/ingest/project-1/2026/12/08/12/batch.pb"
    service.list_objects_page.return_value = {"Contents": [_object(key, INGEST_RECOVERY_GRACE * 2)]}
    service.object_metadata.return_value = {}
    enqueue = MagicMock(side_effect=[ConnectionError("Redis down"), None])
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: service)
    monkeypatch.setattr(ingest_tasks.process_s3_traces, "apply_async", enqueue)

    first = recover_orphaned_ingest_batches.run()
    second = recover_orphaned_ingest_batches.run()

    assert first["queued"] == 0
    assert second["queued"] == 1
    assert enqueue.call_args.kwargs["kwargs"]["received_at"] is None
    assert (
        enqueue.call_args_list[0].kwargs["task_id"] == enqueue.call_args_list[1].kwargs["task_id"]
    )


def test_recovery_caps_each_sweep_to_one_s3_page(monkeypatch):
    service = MagicMock()
    service.list_objects_page.return_value = {
        "Contents": [],
        "IsTruncated": True,
        "NextContinuationToken": "next",
    }
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: service)
    monkeypatch.setattr(ingest_tasks, "INGEST_RECOVERY_MAX_PAGES", 2)

    result = recover_orphaned_ingest_batches.run()

    assert service.list_objects_page.call_args_list[0].args == ("events/ingest/", None)
    assert service.list_objects_page.call_args_list[1].args == ("events/ingest/", "next")
    assert result == {
        "queued": 0,
        "skipped": 0,
        "truncated": True,
        "backpressured": False,
    }


def test_recovery_defers_when_queue_is_full(monkeypatch):
    service = MagicMock()
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: service)
    monkeypatch.setattr(ingest_tasks, "get_ingest_queue_depth", lambda: 1_000)
    enqueue = MagicMock()
    monkeypatch.setattr(ingest_tasks.process_s3_traces, "apply_async", enqueue)

    result = recover_orphaned_ingest_batches.run()

    assert result["backpressured"] is True
    assert result["queued"] == 0
    service.list_objects_page.assert_not_called()
    enqueue.assert_not_called()


def test_recovery_defers_when_queue_depth_is_unavailable(monkeypatch):
    service = MagicMock()
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: service)
    monkeypatch.setattr(
        ingest_tasks,
        "get_ingest_queue_depth",
        MagicMock(side_effect=ConnectionError("Redis down")),
    )

    result = recover_orphaned_ingest_batches.run()

    assert result["backpressured"] is True
    service.list_objects_page.assert_not_called()


def test_recovery_fills_only_remaining_queue_slots(monkeypatch):
    service = MagicMock()
    keys = [f"events/ingest/p/2026/12/08/12/{i}.pb" for i in range(3)]
    service.list_objects_page.return_value = {
        "Contents": [_object(key, INGEST_RECOVERY_GRACE * 2) for key in keys]
    }
    service.object_metadata.return_value = {"received-at": "2026-12-08T12:00:00+00:00"}
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: service)
    monkeypatch.setattr(ingest_tasks, "get_ingest_queue_depth", lambda: 998)
    enqueue = MagicMock()
    monkeypatch.setattr(ingest_tasks.process_s3_traces, "apply_async", enqueue)

    result = recover_orphaned_ingest_batches.run()

    assert result["queued"] == 2
    assert result["truncated"] is True
    assert result["backpressured"] is True
    assert enqueue.call_count == 2


def test_redelivery_after_archive_is_an_idempotent_noop(monkeypatch):
    class ArchivedBatch:
        def processed_key_for(self, key):
            return "events/processed/" + key.removeprefix("events/ingest/")

        def object_exists(self, key):
            return key.startswith(("events/ingest/", "events/processed/"))

    monkeypatch.setattr("rest.services.s3.get_s3_service", ArchivedBatch)
    result = ingest_tasks.process_s3_traces.run(
        s3_key="events/ingest/p/2026/12/08/12/a.pb",
        project_id="p",
    )
    assert result == {
        "s3_key": "events/ingest/p/2026/12/08/12/a.pb",
        "project_id": "p",
        "already_processed": True,
    }
