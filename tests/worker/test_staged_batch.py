"""Reading staged OTLP batches back from S3: raw protobuf, raw OTLP/JSON, gzip and JSON."""

import base64
import gzip
import io
import json
import logging
import subprocess
import sys
import zlib
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from google.protobuf.json_format import MessageToDict
from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)
from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue

from rest.services.s3 import S3Service
from shared.bounded_gzip import GzipTooLargeError
from shared.config import settings
from shared.otlp import InvalidOtlpJsonError
from worker.batch_budget import BudgetExceededError
from worker.ingest_tasks import process_s3_traces
from worker.otel_transform import transform_otel_to_clickhouse
from worker.staged_batch import UndecodableBatchError, load_staged_batch

ROOT = Path(__file__).resolve().parents[2]
TRACE_ID = bytes.fromhex("0af7651916cd43dd8448eb211c80319c")
ROOT_SPAN = bytes.fromhex("b7ad6b7169203331")
CHILD_SPAN = bytes.fromhex("00f067aa0ba902b7")
KEY = "events/otel/proj-1/2026/10/29/12/0b8e4a8e-7a4e-4bbf-9b2a-3c0f6b0d8a11"


def _kv(key: str, **value) -> KeyValue:
    return KeyValue(key=key, value=AnyValue(**value))


def make_request() -> ExportTraceServiceRequest:
    """An OTLP request that exercises every attribute value type the wire allows."""
    req = ExportTraceServiceRequest()
    resource_spans = req.resource_spans.add()
    resource_spans.resource.attributes.extend(
        [
            _kv("service.name", string_value="checkout"),
            _kv("traceroot.environment", string_value="test"),
        ]
    )
    scope_spans = resource_spans.scope_spans.add()
    scope_spans.scope.name = "traceroot.manual"
    scope_spans.scope.version = "1.2.3"

    root = scope_spans.spans.add()
    root.trace_id = TRACE_ID
    root.span_id = ROOT_SPAN
    root.name = "plan trip"
    root.kind = 1
    root.start_time_unix_nano = 1_761_739_200_000_000_000
    root.end_time_unix_nano = 1_761_739_203_500_000_000
    root.attributes.extend(
        [
            _kv("traceroot.span.type", string_value="agent"),
            _kv("traceroot.span.input", string_value=json.dumps({"q": "Zürich → 東京 ✈"})),
            _kv("traceroot.span.output", string_value='{"answer": "ok"}'),
            _kv("traceroot.trace.user_id", string_value="user-7"),
            _kv("traceroot.trace.session_id", string_value="session-3"),
            _kv("retries", int_value=3),
            _kv("big.int", int_value=9_007_199_254_740_993),
            _kv("ratio", double_value=0.1),
            _kv("cached", bool_value=True),
            _kv("raw", bytes_value=b"\x00\xffbinary"),
        ]
    )
    tags = root.attributes.add()
    tags.key = "tags"
    tags.value.array_value.values.extend([AnyValue(string_value="a"), AnyValue(int_value=2)])
    nested = root.attributes.add()
    nested.key = "nested"
    nested.value.kvlist_value.values.extend([_kv("inner", string_value="v")])

    child = scope_spans.spans.add()
    child.trace_id = TRACE_ID
    child.span_id = CHILD_SPAN
    child.parent_span_id = ROOT_SPAN
    child.name = "search flights"
    child.kind = 3
    child.start_time_unix_nano = 1_761_739_200_100_000_000
    child.end_time_unix_nano = 1_761_739_201_100_000_000
    child.attributes.extend(
        [
            _kv("traceroot.span.type", string_value="tool"),
            _kv("traceroot.span.input", string_value='{"from": "ZRH"}'),
        ]
    )
    child.status.code = 2
    child.status.message = "upstream timeout"
    event = child.events.add()
    event.name = "exception"
    event.time_unix_nano = 1_761_739_201_000_000_000
    event.attributes.extend(
        [
            _kv("exception.type", string_value="TimeoutError"),
            _kv("exception.message", string_value="no answer in 1s"),
        ]
    )
    return req


class FakeS3:
    """Stores objects the way the API stages them and serves them back."""

    def __init__(self, objects: dict[str, bytes]):
        self.objects = objects
        self.calls: list[tuple[str, str]] = []

    def download_bytes(self, key: str) -> bytes:
        self.calls.append(("download_bytes", key))
        return self.objects[key]

    def download_json(self, key: str) -> dict:
        self.calls.append(("download_json", key))
        return json.loads(self.objects[key].decode("utf-8"))


def staged_three_ways(req: ExportTraceServiceRequest) -> FakeS3:
    body = req.SerializeToString()
    # The .json bytes are the decoded request, as the API staged it before raw bodies.
    as_json = json.dumps(MessageToDict(req), ensure_ascii=False).encode("utf-8")
    return FakeS3(
        {
            f"{KEY}.json": as_json,
            f"{KEY}.pb": body,
            f"{KEY}.pb.gz": gzip.compress(body),
        }
    )


class TestDownloadBytes:
    def test_returns_the_object_body_unchanged(self):
        service = S3Service(bucket_name="bucket")
        client = MagicMock()
        client.get_object.return_value = {"Body": io.BytesIO(b"\x1f\x8b raw bytes")}
        service._client = client

        assert service.download_bytes("events/otel/p/k.pb.gz") == b"\x1f\x8b raw bytes"
        client.get_object.assert_called_once_with(Bucket="bucket", Key="events/otel/p/k.pb.gz")

    def test_download_json_parses_the_same_body(self):
        service = S3Service(bucket_name="bucket")
        client = MagicMock()
        client.get_object.return_value = {"Body": io.BytesIO('{"name": "café"}'.encode())}
        service._client = client

        assert service.download_json("events/otel/p/k.json") == {"name": "café"}
        client.get_object.assert_called_once_with(Bucket="bucket", Key="events/otel/p/k.json")


class TestFormatsAreEquivalent:
    def test_every_format_loads_to_the_same_dict(self):
        s3 = staged_three_ways(make_request())
        from_json = load_staged_batch(s3, f"{KEY}.json")
        assert load_staged_batch(s3, f"{KEY}.pb") == from_json
        assert load_staged_batch(s3, f"{KEY}.pb.gz") == from_json

    def test_every_format_transforms_identically(self):
        s3 = staged_three_ways(make_request())
        expected = transform_otel_to_clickhouse(load_staged_batch(s3, f"{KEY}.json"), "proj-1")
        traces, spans = expected
        assert len(traces) == 1
        assert len(spans) == 2
        for suffix in (".pb", ".pb.gz"):
            got = transform_otel_to_clickhouse(load_staged_batch(s3, f"{KEY}{suffix}"), "proj-1")
            assert got == expected, suffix

    def test_json_keys_still_read_as_json(self):
        s3 = staged_three_ways(make_request())
        load_staged_batch(s3, f"{KEY}.json")
        assert s3.calls == [("download_json", f"{KEY}.json")]

    def test_protobuf_keys_read_raw_bytes(self):
        s3 = staged_three_ways(make_request())
        load_staged_batch(s3, f"{KEY}.pb")
        load_staged_batch(s3, f"{KEY}.pb.gz")
        assert s3.calls == [("download_bytes", f"{KEY}.pb"), ("download_bytes", f"{KEY}.pb.gz")]

    def test_concatenated_gzip_members_load(self):
        body = make_request().SerializeToString()
        half = len(body) // 2
        s3 = FakeS3({f"{KEY}.pb.gz": gzip.compress(body[:half]) + gzip.compress(body[half:])})
        assert load_staged_batch(s3, f"{KEY}.pb.gz") == MessageToDict(make_request())


class TestBadBatchesRaise:
    """Bytes no attempt can decode raise ``UndecodableBatchError``, with the cause kept."""

    def test_unknown_suffix(self):
        s3 = FakeS3({f"{KEY}.bin": b"whatever"})
        with pytest.raises(UndecodableBatchError, match="Unknown staged batch format"):
            load_staged_batch(s3, f"{KEY}.bin")
        assert s3.calls == []

    def test_not_gzip(self):
        s3 = FakeS3({f"{KEY}.pb.gz": make_request().SerializeToString()})
        with pytest.raises(UndecodableBatchError) as raised:
            load_staged_batch(s3, f"{KEY}.pb.gz")
        assert isinstance(raised.value.__cause__, zlib.error)

    def test_gzip_checksum_mismatch(self):
        body = bytearray(gzip.compress(make_request().SerializeToString()))
        body[-8] ^= 0xFF  # first byte of the CRC32 trailer
        s3 = FakeS3({f"{KEY}.pb.gz": bytes(body)})
        with pytest.raises(UndecodableBatchError) as raised:
            load_staged_batch(s3, f"{KEY}.pb.gz")
        assert isinstance(raised.value.__cause__, zlib.error)

    def test_truncated_gzip(self):
        body = gzip.compress(make_request().SerializeToString())
        s3 = FakeS3({f"{KEY}.pb.gz": body[: len(body) // 2]})
        with pytest.raises(UndecodableBatchError) as raised:
            load_staged_batch(s3, f"{KEY}.pb.gz")
        assert isinstance(raised.value.__cause__, EOFError)

    def test_corrupt_protobuf(self):
        s3 = FakeS3({f"{KEY}.pb": b"this is not a protobuf at all"})
        with pytest.raises(UndecodableBatchError, match="DecodeError") as raised:
            load_staged_batch(s3, f"{KEY}.pb")
        assert isinstance(raised.value.__cause__, DecodeError)

    def test_corrupt_protobuf_inside_valid_gzip(self):
        s3 = FakeS3({f"{KEY}.pb.gz": gzip.compress(b"this is not a protobuf at all")})
        with pytest.raises(UndecodableBatchError) as raised:
            load_staged_batch(s3, f"{KEY}.pb.gz")
        assert isinstance(raised.value.__cause__, DecodeError)

    def test_gzip_past_the_unzipped_limit(self, monkeypatch):
        monkeypatch.setattr(settings.ingest, "max_unzipped_bytes", 1024)
        s3 = FakeS3({f"{KEY}.pb.gz": gzip.compress(b"\x00" * 4096)})
        with pytest.raises(UndecodableBatchError) as raised:
            load_staged_batch(s3, f"{KEY}.pb.gz")
        assert isinstance(raised.value.__cause__, GzipTooLargeError)

    @pytest.mark.parametrize("suffix", [".pb", ".pb.gz"])
    def test_a_failed_download_is_not_called_undecodable(self, suffix):
        s3 = MagicMock()
        s3.download_bytes.side_effect = ConnectionError("S3 unreachable")
        with pytest.raises(ConnectionError):
            load_staged_batch(s3, f"{KEY}{suffix}")


class TestBudgets:
    """A batch over the structural budgets is refused before it is parsed."""

    @pytest.mark.parametrize("suffix", [".pb", ".pb.gz"])
    def test_spans_over_the_budget(self, monkeypatch, suffix):
        monkeypatch.setattr(settings.ingest, "max_spans", 1)
        body = make_request().SerializeToString()
        s3 = FakeS3({f"{KEY}{suffix}": gzip.compress(body) if suffix == ".pb.gz" else body})

        with pytest.raises(UndecodableBatchError, match="more than 1 spans") as raised:
            load_staged_batch(s3, f"{KEY}{suffix}")
        assert isinstance(raised.value.__cause__, BudgetExceededError)

    def test_objects_over_the_budget(self, monkeypatch):
        monkeypatch.setattr(settings.ingest, "max_objects", 10)
        s3 = FakeS3({f"{KEY}.pb": make_request().SerializeToString()})

        with pytest.raises(UndecodableBatchError, match="more than 10 objects") as raised:
            load_staged_batch(s3, f"{KEY}.pb")
        assert isinstance(raised.value.__cause__, BudgetExceededError)

    def test_batch_within_the_budgets_loads(self, monkeypatch):
        monkeypatch.setattr(settings.ingest, "max_spans", 2)
        monkeypatch.setattr(settings.ingest, "max_objects", 26)
        s3 = FakeS3({f"{KEY}.pb": make_request().SerializeToString()})

        assert load_staged_batch(s3, f"{KEY}.pb") == MessageToDict(make_request())


class TestIngestTaskReadsEveryFormat:
    @pytest.fixture()
    def run_task(self, monkeypatch):
        """Run process_s3_traces against staged objects, with every sink mocked."""
        s3 = staged_three_ways(make_request())
        monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: s3)
        monkeypatch.setattr("worker.detector_tasks.enqueue_detector_runs", MagicMock())
        monkeypatch.setattr("worker.ingest_tasks._publish_live_spans", MagicMock())

        def run(key: str) -> MagicMock:
            ch = MagicMock()
            monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: ch)
            process_s3_traces(s3_key=key, project_id="proj-1")
            return ch

        run.s3 = s3
        return run

    def test_inserted_rows_match_across_formats(self, run_task):
        from_json = run_task(f"{KEY}.json")
        spans = from_json.insert_spans_batch.call_args[0][0]
        traces = from_json.insert_traces_batch.call_args[0][0]
        assert len(spans) == 2
        assert len(traces) == 1
        for suffix in (".pb", ".pb.gz"):
            ch = run_task(f"{KEY}{suffix}")
            assert ch.insert_spans_batch.call_args[0][0] == spans, suffix
            assert ch.insert_traces_batch.call_args[0][0] == traces, suffix

    def test_corrupt_batch_raises_undecodable(self, run_task):
        run_task.s3.objects[f"{KEY}.pb"] = b"this is not a protobuf at all"
        with pytest.raises(UndecodableBatchError):
            run_task(f"{KEY}.pb")


TASK_KWARGS = {"s3_key": f"{KEY}.pb", "project_id": "proj-1"}


class TestIngestTaskRetries:
    """``apply()`` runs the task through Celery's own autoretry, retries included."""

    @pytest.fixture()
    def s3(self, monkeypatch):
        mock = MagicMock()
        monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: mock)
        return mock

    def test_undecodable_batch_fails_on_its_first_attempt(self, s3, caplog):
        s3.download_bytes.return_value = b"this is not a protobuf at all"

        with caplog.at_level(logging.ERROR, logger="worker.ingest_tasks"):
            result = process_s3_traces.apply(kwargs=TASK_KWARGS, throw=False)

        assert s3.download_bytes.call_count == 1
        assert result.state == "FAILURE"
        assert isinstance(result.result, UndecodableBatchError)
        assert f"Failed to process {KEY}.pb: DecodeError: " in caplog.text

    def test_batch_over_the_budget_fails_on_its_first_attempt(self, s3, monkeypatch, caplog):
        monkeypatch.setattr(settings.ingest, "max_spans", 1)
        s3.download_bytes.return_value = make_request().SerializeToString()

        with caplog.at_level(logging.ERROR, logger="worker.ingest_tasks"):
            result = process_s3_traces.apply(kwargs=TASK_KWARGS, throw=False)

        assert s3.download_bytes.call_count == 1
        assert isinstance(result.result, UndecodableBatchError)
        assert f"Failed to process {KEY}.pb: BudgetExceededError: more than 1 spans" in caplog.text

    def test_failed_download_is_still_retried(self, s3):
        s3.download_bytes.side_effect = ConnectionError("S3 unreachable")

        result = process_s3_traces.apply(kwargs=TASK_KWARGS, throw=False)

        assert s3.download_bytes.call_count == process_s3_traces.max_retries + 1
        assert result.state == "FAILURE"
        assert isinstance(result.result, ConnectionError)


def test_worker_module_does_not_import_the_api_routers():
    """The worker loads this module; it must not drag in the REST routers."""
    code = (
        "import sys, worker.staged_batch; "
        "loaded = [m for m in sys.modules if m.startswith('rest.routers')]; "
        "assert not loaded, loaded"
    )
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=ROOT,
        env={"PYTHONPATH": f"{ROOT}:{ROOT / 'backend'}", "TRACEROOT_ENABLED": "false"},
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr


def as_otlp_json(req: ExportTraceServiceRequest) -> bytes:
    """``req`` the way an OTLP/HTTP JSON exporter sends it: protobuf JSON, but hex IDs."""
    data = MessageToDict(req)
    for resource_spans in data.get("resourceSpans", []):
        for scope_spans in resource_spans.get("scopeSpans", []):
            for span in scope_spans.get("spans", []):
                for entry in [span, *span.get("links", [])]:
                    for name in ("traceId", "spanId", "parentSpanId"):
                        if name in entry:
                            entry[name] = base64.b64decode(entry[name]).hex()
    return json.dumps(data, ensure_ascii=False).encode("utf-8")


class TestOtlpJsonBatches:
    """A raw OTLP/JSON body reads like the same request sent as protobuf."""

    @pytest.mark.parametrize("suffix", [".otlp.json", ".otlp.json.gz"])
    def test_loads_to_the_same_dict_as_protobuf(self, suffix):
        body = as_otlp_json(make_request())
        s3 = FakeS3({f"{KEY}{suffix}": gzip.compress(body) if suffix.endswith(".gz") else body})

        assert load_staged_batch(s3, f"{KEY}{suffix}") == MessageToDict(make_request())
        assert s3.calls == [("download_bytes", f"{KEY}{suffix}")]

    def test_transforms_identically_to_protobuf(self):
        s3 = staged_three_ways(make_request())
        s3.objects[f"{KEY}.otlp.json"] = as_otlp_json(make_request())
        expected = transform_otel_to_clickhouse(load_staged_batch(s3, f"{KEY}.pb"), "proj-1")

        got = transform_otel_to_clickhouse(load_staged_batch(s3, f"{KEY}.otlp.json"), "proj-1")

        assert got == expected
        assert {span["trace_id"] for span in got[1]} == {TRACE_ID.hex()}

    def test_an_invalid_body_raises_undecodable(self):
        s3 = FakeS3({f"{KEY}.otlp.json": b"not json"})

        with pytest.raises(UndecodableBatchError) as raised:
            load_staged_batch(s3, f"{KEY}.otlp.json")
        assert isinstance(raised.value.__cause__, InvalidOtlpJsonError)

    def test_a_truncated_gzip_body_raises_undecodable(self):
        body = gzip.compress(as_otlp_json(make_request()))
        s3 = FakeS3({f"{KEY}.otlp.json.gz": body[: len(body) // 2]})

        with pytest.raises(UndecodableBatchError):
            load_staged_batch(s3, f"{KEY}.otlp.json.gz")

    def test_the_span_budget_applies_to_json(self, monkeypatch):
        """Checked on the parsed JSON, before ParseDict, with the protobuf budget's limit."""
        monkeypatch.setattr(settings.ingest, "max_spans", 1)
        s3 = FakeS3({f"{KEY}.otlp.json": as_otlp_json(make_request())})

        with pytest.raises(UndecodableBatchError, match="more than 1 spans") as raised:
            load_staged_batch(s3, f"{KEY}.otlp.json")
        assert isinstance(raised.value.__cause__, InvalidOtlpJsonError)

    def test_trace_ids_span_ids_and_parent_links_match_protobuf(self):
        """The same trace sent as JSON and as protobuf is stored with the same IDs and links."""
        s3 = staged_three_ways(make_request())
        s3.objects[f"{KEY}.otlp.json"] = as_otlp_json(make_request())

        def links(key: str) -> set[tuple]:
            _, spans = transform_otel_to_clickhouse(load_staged_batch(s3, key), "proj-1")
            return {(s["trace_id"], s["span_id"], s["parent_span_id"]) for s in spans}

        expected = {
            (TRACE_ID.hex(), ROOT_SPAN.hex(), None),
            (TRACE_ID.hex(), CHILD_SPAN.hex(), ROOT_SPAN.hex()),
        }
        assert links(f"{KEY}.pb") == expected
        assert links(f"{KEY}.otlp.json") == expected

    def test_a_json_batch_over_the_object_budget_never_reaches_parse_dict(self, monkeypatch):
        monkeypatch.setattr(settings.ingest, "max_objects", 1_000)
        body = (
            b'{"resourceSpans":[{"scopeSpans":[{"spans":[' + b",".join([b"{}"] * 5_000) + b"]}]}]}"
        )
        s3 = FakeS3({f"{KEY}.otlp.json": body})
        parse = MagicMock(side_effect=AssertionError("ParseDict ran"))
        monkeypatch.setattr("shared.otlp.ParseDict", parse)

        with pytest.raises(UndecodableBatchError, match="more than 1000 objects"):
            load_staged_batch(s3, f"{KEY}.otlp.json")
        parse.assert_not_called()

    @pytest.mark.parametrize("suffix", [".otlp.json", ".otlp.json.gz"])
    def test_a_json_body_over_its_cap_is_refused(self, monkeypatch, suffix):
        """JSON's cap is a quarter of the protobuf one: json.loads builds everything first."""
        body = as_otlp_json(make_request())
        monkeypatch.setattr(settings.ingest, "max_unzipped_bytes", 4 * (len(body) - 1))
        staged = gzip.compress(body) if suffix.endswith(".gz") else body
        s3 = FakeS3({f"{KEY}{suffix}": staged})

        with pytest.raises(UndecodableBatchError):
            load_staged_batch(s3, f"{KEY}{suffix}")

    def test_a_json_body_at_its_cap_loads(self, monkeypatch):
        body = as_otlp_json(make_request())
        monkeypatch.setattr(settings.ingest, "max_unzipped_bytes", 4 * len(body))
        s3 = FakeS3({f"{KEY}.otlp.json.gz": gzip.compress(body)})

        assert load_staged_batch(s3, f"{KEY}.otlp.json.gz") == MessageToDict(make_request())
