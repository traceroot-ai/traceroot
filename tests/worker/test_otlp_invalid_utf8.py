"""A single invalid UTF-8 string must not cost a customer the whole batch.

proto3 requires every ``string`` field to hold valid UTF-8, and protobuf refuses
to parse a message that breaks the rule. Some exporters send it anyway: OTel JS
serializes a JavaScript string cut between the two halves of a surrogate pair
(the way ``String.slice`` truncates, by UTF-16 code unit) as the three bytes
``ED A0 BD``, which is not valid UTF-8. A lone surrogate is also a legal JSON
string escape, so the OTLP/JSON transport carries it as well.

Either way the text reaches storage as a Python ``str`` that cannot be encoded
back to UTF-8, so the write fails and every span in the batch is lost with it.

These tests pin the behaviour at the two places a batch can be read:

- the protobuf body the public ingest route stages and the worker decodes
- the OTLP JSON body the worker also accepts

Both must keep the healthy spans and replace only the invalid sequences.
"""

import base64
import json

import pytest
from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

from shared.otlp import decode_otlp_protobuf
from worker.otel_transform import transform_otel_to_clickhouse
from worker.staged_batch import UndecodableBatchError, _decode_body, load_staged_batch

TRACE_HEX = "abcdef0123456789abcdef0123456789"
SPAN_HEX = "1122334455667788"

#: The bytes a JavaScript exporter writes for a lone high surrogate. They are
#: the UTF-8 encoding of U+D83D, a value UTF-8 must never contain.
LONE_SURROGATE = b"\xed\xa0\xbd"

#: What U+FFFD, the replacement character, is encoded as.
REPLACEMENT = "�".encode()

#: An unknown group on the wire: a start-group marker, a field, and the
#: matching end-group marker. Groups are deprecated in proto3 but still legal,
#: and protobuf keeps them as unknown fields.
UNKNOWN_GROUP = bytes([(15 << 3) | 3]) + bytes([(1 << 3) | 0, 0x2A]) + bytes([(15 << 3) | 4])


class _FakeS3:
    """The slice of the S3 service the staged-batch loader uses."""

    def __init__(self, payload: bytes | None = None, body: dict | None = None) -> None:
        self._payload = payload
        self._body = body

    def download_bytes(self, s3_key: str) -> bytes:
        assert self._payload is not None
        return self._payload

    def download_json(self, s3_key: str) -> dict:
        assert self._body is not None
        return self._body


def _two_span_request(second_name: bytes) -> bytes:
    """A two-span OTLP request whose second span is named ``second_name``.

    The name is written as raw bytes so the test can hold bytes protobuf would
    refuse to serialize. ``second_name`` must be exactly as long as the
    placeholder, so the length prefix in the wire format stays right.
    """
    req = ExportTraceServiceRequest()
    scope_spans = req.resource_spans.add().scope_spans.add()
    scope_spans.spans.add().name = "healthy-span"
    scope_spans.spans.add().name = "Hi EUR ok"
    body = req.SerializeToString()
    assert b"Hi EUR ok" in body
    assert len(second_name) == len(b"Hi EUR ok")
    return body.replace(b"Hi EUR ok", second_name)


def _span_names(decoded: dict) -> list[str]:
    spans = decoded["resourceSpans"][0]["scopeSpans"][0]["spans"]
    return [s["name"] for s in spans]


class TestProtobufInvalidUtf8:
    """The protobuf body: the path the public ingest route uses."""

    def test_one_invalid_string_keeps_the_whole_batch(self):
        """The healthy span survives and only the invalid bytes are replaced."""
        body = _two_span_request(b"Hi " + LONE_SURROGATE + b" ok")

        decoded = decode_otlp_protobuf(body)

        names = _span_names(decoded)
        assert names[0] == "healthy-span"
        assert len(names) == 2, "the healthy span must survive the bad one"
        assert names[1] == "Hi " + REPLACEMENT.decode() + " ok"

    def test_one_broken_character_becomes_one_replacement_character(self):
        """One broken character becomes one U+FFFD, not one per byte.

        Three replacement characters for one cut emoji would make two different
        broken strings collide once they are both keys of the same map.
        """
        body = _two_span_request(b"Hi " + LONE_SURROGATE + b" ok")

        decoded = decode_otlp_protobuf(body)

        name = _span_names(decoded)[1]
        assert name.count(REPLACEMENT.decode()) == 1

    def test_invalid_utf8_in_an_attribute_value_keeps_the_batch(self):
        """The same failure in an attribute value, which is where a truncated
        prompt or a cut log line lands."""
        req = ExportTraceServiceRequest()
        scope_spans = req.resource_spans.add().scope_spans.add()
        scope_spans.spans.add().name = "healthy-span"
        bad = scope_spans.spans.add()
        bad.name = "span-with-bad-attribute"
        attr = bad.attributes.add()
        attr.key = "input.value"
        attr.value.string_value = "cut EUR here"
        body = req.SerializeToString()
        assert b"cut EUR here" in body
        body = body.replace(b"cut EUR here", b"cut " + LONE_SURROGATE + b" here")

        decoded = decode_otlp_protobuf(body)

        names = _span_names(decoded)
        assert names[0] == "healthy-span"
        assert len(names) == 2
        value = decoded["resourceSpans"][0]["scopeSpans"][0]["spans"][1]["attributes"][0]
        assert value["value"]["stringValue"] == "cut " + REPLACEMENT.decode() + " here"

    def test_a_valid_batch_is_untouched(self):
        """A batch that parses is decoded as it was, byte for byte."""
        req = ExportTraceServiceRequest()
        scope_spans = req.resource_spans.add().scope_spans.add()
        scope_spans.spans.add().name = "healthy-span"
        scope_spans.spans.add().name = "Hi \U0001f600 ok"
        body = req.SerializeToString()

        decoded = decode_otlp_protobuf(body)

        assert _span_names(decoded) == ["healthy-span", "Hi \U0001f600 ok"]

    def test_bytes_fields_are_not_repaired(self):
        """A trace id is bytes, not text: repairing it would change the id.

        The payload carries a trace id whose bytes spell the invalid sequence,
        and a string field that is invalid too, so the repair walk runs over the
        whole message. A repair that ignored the schema would corrupt the id —
        and the trace would split in two.
        """
        req = ExportTraceServiceRequest()
        scope_spans = req.resource_spans.add().scope_spans.add()
        span = scope_spans.spans.add()
        span.name = "healthy-span"
        # A trace id whose bytes happen to spell the invalid sequence.
        span.trace_id = LONE_SURROGATE + bytes.fromhex(TRACE_HEX)[3:]
        span.span_id = bytes.fromhex(SPAN_HEX)
        # A second span whose *name* is invalid, so the batch needs repairing
        # and the walk reaches the bytes field of the first one.
        scope_spans.spans.add().name = "Hi EUR ok"
        body = req.SerializeToString()
        assert b"Hi EUR ok" in body
        body = body.replace(b"Hi EUR ok", b"Hi " + LONE_SURROGATE + b" ok")

        decoded = decode_otlp_protobuf(body)

        first = decoded["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
        assert base64.b64decode(first["traceId"]) == (LONE_SURROGATE + bytes.fromhex(TRACE_HEX)[3:])
        assert base64.b64decode(first["spanId"]).hex() == SPAN_HEX

    def test_an_unknown_group_is_carried_through(self):
        """A group is deprecated in proto3 but still legal on the wire, and
        protobuf keeps it as an unknown field. A payload that has one must not
        be refused because of it.
        """
        body = _two_span_request(b"Hi " + LONE_SURROGATE + b" ok") + UNKNOWN_GROUP

        decoded = decode_otlp_protobuf(body)

        # Both spans must be there: the group is carried through, and the
        # string beside it is still repaired.
        names = _span_names(decoded)
        assert len(names) == 2, "the group must not cost a span"
        assert names[0] == "healthy-span"
        assert names[1] == "Hi " + REPLACEMENT.decode() + " ok"

    def test_a_structurally_broken_batch_is_still_rejected(self):
        """Repairing strings must not let a truncated payload through."""
        req = ExportTraceServiceRequest()
        req.resource_spans.add().scope_spans.add().spans.add().name = "x"
        body = req.SerializeToString()

        with pytest.raises(DecodeError):
            decode_otlp_protobuf(body[: len(body) // 2])

    def test_garbage_is_still_rejected(self):
        with pytest.raises(DecodeError):
            decode_otlp_protobuf(b"this is not a protobuf at all")

    def test_the_worker_stages_the_batch_instead_of_quarantining_it(self):
        """The worker's own gate: a batch it can decode is not quarantined."""
        body = _two_span_request(b"Hi " + LONE_SURROGATE + b" ok")

        decoded = _decode_body(body, gzipped=False)

        names = _span_names(decoded)
        assert len(names) == 2, "the worker must not drop a span"
        assert names[0] == "healthy-span"
        assert names[1] == "Hi " + REPLACEMENT.decode() + " ok"


class TestOtlpJsonInvalidUtf8:
    """The OTLP JSON body: the other format the worker reads."""

    def _batch(self) -> dict:
        """A two-span OTLP JSON batch whose second span holds a lone surrogate."""
        payload = {
            "resourceSpans": [
                {
                    "scopeSpans": [
                        {
                            "spans": [
                                {
                                    "traceId": TRACE_HEX,
                                    "spanId": SPAN_HEX,
                                    "name": "healthy-span",
                                    "startTimeUnixNano": "1705320000000000000",
                                    "endTimeUnixNano": "1705320001000000000",
                                },
                                {
                                    "traceId": "0" * 31 + "1",
                                    "spanId": "1" + "0" * 15,
                                    "name": "Hi \ud83d ok",
                                    "startTimeUnixNano": "1705320000000000000",
                                    "endTimeUnixNano": "1705320001000000000",
                                },
                            ]
                        }
                    ]
                }
            ]
        }
        # json.dumps keeps the lone surrogate as an escape, which is how a
        # sender would put it on the wire.
        raw = json.dumps(payload)
        assert "\\ud83d" in raw
        return json.loads(raw)

    def test_the_worker_repairs_the_batch_it_loads(self):
        """The staged-batch loader is where the customer's text enters, so
        that is where the lone surrogate is repaired."""
        loaded = load_staged_batch(_FakeS3(body=self._batch()), "events/ingest/x/batch.json")

        spans = loaded["resourceSpans"][0]["scopeSpans"][0]["spans"]
        assert len(spans) == 2, "the loader must not drop a span"
        assert spans[0]["name"] == "healthy-span"
        assert spans[1]["name"] == f"Hi {REPLACEMENT.decode()} ok"

    def test_one_invalid_string_keeps_the_whole_batch(self):
        """The healthy span survives and every stored string can be encoded."""
        loaded = load_staged_batch(_FakeS3(body=self._batch()), "events/ingest/x/batch.json")

        traces, spans = transform_otel_to_clickhouse(loaded, project_id="proj")

        assert len(spans) == 2, "the healthy span must survive the bad one"
        assert len(traces) == 2
        # Every stored string must be encodable, or the ClickHouse write fails.
        for span in spans:
            for value in span.values():
                if isinstance(value, str):
                    value.encode("utf-8")


class TestWorkerGate:
    """The worker's gate must still refuse a batch it cannot repair."""

    def test_a_structurally_broken_batch_is_quarantined(self):
        req = ExportTraceServiceRequest()
        req.resource_spans.add().scope_spans.add().spans.add().name = "x"
        body = req.SerializeToString()

        with pytest.raises(UndecodableBatchError):
            _decode_body(body[: len(body) // 2], gzipped=False)
