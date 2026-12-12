"""A batch whose worker process dies on every delivery is quarantined (#2989).

A process killed mid-task (OOM) gets its message requeued by
``task_reject_on_worker_lost``: no retry is counted and ``on_failure`` never runs,
so without a bound the batch is redelivered forever. A dead delivery leaves its
count behind, which these tests stand in for by seeding the count directly.
"""

import logging
from unittest.mock import MagicMock

import pytest

from shared.config import WorkerSettings, settings
from tests.fixtures.otel_payloads import make_otel_payload, make_span
from worker import delivery_guard
from worker.delivery_guard import (
    COUNT_TTL_SECONDS,
    TooManyDeliveriesError,
    begin_delivery,
    delivery_key,
    end_delivery,
)
from worker.ingest_tasks import process_s3_traces

BATCH_KEY = "events/ingest/proj-1/2026/10/29/12/batch.json"
TASK_KWARGS = {"s3_key": BATCH_KEY, "project_id": "proj-1"}
MAX = settings.worker.max_deliveries


class TestBeginDelivery:
    def test_direct_call_is_not_counted(self, delivery_redis):
        assert begin_delivery(None, 0, 3) is None
        assert delivery_redis.values == {}

    def test_counts_each_delivery_with_an_expiry(self, delivery_redis):
        key = begin_delivery("t1", 0, 3)
        assert key == delivery_key("t1", 0)
        assert delivery_redis.values[key] == 1
        assert delivery_redis.ttls[key] == COUNT_TTL_SECONDS

    def test_deliveries_up_to_the_limit_are_allowed(self, delivery_redis):
        for count in range(1, 4):
            assert begin_delivery("t1", 0, 3) == delivery_key("t1", 0)
            assert delivery_redis.values[delivery_key("t1", 0)] == count

    def test_delivery_past_the_limit_is_refused_and_cleared(self, delivery_redis):
        delivery_redis.values[delivery_key("t1", 0)] = 3
        with pytest.raises(TooManyDeliveriesError, match="4 deliveries that never finished"):
            begin_delivery("t1", 0, 3)
        assert delivery_key("t1", 0) not in delivery_redis.values

    def test_each_retry_is_counted_apart(self, delivery_redis):
        delivery_redis.values[delivery_key("t1", 0)] = 3
        assert begin_delivery("t1", 1, 3) == delivery_key("t1", 1)

    def test_unreachable_redis_processes_the_batch_uncounted(self, monkeypatch, caplog):
        broken = MagicMock()
        broken.pipeline.side_effect = ConnectionError("redis down")
        monkeypatch.setattr(delivery_guard, "_get_client", lambda: broken)
        with caplog.at_level(logging.WARNING):
            assert begin_delivery("t1", 0, 3) is None
        assert "processing it uncounted" in caplog.text


class TestEndDelivery:
    def test_clears_the_count(self, delivery_redis):
        key = begin_delivery("t1", 0, 3)
        end_delivery(key)
        assert key not in delivery_redis.values

    def test_keeps_the_deliveries_that_died(self, delivery_redis):
        key = delivery_key("t1", 0)
        delivery_redis.values[key] = 2  # two deliveries whose process died
        assert begin_delivery("t1", 0, 3) == key
        end_delivery(key)
        assert delivery_redis.values[key] == 2

    def test_an_older_copy_finishing_keeps_a_live_copy_counted(self, delivery_redis):
        """The broker restores a message whose task outlives its visibility timeout, so
        two copies can run at once; the older one finishing must not erase the newer."""
        key = delivery_key("t1", 0)
        older = begin_delivery("t1", 0, 3)
        newer = begin_delivery("t1", 0, 3)
        end_delivery(older)
        assert delivery_redis.values[key] == 1  # the newer copy is still counted
        # The newer copy dies, so the next delivery counts it: 2, not 1.
        assert begin_delivery("t1", 0, 3) == newer
        assert delivery_redis.values[key] == 2

    def test_count_that_already_expired(self, delivery_redis):
        end_delivery(delivery_key("t1", 0))
        assert delivery_redis.values == {}

    def test_none_is_a_no_op(self, monkeypatch):
        monkeypatch.setattr(delivery_guard, "_get_client", MagicMock(side_effect=AssertionError))
        end_delivery(None)

    def test_never_raises(self, monkeypatch):
        broken = MagicMock()
        broken.eval.side_effect = ConnectionError("redis down")
        monkeypatch.setattr(delivery_guard, "_get_client", lambda: broken)
        end_delivery("k")


class TestSetting:
    def test_default(self):
        assert WorkerSettings().max_deliveries == 3

    def test_from_env(self, monkeypatch):
        monkeypatch.setenv("WORKER_MAX_DELIVERIES", "5")
        assert WorkerSettings().max_deliveries == 5

    def test_a_single_delivery_is_refused(self, monkeypatch):
        """One would quarantine a batch whose worker died once for another reason."""
        monkeypatch.setenv("WORKER_MAX_DELIVERIES", "1")
        with pytest.raises(ValueError):
            WorkerSettings()


@pytest.fixture()
def s3(mock_s3):
    mock_s3.download_json.return_value = make_otel_payload([make_span("aa" * 16, "bb" * 8)])
    return mock_s3


@pytest.fixture()
def quarantine(monkeypatch):
    mock = MagicMock()
    monkeypatch.setattr("worker.ingest_quarantine.quarantine_batch", mock)
    return mock


@pytest.fixture(autouse=True)
def _no_side_effects(monkeypatch):
    monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: MagicMock())
    monkeypatch.setattr("worker.detector_tasks.enqueue_detector_runs", MagicMock())
    monkeypatch.setattr("worker.ingest_tasks.schedule_trace_activity_report", MagicMock())
    monkeypatch.setattr("worker.ingest_tasks._publish_live_spans", MagicMock())


class TestProcessS3Traces:
    def test_first_delivery_is_processed_and_leaves_no_count(self, s3, quarantine, delivery_redis):
        result = process_s3_traces.apply(kwargs=TASK_KWARGS, task_id="t1", throw=False)

        assert result.successful(), result.result
        s3.download_json.assert_called_once_with(BATCH_KEY)
        quarantine.assert_not_called()
        assert delivery_redis.values == {}

    def test_batch_whose_worker_died_once_is_processed(self, s3, quarantine, delivery_redis):
        delivery_redis.values[delivery_key("t1", 0)] = 1  # one delivery that never finished

        result = process_s3_traces.apply(kwargs=TASK_KWARGS, task_id="t1", throw=False)

        assert result.successful(), result.result
        s3.download_json.assert_called_once_with(BATCH_KEY)
        quarantine.assert_not_called()
        # This delivery took itself back; the one that died stays counted until it expires.
        assert delivery_redis.values == {delivery_key("t1", 0): 1}

    def test_batch_whose_worker_kept_dying_is_quarantined_without_being_loaded(
        self, s3, quarantine, delivery_redis
    ):
        delivery_redis.values[delivery_key("t1", 0)] = MAX  # every allowed delivery died

        result = process_s3_traces.apply(kwargs=TASK_KWARGS, task_id="t1", throw=False)

        assert result.failed()
        assert isinstance(result.result, TooManyDeliveriesError)
        # Failed for good on this attempt: no retry, the batch never loaded again,
        # and quarantined exactly once through the task's on_failure.
        s3.download_json.assert_not_called()
        quarantine.assert_called_once()
        assert quarantine.call_args.args[1] == BATCH_KEY
        assert delivery_redis.values == {}

    def test_count_is_cleared_when_an_attempt_fails(self, s3, quarantine, delivery_redis):
        s3.download_json.side_effect = OSError("S3 unavailable")

        result = process_s3_traces.apply(
            kwargs=TASK_KWARGS,
            task_id="t1",
            retries=process_s3_traces.max_retries,
            throw=False,
        )

        assert result.failed()
        quarantine.assert_called_once()
        assert delivery_redis.values == {}
