"""Read and write the protobuf wire format's primitives.

Two modules walk an encoded message on the wire: ``worker/batch_budget.py``
counts what decoding would build, and ``shared/otlp.py`` repairs invalid UTF-8
in the string fields. Both need to read a varint, so it lives here.

Only the primitives are here. A walk needs the schema to know what a field
means, and each module has its own reason for walking.
"""

from google.protobuf.message import DecodeError


def read_varint(buf: bytes, pos: int, end: int) -> tuple[int, int]:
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


def write_varint(value: int) -> bytes:
    """Encode one protobuf varint.

    Args:
        value (int): The value to encode. A varint is unsigned, so a negative
            value has no encoding.

    Returns:
        bytes: The encoded varint.

    Raises:
        ValueError: If ``value`` is negative.
    """
    if value < 0:
        raise ValueError(f"A varint cannot encode a negative value: {value}")
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)
