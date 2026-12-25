"""Unit tests for public traces ingestion endpoint.

Uses FastAPI TestClient with mocked S3 and Celery.
"""

import gzip
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from limits.storage import MemoryStorage
from limits.strategies import FixedWindowRateLimiter
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
    ExportTraceServiceResponse,
)

from rest import rate_limit
from rest.main import app
from rest.routers.public.traces import AuthResult, authenticate_api_key
from shared.config import _PLAN_LIMITS_INGEST


def make_auth_result(project_id: str = "test-project") -> AuthResult:
    """Create an AuthResult for testing (paid plan, not blocked)."""
    return AuthResult(
        project_id=project_id,
        workspace_id="test-workspace",
        billing_plan="pro",
        ingestion_blocked=False,
    )


@pytest.fixture()
def client(monkeypatch):
    """TestClient with mocked auth, S3 and Celery."""
    app.dependency_overrides[authenticate_api_key] = lambda: make_auth_result()

    mock_s3 = MagicMock()
    monkeypatch.setattr("rest.routers.public.traces.get_s3_service", lambda: mock_s3)

    mock_task = MagicMock()
    monkeypatch.setattr("rest.routers.public.traces.process_s3_traces", mock_task)

    yield TestClient(app), mock_s3, mock_task


class TestIngestTraces:
    def test_valid_protobuf(self, client):
        test_client, mock_s3, mock_task = client
        response = test_client.post(
            "/api/v1/public/traces",
            content=b"fake-protobuf-bytes",
            headers={"Content-Type": "application/x-protobuf"},
        )
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "ok"
        assert "file_key" in data
        mock_s3.ensure_bucket_exists.assert_called_once()
        mock_s3.upload_bytes.assert_called_once()
        mock_task.delay.assert_called_once()

    def test_gzip_compressed(self, client):
        test_client, mock_s3, _mock_task = client

        compressed = gzip.compress(b"fake-protobuf-bytes")
        response = test_client.post(
            "/api/v1/public/traces",
            content=compressed,
            headers={"Content-Encoding": "gzip", "Content-Type": "application/x-protobuf"},
        )
        assert response.status_code == 200
        s3_key, staged = mock_s3.upload_bytes.call_args[0][:2]
        assert s3_key.endswith(".pb.gz")
        assert staged == compressed

    def test_empty_body_returns_400(self):
        app.dependency_overrides[authenticate_api_key] = lambda: make_auth_result()
        test_client = TestClient(app)
        response = test_client.post(
            "/api/v1/public/traces",
            content=b"",
            headers={"Content-Type": "application/x-protobuf"},
        )
        assert response.status_code == 400

    def test_invalid_protobuf_is_staged_for_the_worker(self, client):
        """The route no longer parses protobuf; the worker rejects a bad batch."""
        test_client, mock_s3, mock_task = client
        response = test_client.post(
            "/api/v1/public/traces",
            content=b"garbage-data",
            headers={"Content-Type": "application/x-protobuf"},
        )
        assert response.status_code == 200
        assert mock_s3.upload_bytes.call_args[0][1] == b"garbage-data"
        mock_task.delay.assert_called_once()

    def test_invalid_gzip_returns_400(self):
        app.dependency_overrides[authenticate_api_key] = lambda: make_auth_result()
        test_client = TestClient(app)
        response = test_client.post(
            "/api/v1/public/traces",
            content=b"not-gzip-data",
            headers={"Content-Encoding": "gzip", "Content-Type": "application/x-protobuf"},
        )
        assert response.status_code == 400
        assert response.json()["detail"] == "Invalid gzip payload"

    def test_s3_failure_returns_503_with_retry_after(self, client):
        """OTLP exporters resend a batch on 503 but drop it on 500."""
        test_client, mock_s3, _ = client
        mock_s3.upload_bytes.side_effect = Exception("S3 connection refused")
        response = test_client.post(
            "/api/v1/public/traces",
            content=b"fake-protobuf",
            headers={"Content-Type": "application/x-protobuf"},
        )
        assert response.status_code == 503
        assert response.headers["Retry-After"] == "5"
        # A fixed message: the storage client's error text stays in the server log.
        assert response.json() == {"detail": "Could not store the batch. Retry shortly."}

    def test_s3_failure_does_not_queue_a_task(self, client):
        test_client, mock_s3, mock_task = client
        mock_s3.upload_bytes.side_effect = Exception("S3 connection refused")
        test_client.post(
            "/api/v1/public/traces",
            content=b"fake-protobuf",
            headers={"Content-Type": "application/x-protobuf"},
        )
        mock_task.delay.assert_not_called()

    def test_s3_key_time_partitioned_format(self, client):
        test_client, mock_s3, _ = client
        test_client.post(
            "/api/v1/public/traces",
            content=b"fake-protobuf",
            headers={"Content-Type": "application/x-protobuf"},
        )
        s3_key = mock_s3.upload_bytes.call_args[0][0]
        assert s3_key.startswith("events/ingest/test-project/")
        assert s3_key.endswith(".pb")
        # Should have yyyy/mm/dd/hh structure
        parts = s3_key.split("/")
        assert len(parts) == 8  # events/ingest/proj/yyyy/mm/dd/hh/uuid.pb

    @pytest.mark.parametrize(
        ("headers", "encode"),
        [
            ({"Content-Type": "application/x-protobuf"}, lambda b: b),
            ({"Content-Encoding": "gzip", "Content-Type": "application/x-protobuf"}, gzip.compress),
        ],
        ids=["pb", "pb.gz"],
    )
    def test_s3_key_starts_with_events_ingest_and_the_project_id(self, client, headers, encode):
        test_client, mock_s3, mock_task = client
        app.dependency_overrides[authenticate_api_key] = lambda: make_auth_result("proj-42")
        response = test_client.post(
            "/api/v1/public/traces",
            content=encode(b"fake-protobuf"),
            headers=headers,
        )
        assert response.status_code == 200
        s3_key = mock_s3.upload_bytes.call_args[0][0]
        assert s3_key.startswith("events/ingest/proj-42/")
        assert response.json()["file_key"] == s3_key
        assert mock_task.delay.call_args.kwargs["s3_key"] == s3_key

    def test_celery_task_receives_correct_args(self, client):
        test_client, _mock_s3, mock_task = client
        test_client.post(
            "/api/v1/public/traces",
            content=b"fake-protobuf",
            headers={"Content-Type": "application/x-protobuf"},
        )
        kw = mock_task.delay.call_args.kwargs
        assert kw["project_id"] == "test-project"
        assert kw["s3_key"].startswith("events/ingest/test-project/")

    def test_s3_receives_the_body_as_sent(self, client):
        test_client, mock_s3, _ = client
        test_client.post(
            "/api/v1/public/traces",
            content=b"protobuf-bytes",
            headers={"Content-Type": "application/x-protobuf"},
        )
        uploaded_data = mock_s3.upload_bytes.call_args[0][1]
        assert uploaded_data == b"protobuf-bytes"


class TestContentTypeValidation:
    def test_missing_content_type_returns_415(self, client):
        test_client, _mock_s3, _ = client
        response = test_client.post("/api/v1/public/traces", content=b"fake-protobuf")
        assert response.status_code == 415
        assert response.json().get("detail") == "Content-Type must be application/x-protobuf"

    def test_invalid_content_type_returns_415(self, client):
        test_client, _mock_s3, _ = client
        response = test_client.post(
            "/api/v1/public/traces",
            content=b"fake-protobuf",
            headers={"Content-Type": "application/json"},
        )
        assert response.status_code == 415
        assert response.json().get("detail") == "Content-Type must be application/x-protobuf"

    def test_content_type_with_parameters_accepted(self, client):
        test_client, _mock_s3, _ = client
        response = test_client.post(
            "/api/v1/public/traces",
            content=b"fake-protobuf",
            headers={"Content-Type": "application/x-protobuf; charset=utf-8"},
        )
        assert response.status_code == 200


class TestOtlpTracePath:
    @pytest.mark.parametrize("compressed", [False, True])
    def test_stages_request_and_returns_otlp_response(self, client, compressed):
        test_client, mock_s3, mock_task = client
        request = ExportTraceServiceRequest()
        request.resource_spans.add().scope_spans.add().spans.add(
            trace_id=bytes.fromhex("0af7651916cd43dd8448eb211c80319c"),
            span_id=bytes.fromhex("b7ad6b7169203331"),
            name="user_prompt",
        )
        body = request.SerializeToString()
        headers = {"Content-Type": "application/x-protobuf"}
        if compressed:
            body = gzip.compress(body)
            headers["Content-Encoding"] = "gzip"

        response = test_client.post("/v1/traces", content=body, headers=headers)

        assert response.status_code == 200
        assert response.headers["content-type"] == "application/x-protobuf"
        assert (
            ExportTraceServiceResponse.FromString(response.content) == ExportTraceServiceResponse()
        )
        key = mock_task.delay.call_args.kwargs["s3_key"]
        assert key.endswith(".pb.gz" if compressed else ".pb")
        mock_s3.upload_bytes.assert_called_once_with(
            key, body, content_type="application/x-protobuf"
        )

    def test_shares_ingest_limit_with_sdk_path(self, client, monkeypatch):
        test_client, _, mock_task = client
        storage = MemoryStorage()
        monkeypatch.setattr(rate_limit.limiter, "enabled", True)
        monkeypatch.setattr(rate_limit.limiter, "_storage", storage)
        monkeypatch.setattr(rate_limit.limiter, "_limiter", FixedWindowRateLimiter(storage))
        monkeypatch.setitem(_PLAN_LIMITS_INGEST, "pro", "1/minute")
        headers = {"Content-Type": "application/x-protobuf"}

        sdk_response = test_client.post("/api/v1/public/traces", content=b"batch", headers=headers)
        assert sdk_response.status_code == 200
        response = test_client.post("/v1/traces", content=b"batch", headers=headers)
        assert response.status_code == 429
        assert "Retry-After" in response.headers
        mock_task.delay.assert_called_once()


class TestIngestNoAuth:
    """Tests without auth override — verify auth dependency is enforced."""

    @pytest.mark.parametrize("path", ["/api/v1/public/traces", "/v1/traces"])
    def test_missing_auth_header(self, path):
        """Without dependency override, missing auth header causes failure."""
        test_client = TestClient(app, raise_server_exceptions=False)
        response = test_client.post(path, content=b"data")
        assert response.status_code == 401
