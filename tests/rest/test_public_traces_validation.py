"""Only bounded, decodable OTLP batches may enter the durable ingest buffer."""

import gzip
import logging
from unittest.mock import MagicMock
from uuid import UUID

import pytest
from fastapi.testclient import TestClient
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

from rest.main import app
from rest.routers.public.deps import AuthResult, authenticate_api_key
from shared.config import settings

URL = "/api/v1/public/traces"
HEADERS = {
    "Content-Type": "application/x-protobuf",
    "Authorization": "Bearer tr-secret-not-for-logs",
}


def batch(span_count: int = 1) -> bytes:
    """Build a real OTLP batch, with one scope and identifiable spans."""
    request = ExportTraceServiceRequest()
    scope = request.resource_spans.add().scope_spans.add()
    for i in range(span_count):
        scope.spans.add(
            name="utf8-sentinel",
            trace_id=bytes.fromhex("4bf92f3577b34da6a3ce929d0e0e4736"),
            span_id=(i + 1).to_bytes(8, "big"),
            start_time_unix_nano=1,
            end_time_unix_nano=2,
        )
    return request.SerializeToString()


@pytest.fixture()
def ingest(monkeypatch):
    auth = AuthResult("project-1", "workspace-1", "pro", False, key_id="key-1")
    app.dependency_overrides[authenticate_api_key] = lambda: auth
    s3, task = MagicMock(), MagicMock()
    monkeypatch.setattr("rest.routers.public.traces.get_s3_service", lambda: s3)
    monkeypatch.setattr("rest.routers.public.traces.process_s3_traces", task)
    yield TestClient(app), s3, task
    app.dependency_overrides.clear()


@pytest.mark.parametrize("gzipped", [False, True], ids=["protobuf", "gzip"])
@pytest.mark.parametrize(
    "body",
    [b"AB", b"\x00\x00", batch().replace(b"utf8-sentinel", b"\xff" * 13)],
    ids=["two-byte-body", "invalid-tag", "invalid-utf8"],
)
def test_invalid_batch_has_no_storage_or_queue_side_effects(ingest, body, gzipped):
    client, s3, task = ingest
    headers = {**HEADERS, **({"Content-Encoding": "gzip"} if gzipped else {})}
    response = client.post(URL, content=gzip.compress(body) if gzipped else body, headers=headers)

    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid OTLP protobuf payload"}
    s3.ensure_bucket_exists.assert_not_called()
    s3.upload_bytes.assert_not_called()
    task.delay.assert_not_called()


def test_gzip_of_twenty_mib_of_zeros_is_not_staged(ingest, monkeypatch):
    client, s3, task = ingest
    monkeypatch.setattr(settings.ingest, "max_unzipped_bytes", 32 * 1024 * 1024)
    body = gzip.compress(bytes(20 * 1024 * 1024))

    response = client.post(URL, content=body, headers={**HEADERS, "Content-Encoding": "gzip"})

    assert response.status_code == 400
    s3.upload_bytes.assert_not_called()
    task.delay.assert_not_called()


@pytest.mark.parametrize("budget", ["max_spans", "max_objects"])
def test_structural_budget_is_applied_before_parsing_and_storage(ingest, monkeypatch, budget):
    client, s3, task = ingest
    monkeypatch.setattr(settings.ingest, budget, 1)
    parser = MagicMock(side_effect=AssertionError("over-budget batch must not be parsed"))
    monkeypatch.setattr("rest.routers.public.traces.parse_otlp_protobuf", parser)

    response = client.post(URL, content=batch(2), headers=HEADERS)

    assert response.status_code == 413
    parser.assert_not_called()
    s3.upload_bytes.assert_not_called()
    task.delay.assert_not_called()


@pytest.mark.parametrize("gzipped", [False, True])
def test_receipt_is_opaque_and_stored_body_keeps_its_encoding(ingest, gzipped):
    client, s3, task = ingest
    raw = batch()
    body = gzip.compress(raw) if gzipped else raw
    headers = {**HEADERS, **({"Content-Encoding": "gzip"} if gzipped else {})}

    response = client.post(URL, content=body, headers=headers)

    assert response.status_code == 200
    receipt = response.json()["receipt_id"]
    assert UUID(receipt).version == 4
    assert response.json() == {"status": "ok", "receipt_id": receipt}
    key, staged = s3.upload_bytes.call_args.args
    assert key.startswith("events/ingest/project-1/")
    assert key.endswith(receipt + (".pb.gz" if gzipped else ".pb"))
    assert staged == body
    assert key not in response.text
    assert "project-1" not in response.text
    assert task.delay.call_args.kwargs["s3_key"] == key


def test_unknown_protobuf_fields_remain_forward_compatible(ingest):
    client, s3, _ = ingest
    body = batch() + b"\x98\x06\x01"  # unknown field 99, varint 1

    response = client.post(URL, content=body, headers=HEADERS)

    assert response.status_code == 200
    assert s3.upload_bytes.call_args.args[1] == body


@pytest.mark.parametrize(
    ("body", "encoding", "outcome"),
    [
        (b"AB", None, "Invalid ingest protobuf"),
        (b"invalid-gzip", "gzip", "Invalid ingest gzip"),
        (batch(), None, "Stored validated OTLP batch"),
    ],
)
def test_validation_outcome_identifies_key_without_logging_credential(
    ingest, caplog, body, encoding, outcome
):
    client, _, _ = ingest
    headers = {**HEADERS, **({"Content-Encoding": encoding} if encoding else {})}
    with caplog.at_level(logging.INFO, logger="rest.routers.public.traces"):
        client.post(URL, content=body, headers=headers)

    records = [r.getMessage() for r in caplog.records if outcome in r.getMessage()]
    assert len(records) == 1
    assert "project-1" in records[0]
    assert "key_id=key-1" in records[0]
    assert "tr-secret-not-for-logs" not in caplog.text


def test_storage_error_does_not_disclose_internal_location(ingest):
    client, s3, _ = ingest
    s3.upload_bytes.side_effect = RuntimeError("s3://private-bucket/events/ingest/project-1/key")

    response = client.post(URL, content=batch(), headers=HEADERS)

    assert response.status_code == 500
    assert response.json() == {"detail": "Could not store the batch"}
