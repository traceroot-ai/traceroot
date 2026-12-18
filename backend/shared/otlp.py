"""Decode OTLP trace requests from protobuf.

proto3 requires every ``string`` field to hold valid UTF-8, and protobuf refuses
to parse a message that breaks the rule. Some exporters send it anyway: OTel JS
serializes a JavaScript string cut between the two halves of a surrogate pair
(the way ``String.slice`` truncates, by UTF-16 code unit) as the three bytes
``ED A0 BD``, which is not valid UTF-8. One such attribute used to cost every
span in the batch, including the healthy ones.

A request that fails to parse only because of its strings is therefore decoded
again with each invalid sequence replaced by U+FFFD, the replacement character.
Anything else that fails to parse is still refused.
"""

import logging
from typing import Any

from google.protobuf.descriptor import Descriptor, FieldDescriptor
from google.protobuf.json_format import MessageToDict
from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

from shared.utf8_repair import repair_bytes

logger = logging.getLogger(__name__)

# protobuf's own recursion limit; a deeper message would not parse anyway.
_MAX_DEPTH = 100


def _read_varint(buf: bytes, pos: int, end: int) -> tuple[int, int]:
    """Read one protobuf varint.

    Args:
        buf (bytes): The buffer to read from.
        pos (int): Where to start.
        end (int): The last readable byte, exclusive.

    Returns:
        tuple[int, int]: The value, and the position after it.

    Raises:
        DecodeError: If the varint runs past ``end`` or is too long to be one.
    """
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
    """Encode one protobuf varint."""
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

    The wire format is walked with the schema in hand, so only the fields that
    are *strings* are repaired: a ``bytes`` field (a trace id, a span id, a
    ``bytes_value`` attribute) keeps its exact bytes, and a field the schema
    does not know is copied as it came in.

    Args:
        buf (bytes): The buffer holding the message.
        pos (int): Where the message starts.
        end (int): Where the message ends, exclusive.
        descriptor (Descriptor): The schema of this message.
        depth (int): How many messages deep this one is.

    Returns:
        tuple[bytes, int]: The re-encoded message, and how many strings changed.

    Raises:
        DecodeError: If the bytes are not a well-formed protobuf encoding.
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
            # A length-delimited field: a string, a bytes value, a nested
            # message, or a packed repeated field.
            length, value_start = _read_varint(buf, pos, end)
            stop = value_start + length
            if stop > end:
                raise DecodeError("Truncated length-delimited field")
            field = fields.get(tag >> 3)
            value = buf[value_start:stop]
            if field is not None and field.type == FieldDescriptor.TYPE_STRING:
                fixed = repair_bytes(value)
                if fixed != value:
                    repaired += 1
                value = fixed
            elif field is not None and field.type == FieldDescriptor.TYPE_MESSAGE:
                value, nested = _repair_message(
                    buf, value_start, stop, field.message_type, depth + 1
                )
                repaired += nested
            out += buf[field_start:pos]  # the tag, as it was sent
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

    Args:
        data (bytes): An encoded ``ExportTraceServiceRequest``.

    Returns:
        tuple[bytes, int]: The re-encoded request, and how many string fields
        changed.

    Raises:
        DecodeError: If the bytes are not a well-formed protobuf encoding.
    """
    return _repair_message(data, 0, len(data), ExportTraceServiceRequest.DESCRIPTOR, 0)


def decode_otlp_protobuf(data: bytes) -> dict[str, Any]:
    """Decode OTLP protobuf to a Python dict.

    Uses protobuf's MessageToDict for conversion, which produces
    a JSON-compatible dict with proper field naming. A request that only fails
    to parse because a string field holds invalid UTF-8 is decoded with each
    invalid sequence replaced by U+FFFD, rather than refused whole.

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
            # Nothing was a string with invalid UTF-8, so the payload is broken
            # in some other way and must stay broken.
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
