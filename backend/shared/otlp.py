"""Decode OTLP trace requests from protobuf."""

import logging
from typing import Any

from google.protobuf.descriptor import Descriptor, FieldDescriptor
from google.protobuf.json_format import MessageToDict
from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

logger = logging.getLogger(__name__)

# protobuf's default recursion limit; a deeper message would not parse anyway.
_MAX_DEPTH = 100


def _read_varint(buf: bytes, pos: int, end: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        if pos >= end:
            raise DecodeError("Truncated varint")
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if byte < 0x80:
            return result, pos
        shift += 7
        if shift > 63:
            raise DecodeError("Varint is too long")


def _write_varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _repair_message(
    buf: bytes, pos: int, end: int, descriptor: Descriptor, depth: int
) -> tuple[bytes, int]:
    """Re-encode one message, replacing invalid UTF-8 in its string fields.

    Walks the wire format guided by the schema: a string field's bytes are decoded
    with ``errors="replace"`` and encoded again, a message field is repaired in turn,
    and every other field (numbers, bytes, fields the schema doesn't know) is copied
    as it is. Returns the repaired bytes and how many strings were changed.
    """
    if depth > _MAX_DEPTH:
        raise DecodeError(f"Message nested deeper than {_MAX_DEPTH}")
    fields = descriptor.fields_by_number
    out = bytearray()
    repaired = 0
    while pos < end:
        field_start = pos
        tag, pos = _read_varint(buf, pos, end)
        wire_type = tag & 7
        if wire_type == 2:
            length, value_start = _read_varint(buf, pos, end)
            stop = value_start + length
            if stop > end:
                raise DecodeError("Truncated length-delimited field")
            field = fields.get(tag >> 3)
            value = buf[value_start:stop]
            if field is not None and field.type == FieldDescriptor.TYPE_STRING:
                fixed = value.decode("utf-8", errors="replace").encode("utf-8")
                if fixed != value:
                    repaired += 1
                value = fixed
            elif field is not None and field.type == FieldDescriptor.TYPE_MESSAGE:
                value, nested = _repair_message(
                    buf, value_start, stop, field.message_type, depth + 1
                )
                repaired += nested
            out += buf[field_start:pos]  # the tag, as sent
            out += _write_varint(len(value))
            out += value
            pos = stop
            continue
        if wire_type == 0:
            _, pos = _read_varint(buf, pos, end)
        elif wire_type == 1:
            pos += 8
        elif wire_type == 5:
            pos += 4
        else:
            raise DecodeError(f"Unsupported wire type {wire_type}")
        if pos > end:
            raise DecodeError("Truncated fixed-width field")
        out += buf[field_start:pos]
    return bytes(out), repaired


def repair_invalid_utf8(data: bytes) -> tuple[bytes, int]:
    """Replace invalid UTF-8 in every string field of an encoded export request.

    proto3 requires string fields to be valid UTF-8, and protobuf refuses the whole
    request otherwise. Some exporters send it anyway, for example a JavaScript string
    cut between the two halves of a surrogate pair, so one bad attribute would cost
    every span in the batch. Each invalid sequence becomes U+FFFD instead.

    Args:
        data (bytes): An encoded ``ExportTraceServiceRequest``.

    Returns:
        tuple[bytes, int]: The re-encoded request, and how many string fields changed.

    Raises:
        DecodeError: If the bytes are not a well-formed protobuf encoding.
    """
    return _repair_message(data, 0, len(data), ExportTraceServiceRequest.DESCRIPTOR, 0)


def decode_otlp_protobuf(data: bytes) -> dict[str, Any]:
    """Decode OTLP protobuf to a Python dict.

    Uses protobuf's MessageToDict for conversion, which produces
    a JSON-compatible dict with proper field naming. A request that only fails to
    parse because a string field holds invalid UTF-8 is decoded with each invalid
    sequence replaced by U+FFFD, rather than refused whole.

    Args:
        data: Raw protobuf bytes

    Returns:
        Dict representation of the OTLP trace data

    Raises:
        DecodeError: If the bytes don't parse, even with their strings repaired.
    """
    request = ExportTraceServiceRequest()
    try:
        request.ParseFromString(data)
    except DecodeError as original:
        # Only on failure: a request that parses never pays for the walk below.
        try:
            repaired, count = repair_invalid_utf8(data)
        except DecodeError:
            raise original from None
        if not count:
            raise
        request = ExportTraceServiceRequest()
        try:
            request.ParseFromString(repaired)
        except DecodeError:
            raise original from None
        logger.warning("Replaced invalid UTF-8 in %d string field(s) of an OTLP request", count)
    # MessageToDict converts protobuf to dict with camelCase field names
    # (standard OTLP JSON format) and proper handling of bytes (base64), enums, etc.
    return MessageToDict(request)
