"""Converting OTLP/HTTP JSON request bodies to protobuf."""

import json
from unittest.mock import MagicMock

import pytest
from google.protobuf.json_format import MessageToDict
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

from shared.otlp import InvalidOtlpJsonError, otlp_json_to_protobuf

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
SPAN_ID = "00f067aa0ba902b7"
PARENT_ID = "b7ad6b7169203331"


def _span(**fields) -> dict:
    span = {
        "traceId": TRACE_ID,
        "spanId": SPAN_ID,
        "name": "answer question",
        "startTimeUnixNano": "1761739200000000000",
    }
    span.update(fields)
    return span


def _body(*spans: dict) -> bytes:
    return json.dumps({"resourceSpans": [{"scopeSpans": [{"spans": list(spans)}]}]}).encode()


def _parsed_span(body: bytes):
    request = ExportTraceServiceRequest()
    request.ParseFromString(otlp_json_to_protobuf(body))
    return request.resource_spans[0].scope_spans[0].spans[0]


class TestIds:
    def test_hex_ids_keep_their_bytes(self):
        """The regression: read as base64, this trace ID becomes 24 bytes."""
        span = _parsed_span(_body(_span(parentSpanId=PARENT_ID)))

        assert span.trace_id.hex() == TRACE_ID
        assert span.span_id.hex() == SPAN_ID
        assert span.parent_span_id.hex() == PARENT_ID

    def test_uppercase_hex_is_accepted(self):
        span = _parsed_span(_body(_span(traceId=TRACE_ID.upper())))

        assert span.trace_id.hex() == TRACE_ID

    @pytest.mark.parametrize("parent", ["", None])
    def test_a_root_span_has_no_parent(self, parent):
        fields = {} if parent is None else {"parentSpanId": parent}
        span = _parsed_span(_body(_span(**fields)))

        assert span.parent_span_id == b""

    def test_link_ids_are_converted(self):
        link = {"traceId": "0af7651916cd43dd8448eb211c80319c", "spanId": PARENT_ID}
        span = _parsed_span(_body(_span(links=[link])))

        assert span.links[0].trace_id.hex() == link["traceId"]
        assert span.links[0].span_id.hex() == PARENT_ID

    @pytest.mark.parametrize(
        ("field", "value"),
        [
            ("traceId", TRACE_ID[:-2]),  # 15 bytes
            ("traceId", TRACE_ID + "00"),  # 17 bytes
            ("traceId", "4bf92f35"),  # 4 bytes
            ("spanId", SPAN_ID + SPAN_ID),  # a trace ID's length
            ("parentSpanId", SPAN_ID[:-1]),  # odd number of digits
            ("traceId", "zz" * 16),  # not hex
            ("spanId", "00 f0 67 aa 0b a9 02 b7"),  # bytes.fromhex allows spaces; we don't
            ("traceId", "S/kvNXezTaajzpKdDg5HNg=="),  # base64, protobuf's own JSON form
            ("spanId", 42),  # not a string
        ],
    )
    def test_an_invalid_id_is_refused(self, field, value):
        with pytest.raises(InvalidOtlpJsonError, match=field):
            otlp_json_to_protobuf(_body(_span(**{field: value})))


class TestSchema:
    def test_unknown_fields_are_ignored(self):
        """The spec requires receivers to ignore fields they don't know."""
        span = _parsed_span(_body(_span(futureField={"x": 1})))

        assert span.name == "answer question"

    def test_attributes_kind_and_status_are_kept(self):
        span_json = _span(
            kind=3,
            status={"code": 2, "message": "boom"},
            attributes=[
                {"key": "attempt", "value": {"intValue": "2"}},
                {"key": "q", "value": {"stringValue": "Grüße aus 東京"}},
            ],
        )
        span = _parsed_span(_body(span_json))

        assert span.kind == 3
        assert span.status.message == "boom"
        assert MessageToDict(span)["attributes"][1]["value"]["stringValue"] == "Grüße aus 東京"

    def test_an_unknown_enum_name_is_ignored_like_an_unknown_field(self):
        span = _parsed_span(_body(_span(kind="SPAN_KIND_FROM_THE_FUTURE")))

        assert span.kind == 0

    def test_an_empty_request_converts(self):
        assert otlp_json_to_protobuf(b"{}") == b""

    @pytest.mark.parametrize(
        "body",
        [
            b"not json",
            b"\xff\xfe",  # not UTF-8
            b"[]",  # JSON, but not an object
            b'{"resourceSpans": "nope"}',  # wrong type for a repeated field
            b'{"resourceSpans": [{"scopeSpans": [{"spans": [{"startTimeUnixNano": "soon"}]}]}]}',
            b"[" * 100_000 + b"]" * 100_000,  # nests past the JSON parser's limit
        ],
    )
    def test_a_body_that_does_not_parse_is_refused(self, body):
        with pytest.raises(InvalidOtlpJsonError):
            otlp_json_to_protobuf(body)


class TestSecurity:
    """Each case is an attack found while auditing this converter."""

    def test_utf16_is_refused(self):
        """json.loads accepts UTF-16; OTLP/JSON is UTF-8, and only UTF-8 is accepted."""
        with pytest.raises(InvalidOtlpJsonError, match="UTF-8"):
            otlp_json_to_protobuf(_body(_span()).decode().encode("utf-16"))

    @pytest.mark.parametrize(
        "keys",
        [
            {"trace_id": TRACE_ID, "span_id": SPAN_ID},
            {"traceId": TRACE_ID, "spanId": SPAN_ID, "parent_span_id": PARENT_ID},
        ],
    )
    def test_proto_field_names_are_converted_too(self, keys):
        """ParseDict accepts trace_id as well as traceId; both spellings are rewritten."""
        span = _parsed_span(_body({"name": "x", **keys}))

        assert span.trace_id.hex() == TRACE_ID
        assert span.span_id.hex() == SPAN_ID

    def test_proto_names_for_the_containers_are_walked(self):
        body = json.dumps({"resource_spans": [{"scope_spans": [{"spans": [_span()]}]}]})

        span = _parsed_span(body.encode())

        assert span.trace_id.hex() == TRACE_ID

    def test_an_invalid_id_under_a_proto_name_is_refused(self):
        with pytest.raises(InvalidOtlpJsonError, match="traceId must be 16 bytes"):
            otlp_json_to_protobuf(_body({"trace_id": "abcd", "span_id": SPAN_ID}))

    def test_an_id_the_rewrite_missed_is_still_refused(self, monkeypatch):
        """The length check after ParseDict catches any spelling the rewrite skips."""
        monkeypatch.setattr("shared.otlp._rewrite_ids", lambda entry, names: None)

        with pytest.raises(InvalidOtlpJsonError, match="traceId must be 16 bytes"):
            otlp_json_to_protobuf(_body(_span()))

    def test_errors_never_quote_the_body(self):
        """ParseError's text quotes the value; a span's content can be a secret."""
        body = _body(_span(startTimeUnixNano="sk-live-SECRET-123"))

        with pytest.raises(InvalidOtlpJsonError) as raised:
            otlp_json_to_protobuf(body)
        assert "SECRET" not in str(raised.value)

    def test_spans_over_the_budget_are_refused_before_parse_dict(self, monkeypatch):
        parse = MagicMock(side_effect=AssertionError("ParseDict ran"))
        monkeypatch.setattr("shared.otlp.ParseDict", parse)

        with pytest.raises(InvalidOtlpJsonError, match="more than 2 spans"):
            otlp_json_to_protobuf(_body(_span(), _span(), _span()), max_spans=2)
        parse.assert_not_called()

    def test_entries_over_the_budget_are_refused_before_parse_dict(self, monkeypatch):
        """An entry is an array element, as check_batch_budget counts repeated entries."""
        parse = MagicMock(side_effect=AssertionError("ParseDict ran"))
        monkeypatch.setattr("shared.otlp.ParseDict", parse)
        attributes = [{"key": "k", "value": {"stringValue": ""}}] * 10

        with pytest.raises(InvalidOtlpJsonError, match="more than 12 objects"):
            otlp_json_to_protobuf(_body(_span(attributes=attributes)), max_entries=12)
        parse.assert_not_called()

    def test_a_body_at_the_budgets_converts(self):
        attributes = [{"key": "k", "value": {"stringValue": ""}}] * 10
        body = _body(_span(attributes=attributes))  # 1 + 1 + 1 + 10 entries

        assert otlp_json_to_protobuf(body, max_spans=1, max_entries=13)

    def test_entries_in_any_array_are_counted(self):
        """Empty arrays and scalars inside unknown fields cost memory too."""
        body = _body(_span(futureField=[[], [], [], 0, ""]))

        with pytest.raises(InvalidOtlpJsonError, match="objects"):
            otlp_json_to_protobuf(body, max_entries=7)
