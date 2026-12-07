"""Decode OTLP trace requests from protobuf, and convert OTLP/JSON ones to it."""

import base64
import json
import re
from typing import Any

from google.protobuf.json_format import MessageToDict, ParseDict, ParseError
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)


def decode_otlp_protobuf(data: bytes) -> dict[str, Any]:
    """Decode OTLP protobuf to a Python dict.

    Uses protobuf's MessageToDict for conversion, which produces
    a JSON-compatible dict with proper field naming.

    Args:
        data: Raw protobuf bytes

    Returns:
        Dict representation of the OTLP trace data
    """
    request = ExportTraceServiceRequest()
    request.ParseFromString(data)
    # MessageToDict converts protobuf to dict with camelCase field names
    # (standard OTLP JSON format) and proper handling of bytes (base64), enums, etc.
    return MessageToDict(request)


class InvalidOtlpJsonError(ValueError):
    """An OTLP/JSON body that can't be read as an ``ExportTraceServiceRequest``."""


# OTLP/JSON writes these bytes fields as hex; protobuf's JSON reader wants base64.
# ParseDict accepts each field under its JSON name and its proto name, so every
# spelling is listed: a spelling left out would be read as base64, unchecked.
_ID_LENGTHS = {"traceId": 16, "spanId": 8, "parentSpanId": 8}
_PROTO_NAMES = {
    "resourceSpans": "resource_spans",
    "scopeSpans": "scope_spans",
    "traceId": "trace_id",
    "spanId": "span_id",
    "parentSpanId": "parent_span_id",
}
_HEX = re.compile(r"[0-9a-fA-F]*")


def _hex_id_to_base64(name: str, value: Any) -> str:
    """Rewrite one hex ID as base64, refusing anything that isn't a valid ID.

    An empty string is the spec's "no value" (a root span's parentSpanId) and is
    kept. Every other value must be hex of exactly the ID's length, so a wrong
    length can't be stored as a different, shorter or longer ID.
    """
    if not isinstance(value, str):
        raise InvalidOtlpJsonError(f"{name} must be a hex string")
    if value == "":
        return value
    if not _HEX.fullmatch(value) or len(value) != 2 * _ID_LENGTHS[name]:
        raise InvalidOtlpJsonError(f"{name} must be {_ID_LENGTHS[name]} bytes of hex")
    return base64.b64encode(bytes.fromhex(value)).decode("ascii")


def _rewrite_ids(entry: Any, names: tuple[str, ...]) -> None:
    """Rewrite the hex IDs of one span or link in place; skip entries of the wrong type."""
    if not isinstance(entry, dict):
        return
    for name in names:
        for key in (name, _PROTO_NAMES[name]):
            if key in entry:
                entry[key] = _hex_id_to_base64(name, entry[key])


def _list(container: Any, key: str) -> list:
    """The items listed under ``key`` or its proto name; [] for anything else.

    A value of the wrong type is skipped here and left for ParseDict to report.
    """
    if not isinstance(container, dict):
        return []
    names = (key, _PROTO_NAMES[key]) if key in _PROTO_NAMES else (key,)
    return [
        item for name in names if isinstance(container.get(name), list) for item in container[name]
    ]


def _check_id_lengths(request: ExportTraceServiceRequest) -> None:
    """Refuse any ID of the wrong length that reached the parsed request.

    The rewrite above already checks every ID it finds. This is the backstop:
    an ID it missed was read as base64, which gives 24 or 12 bytes, never 16 or 8.
    """
    for resource_spans in request.resource_spans:
        for scope_spans in resource_spans.scope_spans:
            for span in scope_spans.spans:
                ids = [("traceId", span.trace_id, 16), ("spanId", span.span_id, 8)]
                ids.append(("parentSpanId", span.parent_span_id, 8))
                for link in span.links:
                    ids += [("traceId", link.trace_id, 16), ("spanId", link.span_id, 8)]
                for name, value, size in ids:
                    if len(value) not in (0, size):
                        raise InvalidOtlpJsonError(f"{name} must be {size} bytes of hex")


def _check_budget(data: dict, max_spans: int | None, max_entries: int | None) -> None:
    """Refuse a parsed body over the span or entry budget, before ParseDict sees it.

    These are the budgets ``check_batch_budget`` applies to protobuf on the wire:
    an entry is one element of a repeated field, which in OTLP/JSON is one element
    of a JSON array. ParseDict is the slow step (several microseconds an entry),
    so a body over budget is refused here instead of after it.
    """
    entries = 0
    stack: list[Any] = [data]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            stack.extend(node.values())
        elif isinstance(node, list):
            entries += len(node)
            if max_entries is not None and entries > max_entries:
                raise InvalidOtlpJsonError(
                    f"Batch has more than {max_entries} objects (INGEST_MAX_OBJECTS)"
                )
            stack.extend(node)
    if max_spans is None:
        return
    spans = sum(
        len(_list(scope_spans, "spans"))
        for resource_spans in _list(data, "resourceSpans")
        for scope_spans in _list(resource_spans, "scopeSpans")
    )
    if spans > max_spans:
        raise InvalidOtlpJsonError(f"Batch has more than {max_spans} spans (INGEST_MAX_SPANS)")


def otlp_json_to_protobuf(
    body: bytes, max_spans: int | None = None, max_entries: int | None = None
) -> bytes:
    """Convert an OTLP/HTTP JSON trace request to its binary protobuf encoding.

    The JSON form differs from protobuf's own JSON mapping only in its IDs, which
    are hex instead of base64. Read as they are, a 32-character hex trace ID is
    also valid base64 and decodes, without an error, to a 24-byte ID. So the IDs
    are rewritten first, then the rest is parsed by ``ParseDict``. Unknown fields
    are ignored, as the spec requires of receivers.

    Error messages name the problem but never quote the body: a span's content
    can hold secrets, and the message ends up in the worker's logs.

    Args:
        body (bytes): The request body, UTF-8 JSON. The caller bounds its size.
        max_spans (int | None): Refuse a body with more spans than this.
        max_entries (int | None): Refuse a body with more array elements (repeated
            entries) than this.

    Returns:
        bytes: The same request as a serialized ``ExportTraceServiceRequest``.

    Raises:
        InvalidOtlpJsonError: If the body isn't UTF-8 JSON, nests too deeply, is
            over a budget, has an ID that isn't hex of the right length, or
            doesn't fit the schema.
    """
    # OTLP/JSON is UTF-8, and valid UTF-8 JSON never holds a NUL byte, while
    # UTF-16 and UTF-32, which json.loads would also accept, always do.
    if b"\x00" in body:
        raise InvalidOtlpJsonError("Body must be UTF-8 JSON")
    try:
        data = json.loads(body)
    except (ValueError, RecursionError) as e:
        raise InvalidOtlpJsonError(f"Body is not valid JSON: {type(e).__name__}") from e
    if not isinstance(data, dict):
        raise InvalidOtlpJsonError("Body must be a JSON object")
    _check_budget(data, max_spans, max_entries)

    for resource_spans in _list(data, "resourceSpans"):
        for scope_spans in _list(resource_spans, "scopeSpans"):
            for span in _list(scope_spans, "spans"):
                _rewrite_ids(span, ("traceId", "spanId", "parentSpanId"))
                for link in _list(span, "links"):
                    _rewrite_ids(link, ("traceId", "spanId"))

    request = ExportTraceServiceRequest()
    try:
        ParseDict(data, request, ignore_unknown_fields=True)
    except (ParseError, RecursionError) as e:
        # ParseError's text quotes the offending value, so only its type is kept.
        raise InvalidOtlpJsonError(
            f"Body does not match the OTLP schema: {type(e).__name__}"
        ) from e
    _check_id_lengths(request)
    return request.SerializeToString()
