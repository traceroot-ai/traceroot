"""Repair invalid UTF-8 in text that came from a customer.

proto3 requires every ``string`` field to hold valid UTF-8, and protobuf refuses
to parse a message that breaks the rule. Some exporters send it anyway: OTel JS
serializes a JavaScript string cut between the two halves of a surrogate pair
(the way ``String.slice`` truncates, by UTF-16 code unit) as the three bytes
``ED A0 BD``, which is not valid UTF-8. A lone surrogate is also a legal JSON
string escape, so the OTLP/JSON transport carries it as well.

Either way the text reaches storage as a Python ``str`` that cannot be encoded
back to UTF-8, so the write fails and every span in the batch is lost with it.
Repairing the text at the boundary keeps the batch: each invalid sequence
becomes U+FFFD, the replacement character.

Two details matter:

- Only *text* is repaired. A ``bytes`` field (a trace id, a span id, a
  ``bytes_value`` attribute) keeps its exact bytes; repairing a trace id would
  change the id and split the trace.
- A broken character becomes **one** U+FFFD, not one per byte. Decoding with
  ``errors="replace"`` alone turns the three bytes of a lone surrogate into
  three replacement characters, which would make two different broken strings
  collide.
"""

import re
from typing import Any

#: The replacement character, U+FFFD. Every invalid sequence becomes one of these.
REPLACEMENT = "�"

#: The UTF-8 encoding of a surrogate, as a JavaScript exporter writes it: a
#: lead byte of ``ED`` followed by two continuation bytes. ``ED A0`` to ``ED BF``
#: is the whole surrogate range, so the pattern cannot match valid UTF-8.
_SURROGATE_ENCODING = re.compile(b"\xed[\xa0-\xbf][\x80-\xbf]")

#: What a surrogate's encoding is replaced with: the UTF-8 of U+FFFD.
_REPLACEMENT_BYTES = REPLACEMENT.encode("utf-8")


def repair_text(value: str) -> str:
    """Replace the lone surrogates in ``value`` with U+FFFD.

    A lone surrogate is a valid code point in Python's ``str`` (it is what
    ``json.loads`` produces for the escape ``\\ud83d``) but it has no UTF-8
    encoding, so it cannot be written to storage. Other text is returned
    unchanged.

    Args:
        value (str): The text to repair.

    Returns:
        str: The text with every lone surrogate replaced by U+FFFD.
    """
    if not any(0xD800 <= ord(char) <= 0xDFFF for char in value):
        return value
    return "".join(REPLACEMENT if 0xD800 <= ord(char) <= 0xDFFF else char for char in value)


def repair_bytes(value: bytes) -> bytes:
    """Replace the invalid UTF-8 in ``value`` with U+FFFD, one per bad sequence.

    A surrogate's encoding is replaced first, and on its own, so that one broken
    character always becomes exactly one U+FFFD. The general decoder is left for
    the bytes that are not a surrogate's encoding, and it would otherwise turn
    the three bytes of a surrogate into three replacement characters.

    Args:
        value (bytes): The bytes to repair.

    Returns:
        bytes: The bytes with every invalid sequence replaced by U+FFFD.
    """
    if value.isascii():
        return value
    try:
        text = value.decode("utf-8")
    except UnicodeDecodeError:
        # Replace each surrogate's encoding with U+FFFD, then decode what is
        # left. ``errors="replace"`` handles the bytes that are not a
        # surrogate's encoding; a lone surrogate cannot reach it, because every
        # one of them was replaced above.
        value = _SURROGATE_ENCODING.sub(_REPLACEMENT_BYTES, value)
        text = value.decode("utf-8", errors="replace")
    return repair_text(text).encode("utf-8")


def repair_json_strings(value: Any) -> Any:
    """Replace the lone surrogates in every string of a decoded JSON value.

    Args:
        value (Any): A decoded JSON value: a string, number, list or dict.

    Returns:
        Any: The same value with every string repaired.
    """
    if isinstance(value, str):
        return repair_text(value)
    if isinstance(value, list):
        return [repair_json_strings(item) for item in value]
    if isinstance(value, dict):
        return {key: repair_json_strings(item) for key, item in value.items()}
    return value
