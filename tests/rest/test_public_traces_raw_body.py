"""The ingest route stages the original request body, and the worker reads it back."""

import base64
import gzip
import json
import zlib
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from google.protobuf.json_format import MessageToDict
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)
from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue

from rest.main import app
from rest.routers.public.traces import AuthResult, authenticate_api_key
from rest.services.s3 import S3Service
from shared.config import settings
from worker.otel_transform import transform_otel_to_clickhouse
from worker.staged_batch import load_staged_batch


class TestUploadBytes:
    def test_stores_the_bytes_as_given_without_a_content_encoding(self):
        service = S3Service(bucket_name="bucket")
        client = MagicMock()
        service._client = client

        service.upload_bytes("events/ingest/p/k.pb.gz", b"\x1f\x8b body", "application/x-protobuf")

        client.put_object.assert_called_once_with(
            Bucket="bucket",
            Key="events/ingest/p/k.pb.gz",
            Body=b"\x1f\x8b body",
            ContentType="application/x-protobuf",
        )


TRACE_ID = bytes.fromhex("4bf92f3577b34da6a3ce929d0e0e4736")
ROOT_SPAN = bytes.fromhex("00f067aa0ba902b7")
CHILD_SPAN = bytes.fromhex("b7ad6b7169203331")
INGEST_URL = "/api/v1/public/traces"
PROTOBUF = {"Content-Type": "application/x-protobuf"}
GZIP_PROTOBUF = {**PROTOBUF, "Content-Encoding": "gzip"}


def _kv(key: str, **value) -> KeyValue:
    return KeyValue(key=key, value=AnyValue(**value))


def make_request() -> ExportTraceServiceRequest:
    """A two-span OTLP request with text, numbers and a non-ASCII payload."""
    req = ExportTraceServiceRequest()
    resource_spans = req.resource_spans.add()
    resource_spans.resource.attributes.append(_kv("service.name", string_value="checkout"))
    scope_spans = resource_spans.scope_spans.add()
    scope_spans.scope.name = "traceroot.manual"

    root = scope_spans.spans.add()
    root.trace_id = TRACE_ID
    root.span_id = ROOT_SPAN
    root.name = "answer question"
    root.start_time_unix_nano = 1_761_739_200_000_000_000
    root.end_time_unix_nano = 1_761_739_202_000_000_000
    root.attributes.extend(
        [
            _kv("traceroot.span.type", string_value="agent"),
            _kv("traceroot.span.input", string_value='{"q": "Grüße aus 東京"}'),
            _kv("traceroot.trace.user_id", string_value="user-1"),
            _kv("attempt", int_value=2),
            _kv("score", double_value=0.75),
        ]
    )
    child = scope_spans.spans.add()
    child.trace_id = TRACE_ID
    child.span_id = CHILD_SPAN
    child.parent_span_id = ROOT_SPAN
    child.name = "lookup"
    child.start_time_unix_nano = 1_761_739_200_500_000_000
    child.end_time_unix_nano = 1_761_739_201_000_000_000
    child.attributes.append(_kv("traceroot.span.type", string_value="tool"))
    return req


@pytest.fixture()
def ingest(monkeypatch):
    """The ingest route with auth stubbed, and S3 and Celery mocked."""
    app.dependency_overrides[authenticate_api_key] = lambda: AuthResult(
        project_id="test-project",
        workspace_id="test-workspace",
        billing_plan="pro",
        ingestion_blocked=False,
    )
    s3 = MagicMock()
    monkeypatch.setattr("rest.routers.public.traces.get_s3_service", lambda: s3)
    task = MagicMock()
    monkeypatch.setattr("rest.routers.public.traces.process_s3_traces", task)
    return TestClient(app), s3, task


class _StagedObjects:
    """Serves what the route uploaded back to ``load_staged_batch``."""

    def __init__(self, uploads: MagicMock):
        self.objects = {c.args[0]: c.args[1] for c in uploads.call_args_list}

    def download_bytes(self, key: str) -> bytes:
        return self.objects[key]


def _old_json_path(req: ExportTraceServiceRequest) -> dict:
    """What the API staged before: the decoded request, written and read as JSON."""
    return json.loads(json.dumps(MessageToDict(req), ensure_ascii=False))


class TestStagesTheOriginalBody:
    def test_gzip_request_is_staged_byte_identical(self, ingest):
        client, s3, task = ingest
        body = gzip.compress(make_request().SerializeToString())

        response = client.post(INGEST_URL, content=body, headers=GZIP_PROTOBUF)

        assert response.status_code == 200
        key, staged = s3.upload_bytes.call_args.args
        assert key.endswith(".pb.gz")
        assert staged == body
        assert s3.upload_bytes.call_args.kwargs == {"content_type": "application/x-protobuf"}
        assert response.json() == {"status": "ok", "file_key": key}
        task.delay.assert_called_once()
        assert task.delay.call_args.kwargs["s3_key"] == key
        assert task.delay.call_args.kwargs["project_id"] == "test-project"
        assert [c[0] for c in s3.method_calls] == ["ensure_bucket_exists", "upload_bytes"]

    def test_uncompressed_request_is_staged_byte_identical(self, ingest):
        client, s3, _ = ingest
        body = make_request().SerializeToString()

        response = client.post(INGEST_URL, content=body, headers=PROTOBUF)

        assert response.status_code == 200
        key, staged = s3.upload_bytes.call_args.args
        assert key.endswith(".pb")
        assert not key.endswith(".pb.gz")
        assert staged == body
        assert response.json() == {"status": "ok", "file_key": key}

    def test_valid_gzip_with_invalid_protobuf_is_accepted(self, ingest):
        """Without a decode in the API, a bad protobuf is only found by the worker."""
        client, s3, task = ingest
        body = gzip.compress(b"this is not a protobuf at all")

        response = client.post(INGEST_URL, content=body, headers=GZIP_PROTOBUF)

        assert response.status_code == 200
        assert s3.upload_bytes.call_args.args[1] == body
        task.delay.assert_called_once()


class TestContentEncoding:
    """Only codings the worker can undo are stored; anything else is refused up front."""

    @pytest.mark.parametrize(
        ("encoding", "encode"),
        [
            ("deflate", zlib.compress),
            ("zstd", lambda b: b),
            ("br", lambda b: b),
            ("gzip, gzip", lambda b: gzip.compress(gzip.compress(b))),
        ],
    )
    def test_a_coding_the_worker_cannot_undo_gets_400_and_is_not_stored(
        self, ingest, encoding, encode
    ):
        client, s3, task = ingest
        body = encode(make_request().SerializeToString())

        response = client.post(
            INGEST_URL, content=body, headers={**PROTOBUF, "Content-Encoding": encoding}
        )

        assert response.status_code == 400
        assert response.json() == {"detail": "Content-Encoding must be gzip or omitted"}
        s3.upload_bytes.assert_not_called()
        task.delay.assert_not_called()

    @pytest.mark.parametrize(
        ("encoding", "encode", "suffix"),
        [
            ("identity", lambda b: b, ".pb"),
            ("GZIP", gzip.compress, ".pb.gz"),
            ("x-gzip", gzip.compress, ".pb.gz"),
            ("identity, gzip", gzip.compress, ".pb.gz"),
        ],
    )
    def test_gzip_or_no_coding_is_staged_for_the_worker(self, ingest, encoding, encode, suffix):
        client, s3, _ = ingest
        req = make_request()

        response = client.post(
            INGEST_URL,
            content=encode(req.SerializeToString()),
            headers={**PROTOBUF, "Content-Encoding": encoding},
        )

        assert response.status_code == 200
        key = response.json()["file_key"]
        assert key.endswith(suffix)
        assert suffix == ".pb.gz" or not key.endswith(".pb.gz")
        assert load_staged_batch(_StagedObjects(s3.upload_bytes), key) == _old_json_path(req)

    @pytest.mark.parametrize(
        ("lines", "encode"),
        [
            (["gzip", "gzip"], lambda b: gzip.compress(gzip.compress(b))),
            (["gzip", "deflate"], lambda b: zlib.compress(gzip.compress(b))),
            (["identity, gzip", "gzip"], lambda b: gzip.compress(gzip.compress(b))),
        ],
    )
    def test_codings_on_repeated_header_lines_are_read_together(self, ingest, lines, encode):
        """Repeated Content-Encoding lines are one list of codings, as if comma-joined."""
        client, s3, task = ingest
        headers = [("Content-Type", "application/x-protobuf")]
        headers += [("Content-Encoding", line) for line in lines]

        response = client.post(
            INGEST_URL, content=encode(make_request().SerializeToString()), headers=headers
        )

        assert response.status_code == 400
        assert response.json() == {"detail": "Content-Encoding must be gzip or omitted"}
        s3.upload_bytes.assert_not_called()
        task.delay.assert_not_called()

    def test_an_identity_line_beside_a_gzip_line_is_staged_as_gzip(self, ingest):
        client, s3, _ = ingest
        req = make_request()
        headers = [
            ("Content-Type", "application/x-protobuf"),
            ("Content-Encoding", "identity"),
            ("Content-Encoding", "gzip"),
        ]

        response = client.post(
            INGEST_URL, content=gzip.compress(req.SerializeToString()), headers=headers
        )

        assert response.status_code == 200
        key = response.json()["file_key"]
        assert key.endswith(".pb.gz")
        assert load_staged_batch(_StagedObjects(s3.upload_bytes), key) == _old_json_path(req)


class TestApiToWorkerRoundTrip:
    @pytest.mark.parametrize(
        ("headers", "encode"),
        [(PROTOBUF, lambda b: b), (GZIP_PROTOBUF, gzip.compress)],
        ids=["pb", "pb.gz"],
    )
    def test_staged_bytes_transform_like_the_old_json_path(self, ingest, headers, encode):
        client, s3, _ = ingest
        req = make_request()

        response = client.post(INGEST_URL, content=encode(req.SerializeToString()), headers=headers)
        assert response.status_code == 200

        key = response.json()["file_key"]
        loaded = load_staged_batch(_StagedObjects(s3.upload_bytes), key)
        expected = transform_otel_to_clickhouse(_old_json_path(req), "test-project")
        assert transform_otel_to_clickhouse(loaded, "test-project") == expected
        traces, spans = expected
        assert len(traces) == 1
        assert len(spans) == 2

    def test_concatenated_gzip_members_round_trip(self, ingest):
        client, s3, _ = ingest
        req = make_request()
        raw = req.SerializeToString()
        body = gzip.compress(raw[:10]) + gzip.compress(raw[10:])

        response = client.post(INGEST_URL, content=body, headers=GZIP_PROTOBUF)
        assert response.status_code == 200

        key = response.json()["file_key"]
        assert load_staged_batch(_StagedObjects(s3.upload_bytes), key) == _old_json_path(req)


JSON = {"Content-Type": "application/json"}
GZIP_JSON = {**JSON, "Content-Encoding": "gzip"}


def _otlp_json(req: ExportTraceServiceRequest) -> bytes:
    """``req`` as an OTLP/HTTP JSON exporter sends it: hex trace and span IDs."""
    data = MessageToDict(req)
    for span in data["resourceSpans"][0]["scopeSpans"][0]["spans"]:
        for name in ("traceId", "spanId", "parentSpanId"):
            if name in span:
                span[name] = base64.b64decode(span[name]).hex()
    return json.dumps(data, ensure_ascii=False).encode("utf-8")


class TestOtlpJsonIngest:
    """An OTLP/JSON request is staged as sent and transforms like its protobuf twin."""

    @pytest.mark.parametrize(
        ("headers", "encode", "suffix"),
        [(JSON, lambda b: b, ".otlp.json"), (GZIP_JSON, gzip.compress, ".otlp.json.gz")],
        ids=["json", "json.gz"],
    )
    def test_staged_as_sent_and_transformed_like_protobuf(self, ingest, headers, encode, suffix):
        client, s3, task = ingest
        req = make_request()
        body = encode(_otlp_json(req))

        response = client.post(INGEST_URL, content=body, headers=headers)

        assert response.status_code == 200
        key, staged = s3.upload_bytes.call_args.args
        assert key.endswith(suffix)
        assert staged == body
        assert s3.upload_bytes.call_args.kwargs == {"content_type": "application/json"}
        assert task.delay.call_args.kwargs["s3_key"] == key
        loaded = load_staged_batch(_StagedObjects(s3.upload_bytes), key)
        expected = transform_otel_to_clickhouse(_old_json_path(req), "test-project")
        assert transform_otel_to_clickhouse(loaded, "test-project") == expected
        assert {span["trace_id"] for span in expected[1]} == {TRACE_ID.hex()}

    def test_charset_parameter_is_accepted(self, ingest):
        client, _, _ = ingest
        headers = {"Content-Type": "application/json; charset=utf-8"}

        response = client.post(INGEST_URL, content=_otlp_json(make_request()), headers=headers)

        assert response.status_code == 200

    def test_invalid_gzip_json_is_refused_before_staging(self, ingest):
        client, s3, task = ingest

        response = client.post(INGEST_URL, content=b"\x1f\x8b not gzip", headers=GZIP_JSON)

        assert response.status_code == 400
        s3.upload_bytes.assert_not_called()
        task.delay.assert_not_called()

    @pytest.mark.parametrize("headers", [JSON, GZIP_JSON], ids=["json", "json.gz"])
    def test_json_over_its_cap_gets_413_before_staging(self, ingest, monkeypatch, headers):
        """A JSON body is capped at a quarter of max_unzipped_bytes; protobuf keeps the full cap."""
        client, s3, task = ingest
        raw = _otlp_json(make_request())
        monkeypatch.setattr(settings.ingest, "max_unzipped_bytes", 4 * (len(raw) - 1))
        body = gzip.compress(raw) if headers is GZIP_JSON else raw

        response = client.post(INGEST_URL, content=body, headers=headers)

        assert response.status_code == 413
        s3.upload_bytes.assert_not_called()
        task.delay.assert_not_called()

    def test_protobuf_over_the_json_cap_is_still_accepted(self, ingest, monkeypatch):
        """Only JSON gets the quarter cap: a protobuf body above it, within its own cap, is staged."""
        client, s3, _ = ingest
        body = make_request().SerializeToString()
        monkeypatch.setattr(settings.ingest, "max_unzipped_bytes", 4 * (len(body) - 1))
        assert settings.ingest.max_json_bytes < len(body) <= settings.ingest.max_unzipped_bytes

        response = client.post(INGEST_URL, content=body, headers=PROTOBUF)

        assert response.status_code == 200
        s3.upload_bytes.assert_called_once()
