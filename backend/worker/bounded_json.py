"""Parse JSON with a ceiling on how many values it can hold."""

import json
from typing import Any

MAX_JSON_VALUES = 1_000_000
"""Text that could hold more JSON values than this is never parsed.

A parsed value costs up to about 100 bytes, many times the 2 or 3 characters it
can take in the text, so this bounds the parse and any walk over it. Base64 holds
none of the characters counted, so an image adds nothing toward it.
"""


def loads_bounded(text: str) -> Any:
    """``json.loads``, refusing text that could hold more than ``MAX_JSON_VALUES`` values.

    Args:
        text (str): The JSON text.

    Returns:
        Any: The parsed value.

    Raises:
        ValueError: If the text could hold too many values, or isn't valid JSON.
        RecursionError: If it is nested too deeply.
    """
    # Every JSON value but the first follows "[", "," or ":", so this bounds the
    # parsed tree before it is built. Shorter text cannot hold that many.
    if len(text) > MAX_JSON_VALUES and (
        text.count(",") + text.count(":") + text.count("[") > MAX_JSON_VALUES
    ):
        raise ValueError(f"JSON text could hold more than {MAX_JSON_VALUES} values")
    return json.loads(text)
