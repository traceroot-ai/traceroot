"""The ingest route keeps the event loop free and queues without waiting on results.

Its blocking steps (the gzip check, the S3 bucket check and upload, the enqueue)
run in threads, so one slow call can't stall every other request on the worker
(#1492). The enqueue skips Celery's result subscription, which nothing reads and
which alone retried for about 20 seconds against a Redis that was down (#2870).
"""

import asyncio
import gzip
import threading
from unittest.mock import MagicMock, call

import httpx
import pytest
from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

from rest.main import app
from rest.routers.public.traces import AuthResult, authenticate_api_key
from worker.celery_app import app as celery_app

INGEST_URL = "/api/v1/public/traces"
PROTOBUF = {"Content-Type": "application/x-protobuf"}
GZIP_PROTOBUF = {**PROTOBUF, "Content-Encoding": "gzip"}


@pytest.fixture()
def route(monkeypatch):
    """The ingest route with auth stubbed, and S3 and Celery mocked."""
    app.dependency_overrides[authenticate_api_key] = lambda: AuthResult(
        project_id="test-project",
        workspace_id="test-workspace",
        billing_plan="pro",
        ingestion_blocked=False,
    )
    s3, task = MagicMock(), MagicMock()
    monkeypatch.setattr("rest.routers.public.traces.get_s3_service", lambda: s3)
    monkeypatch.setattr("rest.routers.public.traces.process_s3_traces", task)
    yield s3, task
    app.dependency_overrides.pop(authenticate_api_key, None)


class TestEventLoopStaysFree:
    @pytest.mark.parametrize(
        "step", ["gzip_check", "ensure_bucket_exists", "upload_bytes", "enqueue"]
    )
    async def test_other_requests_are_served_while_a_step_waits(self, route, monkeypatch, step):
        s3, task = route
        entered, release = threading.Event(), threading.Event()

        def wait_for_release(*args, **kwargs):
            entered.set()
            # Run on the event loop, this wait holds it: /health can't answer, and
            # the step gives up so the ingest request fails instead of hanging.
            if not release.wait(2):
                raise RuntimeError(f"{step} held the event loop")

        if step == "gzip_check":

            def slow_gunzip(data, max_bytes):
                wait_for_release()
                yield b""

            monkeypatch.setattr("rest.routers.public.traces.iter_gunzip", slow_gunzip)
        elif step == "enqueue":
            task.apply_async.side_effect = wait_for_release
        else:
            getattr(s3, step).side_effect = wait_for_release

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            ingest = asyncio.create_task(
                client.post(INGEST_URL, content=gzip.compress(b"x"), headers=GZIP_PROTOBUF)
            )
            for _ in range(300):
                if entered.is_set():
                    break
                await asyncio.sleep(0.01)
            assert entered.is_set(), f"{step} was never reached"

            health = await asyncio.wait_for(client.get("/health"), timeout=1)
            assert health.status_code == 200
            assert not release.is_set()

            release.set()
            response = await ingest

        assert response.status_code == 200, response.text


class TestEnqueue:
    @pytest.fixture()
    def celery_calls(self, monkeypatch):
        """Record the result subscription and the publish, without any broker I/O."""
        subscribed, sent = [], []
        # app.backend is per thread, so patch its class: an instance patch on this
        # thread would miss a call made from the thread that runs the enqueue.
        monkeypatch.setattr(
            type(celery_app.backend),
            "on_task_call",
            lambda self, producer, task_id: subscribed.append(task_id),
        )
        monkeypatch.setattr(
            celery_app.amqp,
            "send_task_message",
            lambda producer, name, message, **options: sent.append((name, message)),
        )
        return subscribed, sent

    def test_task_is_sent_without_subscribing_to_its_result(self, route, celery_calls, monkeypatch):
        from worker.ingest_tasks import process_s3_traces

        monkeypatch.setattr("rest.routers.public.traces.process_s3_traces", process_s3_traces)
        subscribed, sent = celery_calls

        response = TestClient(app).post(INGEST_URL, content=b"x", headers=PROTOBUF)

        assert response.status_code == 200, response.text
        assert subscribed == []
        assert len(sent) == 1
        name, message = sent[0]
        assert name == process_s3_traces.name
        assert message.headers["ignore_result"] is True
        _args, kwargs, _embed = message.body
        assert kwargs["s3_key"] == response.json()["file_key"]
        assert kwargs["project_id"] == "test-project"
        assert "received_at" in kwargs

    def test_route_passes_ignore_result(self, route):
        _, task = route

        TestClient(app).post(INGEST_URL, content=b"x", headers=PROTOBUF)

        task.apply_async.assert_called_once()
        assert task.apply_async.call_args.kwargs["ignore_result"] is True
        assert set(task.apply_async.call_args.kwargs["kwargs"]) == {
            "s3_key",
            "project_id",
            "received_at",
        }


def _client_error(code: str, status: int, operation: str = "PutObject") -> ClientError:
    return ClientError(
        {
            "Error": {"Code": code, "Message": code},
            "ResponseMetadata": {"HTTPStatusCode": status},
        },
        operation,
    )


# S3 and MinIO name the missing bucket; a store or proxy that answers with a bare
# 404 and no error body parses as code "404".
MISSING_BUCKET = [
    pytest.param(("NoSuchBucket", 404), id="NoSuchBucket"),
    pytest.param(("404", 404), id="bare-404"),
]


class TestStagingWhenTheBucketWentMissing:
    @pytest.mark.parametrize("error", MISSING_BUCKET)
    def test_bucket_is_checked_again_and_the_upload_retried_once(self, route, error):
        s3, task = route
        s3.upload_bytes.side_effect = [_client_error(*error), None]

        response = TestClient(app).post(INGEST_URL, content=b"x", headers=PROTOBUF)

        assert response.status_code == 200, response.text
        assert s3.ensure_bucket_exists.call_args_list == [call(), call(recheck=True)]
        assert s3.upload_bytes.call_count == 2
        assert s3.upload_bytes.call_args_list[0] == s3.upload_bytes.call_args_list[1]
        task.apply_async.assert_called_once()

    @pytest.mark.parametrize("error", MISSING_BUCKET)
    def test_still_missing_after_the_recheck_is_500(self, route, error):
        s3, task = route
        s3.upload_bytes.side_effect = _client_error(*error)

        response = TestClient(app).post(INGEST_URL, content=b"x", headers=PROTOBUF)

        assert response.status_code == 500
        assert s3.upload_bytes.call_count == 2
        task.apply_async.assert_not_called()

    def test_other_upload_errors_are_not_retried(self, route):
        s3, task = route
        s3.upload_bytes.side_effect = _client_error("AccessDenied", 403)

        response = TestClient(app).post(INGEST_URL, content=b"x", headers=PROTOBUF)

        assert response.status_code == 500
        s3.ensure_bucket_exists.assert_called_once_with()
        s3.upload_bytes.assert_called_once()
        task.apply_async.assert_not_called()
