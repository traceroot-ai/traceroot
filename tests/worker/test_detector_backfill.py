"""Unit tests for the detector backfill enqueue path (no Redis claim, job-id dedup)."""

from unittest.mock import MagicMock

import pytest

import worker.detector_tasks as dt

PROJECT = "proj-1"
DETECTOR = "det-1"
TRACE_A = "aa" * 16
TRACE_B = "bb" * 16


def _detector(detector_id=DETECTOR, sample_rate=100, conditions=None):
    return {"id": detector_id, "sample_rate": sample_rate, "conditions": conditions or []}


@pytest.fixture()
def mock_add_job(monkeypatch):
    mock = MagicMock()
    monkeypatch.setattr(dt, "_add_bullmq_job", mock)
    return mock


def _patch(monkeypatch, detectors, summaries):
    monkeypatch.setattr(dt, "_get_active_detectors", lambda project_id: detectors)
    monkeypatch.setattr(
        dt,
        "_get_trace_summaries",
        lambda project_id, trace_ids, **kwargs: summaries,
    )


class TestEnqueueDetectorBackfill:
    def test_queues_one_job_per_eligible_trace(self, mock_add_job, monkeypatch):
        _patch(
            monkeypatch,
            [_detector()],
            {TRACE_A: {"environment": ["prod"]}, TRACE_B: {"environment": ["prod"]}},
        )

        queued = dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A, TRACE_B], batch_id="b1")

        assert queued == 2
        assert mock_add_job.call_count == 2
        job_ids = [call.args[0] for call in mock_add_job.call_args_list]
        assert job_ids == [
            f"{PROJECT}--{TRACE_A}--{DETECTOR}--backfill-b1",
            f"{PROJECT}--{TRACE_B}--{DETECTOR}--backfill-b1",
        ]
        for call in mock_add_job.call_args_list:
            payload = call.args[1]
            assert payload["projectId"] == PROJECT
            assert payload["detectorIds"] == [DETECTOR]
            assert payload["mergeExistingFinding"] is True
            assert payload["traceId"] in {TRACE_A, TRACE_B}

    def test_each_job_carries_only_the_requested_detector(self, mock_add_job, monkeypatch):
        _patch(monkeypatch, [_detector(), _detector(detector_id="det-2")], {TRACE_A: {}})

        dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A], batch_id="b1")

        assert mock_add_job.call_args.args[1]["detectorIds"] == [DETECTOR]

    def test_trace_failing_a_trigger_condition_is_skipped(self, mock_add_job, monkeypatch):
        condition = {"field": "environment", "op": "=", "value": "prod"}
        _patch(
            monkeypatch,
            [_detector(conditions=[condition])],
            {TRACE_A: {"environment": ["prod"]}, TRACE_B: {"environment": ["staging"]}},
        )

        queued = dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A, TRACE_B], batch_id="b1")

        assert queued == 1
        assert mock_add_job.call_args.args[0] == f"{PROJECT}--{TRACE_A}--{DETECTOR}--backfill-b1"

    def test_zero_sampling_queues_nothing(self, mock_add_job, monkeypatch):
        _patch(monkeypatch, [_detector(sample_rate=0)], {TRACE_A: {}, TRACE_B: {}})

        assert (
            dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A, TRACE_B], batch_id="b1") == 0
        )
        mock_add_job.assert_not_called()

    def test_evaluation_trace_is_skipped(self, mock_add_job, monkeypatch):
        _patch(monkeypatch, [_detector()], {TRACE_A: {"is_evaluation": True}})

        assert dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A], batch_id="b1") == 0
        mock_add_job.assert_not_called()

    def test_trace_without_a_summary_is_skipped(self, mock_add_job, monkeypatch):
        _patch(monkeypatch, [_detector()], {})

        assert dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A], batch_id="b1") == 0
        mock_add_job.assert_not_called()

    def test_replaying_the_same_batch_reuses_the_job_id(self, mock_add_job, monkeypatch):
        _patch(monkeypatch, [_detector()], {TRACE_A: {}})

        dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A], batch_id="b1")
        dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A], batch_id="b1")

        first, second = (call.args[0] for call in mock_add_job.call_args_list)
        assert first == second

    def test_distinct_batches_use_distinct_job_ids(self, mock_add_job, monkeypatch):
        _patch(monkeypatch, [_detector()], {TRACE_A: {}})

        dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A], batch_id="b1")
        dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A], batch_id="b2")

        first, second = (call.args[0] for call in mock_add_job.call_args_list)
        assert first != second

    def test_inactive_detector_raises(self, mock_add_job, monkeypatch):
        _patch(monkeypatch, [_detector(detector_id="det-2")], {TRACE_A: {}})

        with pytest.raises(ValueError):
            dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A], batch_id="b1")

    def test_one_enqueue_failure_does_not_abort_the_rest(self, monkeypatch):
        _patch(monkeypatch, [_detector()], {TRACE_A: {}, TRACE_B: {}})
        seen = []

        def flaky(job_id, payload):
            seen.append(job_id)
            if payload["traceId"] == TRACE_A:
                raise RuntimeError("redis down")

        monkeypatch.setattr(dt, "_add_bullmq_job", flaky)

        queued = dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A, TRACE_B], batch_id="b1")

        assert queued == 1
        assert seen == [
            f"{PROJECT}--{TRACE_A}--{DETECTOR}--backfill-b1",
            f"{PROJECT}--{TRACE_B}--{DETECTOR}--backfill-b1",
        ]

    def test_batch_id_is_required(self, mock_add_job, monkeypatch):
        _patch(monkeypatch, [_detector()], {TRACE_A: {}})

        with pytest.raises(TypeError):
            dt.enqueue_detector_backfill(PROJECT, DETECTOR, [TRACE_A])

        mock_add_job.assert_not_called()

    def test_empty_trace_list_does_not_touch_the_database(self, monkeypatch):
        called = MagicMock()
        monkeypatch.setattr(dt, "_get_active_detectors", called)

        assert dt.enqueue_detector_backfill(PROJECT, DETECTOR, [], batch_id="b1") == 0
        called.assert_not_called()
