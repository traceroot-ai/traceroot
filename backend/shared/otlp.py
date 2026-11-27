"""Decode OTLP trace requests from protobuf."""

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
_ID_LENGTHS = {"traceId": 16, "spanId": 8, "parentSpanId": 8}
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
        if name in entry:
            entry[name] = _hex_id_to_base64(name, entry[name])


def _list(container: Any, key: str) -> list:
    """``container[key]`` when it is a list, else an empty list (ParseDict reports the type)."""
    value = container.get(key) if isinstance(container, dict) else None
    return value if isinstance(value, list) else []


def otlp_json_to_protobuf(body: bytes) -> bytes:
    """Convert an OTLP/HTTP JSON trace request to its binary protobuf encoding.

    The JSON form differs from protobuf's own JSON mapping only in its IDs, which
    are hex instead of base64. Read as they are, a 32-character hex trace ID is
    also valid base64 and decodes, without an error, to a 24-byte ID. So the IDs
    are rewritten first, then the rest is parsed by ``ParseDict``. Unknown fields
    are ignored, as the spec requires of receivers.

    Args:
        body (bytes): The request body, UTF-8 JSON.

    Returns:
        bytes: The same request as a serialized ``ExportTraceServiceRequest``.

    Raises:
        InvalidOtlpJsonError: If the body isn't JSON, nests too deeply, has an ID
            that isn't hex of the right length, or doesn't fit the schema.
    """
    try:
        data = json.loads(body)
    except (ValueError, RecursionError) as e:
        raise InvalidOtlpJsonError(f"Body is not valid JSON: {type(e).__name__}") from e
    if not isinstance(data, dict):
        raise InvalidOtlpJsonError("Body must be a JSON object")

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
        raise InvalidOtlpJsonError(f"Body does not match the OTLP schema: {e}") from e
    return request.SerializeToString()
