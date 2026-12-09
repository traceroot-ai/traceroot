"""One malformed span must cost only itself, never the rest of its batch.

The ingest API answers 200 once a batch is stored, before it is decoded, so a batch
the worker can't decode or transform is lost silently. Each test here builds a
batch of a well-formed span next to one malformed in a way an exporter can really
send, and checks that the well-formed span is still written.
"""

import base64

import pytest
from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)
from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue, KeyValueList

from shared.otlp import decode_otlp_protobuf, repair_invalid_utf8
from tests.fixtures.otel_payloads import make_otel_payload, make_span
from worker.otel_transform import (
    extract_attribute_value,
    nanos_to_datetime,
    transform_otel_to_clickhouse,
)
from worker.staged_batch import load_staged_batch

TRACE_ID = b"\x01" * 16
# Not valid UTF-8 either: a bytes field must be left exactly as sent.
BYTES_TRACE_ID = b"\xff" * 16


def _span_kwargs(trace_id: bytes = TRACE_ID) -> dict:
    return {"trace_id": trace_id, "start_time_unix_nano": 1, "end_time_unix_nano": 2}


# ---------------------------------------------------------------------------
# Invalid UTF-8 in a string field (#2701)
# ---------------------------------------------------------------------------
def _request_with_invalid_utf8() -> bytes:
    """A good span, and one whose name and nested attribute hold invalid UTF-8.

    The placeholders are swapped for invalid bytes of the same length, so the
    encoding stays well formed: ``ED A0 BD`` is the first half of a surrogate pair,
    as the OTel JS serializer writes a string cut in the middle of an emoji.
    """
    request = ExportTraceServiceRequest()
    spans = request.resource_spans.add().scope_spans.add().spans
    spans.add(name="good", span_id=b"\x01" * 8, **_span_kwargs())
    nested = KeyValueList(values=[KeyValue(key="inner", value=AnyValue(string_value="ab@@@cd"))])
    span = spans.add(
        name="bad#name",
        span_id=b"\x02" * 8,
        attributes=[
            KeyValue(key="cut", value=AnyValue(string_value="Hello @@@")),
            KeyValue(key="map", value=AnyValue(kvlist_value=nested)),
        ],
        **_span_kwargs(BYTES_TRACE_ID),
    )
    event = span.events.add(name="exception", time_unix_nano=1)
    event.attributes.add(key="exception.message", value=AnyValue(string_value="x@@@"))
    body = request.SerializeToString()
    assert body.count(b"@@@") == 3 and body.count(b"bad#name") == 1
    return body.replace(b"@@@", b"\xed\xa0\xbd").replace(b"bad#name", b"bad\xffname")


class TestInvalidUtf8:
    def test_protobuf_alone_refuses_the_request(self):
        """Pins the failure being worked around, so the test below means something."""
        with pytest.raises(DecodeError):
            ExportTraceServiceRequest().ParseFromString(_request_with_invalid_utf8())

    def test_every_span_decodes_with_the_bad_bytes_replaced(self):
        decoded = decode_otlp_protobuf(_request_with_invalid_utf8())

        good, bad = decoded["resourceSpans"][0]["scopeSpans"][0]["spans"]
        assert good["name"] == "good"
        assert bad["name"] == "bad�name"
        attrs = {a["key"]: extract_attribute_value(a["value"]) for a in bad["attributes"]}
        assert attrs["cut"].startswith("Hello �")
        assert attrs["map"]["inner"].startswith("ab�") and attrs["map"]["inner"].endswith("cd")
        (event_attr,) = bad["events"][0]["attributes"]
        assert event_attr["value"]["stringValue"].startswith("x�")
        # A bytes field is never "repaired".
        assert base64.b64decode(bad["traceId"]) == BYTES_TRACE_ID

    def test_both_spans_reach_the_transform(self):
        _, spans = transform_otel_to_clickhouse(
            decode_otlp_protobuf(_request_with_invalid_utf8()), project_id="p1"
        )
        assert sorted(s["name"] for s in spans) == ["bad�name", "good"]

    def test_staged_body_decodes(self, mock_s3):
        mock_s3.download_bytes.return_value = _request_with_invalid_utf8()
        batch = load_staged_batch(mock_s3, "events/ingest/p1/2026/01/01/00/x.pb")
        assert len(batch["resourceSpans"][0]["scopeSpans"][0]["spans"]) == 2

    def test_a_valid_request_is_left_byte_for_byte(self):
        request = ExportTraceServiceRequest()
        span = (
            request.resource_spans.add()
            .scope_spans.add()
            .spans.add(name="héllo 😀", span_id=b"\x01" * 8, **_span_kwargs(BYTES_TRACE_ID))
        )
        span.attributes.add(key="n", value=AnyValue(int_value=-5))
        span.attributes.add(key="d", value=AnyValue(double_value=1.5))
        body = request.SerializeToString()
        assert repair_invalid_utf8(body) == (body, 0)


# ---------------------------------------------------------------------------
# A map entry with no value or no key (#2963)
# ---------------------------------------------------------------------------
class TestKvlistEntries:
    def _decoded(self, entry: KeyValue) -> dict:
        request = ExportTraceServiceRequest()
        spans = request.resource_spans.add().scope_spans.add().spans
        spans.add(name="ok", span_id=b"\x01" * 8, **_span_kwargs())
        spans.add(
            name="bad",
            span_id=b"\x02" * 8,
            attributes=[
                KeyValue(key="m", value=AnyValue(kvlist_value=KeyValueList(values=[entry])))
            ],
            **_span_kwargs(),
        )
        return decode_otlp_protobuf(request.SerializeToString())

    def test_entry_without_a_value(self):
        decoded = self._decoded(KeyValue(key="a"))
        _, spans = transform_otel_to_clickhouse(decoded, "p1")
        assert sorted(s["name"] for s in spans) == ["bad", "ok"]

    def test_entry_without_a_key(self):
        decoded = self._decoded(KeyValue(value=AnyValue(string_value="v")))
        _, spans = transform_otel_to_clickhouse(decoded, "p1")
        assert sorted(s["name"] for s in spans) == ["bad", "ok"]

    def test_entries_read_like_top_level_attributes(self):
        value = {"kvlistValue": {"values": [{"key": "a"}, {"value": {"stringValue": "v"}}]}}
        assert extract_attribute_value(value) == {"a": None, "": "v"}


# ---------------------------------------------------------------------------
# A timestamp that isn't one (#1365)
# ---------------------------------------------------------------------------
class TestUnusableTimestamps:
    def test_unusable_values_read_as_none(self):
        for value in ("not-a-number", "1.5e18", 10**30, "9" * 40, [], {}):
            assert nanos_to_datetime(value) is None, value

    def test_usable_values_are_unchanged(self):
        assert nanos_to_datetime("1705320000000000000").year == 2024
        assert nanos_to_datetime(1705320000000000000).year == 2024
        assert nanos_to_datetime(None) is None
        assert nanos_to_datetime("") is None

    def test_bad_start_time_drops_only_its_span(self):
        good = make_span("01" * 16, "11" * 8, name="good")
        bad = make_span("01" * 16, "22" * 8, name="bad")
        bad["startTimeUnixNano"] = "not-a-number"
        _, spans = transform_otel_to_clickhouse(make_otel_payload([good, bad]), "p1")
        assert [s["name"] for s in spans] == ["good"]

    def test_bad_end_time_keeps_the_span_without_one(self):
        span = make_span("01" * 16, "11" * 8, name="open")
        span["endTimeUnixNano"] = "9" * 40
        _, spans = transform_otel_to_clickhouse(make_otel_payload([span]), "p1")
        (row,) = spans
        assert row["span_end_time"] is None
