"""Non-ASCII text in structured span attributes is stored as written.

An OTLP arrayValue or kvlistValue attribute reaches the transform as a Python list
or dict, which is serialized to JSON before it is stored. A plain stringValue is
stored as it is. Both must keep characters like "é" or "你" as themselves, not as
\\uXXXX escapes, so the same text is stored the same way whatever its shape.
"""

import json

import pytest

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse

TEXT = "Bonjour, café ✓ 你好 Бишкек 🧪"


def _array(*items: str) -> dict:
    return {"arrayValue": {"values": [{"stringValue": item} for item in items]}}


def _kvlist(**entries: str) -> dict:
    return {"kvlistValue": {"values": [make_attr(k, v) for k, v in entries.items()]}}


def _ingest(attributes: dict[str, dict]) -> tuple[dict, dict]:
    """Run one root span through the transform; return its trace and span records."""
    span = make_span(
        "ab" * 16,
        "cd" * 8,
        attributes=[{"key": key, "value": value} for key, value in attributes.items()],
    )
    traces, spans = transform_otel_to_clickhouse(make_otel_payload([span]), project_id="proj-1")
    return traces[0], spans[0]


def _assert_stored_as_written(stored: str, expected: object) -> None:
    assert TEXT in stored
    assert "\\u" not in stored
    assert json.loads(stored) == expected


def test_structured_input_and_output_keep_non_ascii_on_span_and_trace():
    trace, span = _ingest(
        {
            "gen_ai.input.messages": _array(TEXT),
            "gen_ai.output.messages": _kvlist(content=TEXT),
        }
    )

    for record in (span, trace):
        _assert_stored_as_written(record["input"], [TEXT])
        _assert_stored_as_written(record["output"], {"content": TEXT})


def test_structured_trace_metadata_keeps_non_ascii():
    trace, _span = _ingest({"traceroot.trace.metadata": _kvlist(city=TEXT)})

    _assert_stored_as_written(trace["metadata"], {"city": TEXT})


def test_collected_span_metadata_keeps_non_ascii():
    _trace, span = _ingest({"app.tags": _array(TEXT)})

    _assert_stored_as_written(span["metadata"], {"app.tags": [TEXT]})


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (_kvlist(note=TEXT), {"note": TEXT}),  # merged with ingest's own keys
        (_array(TEXT), [TEXT]),  # stored as given: nothing to merge into
    ],
)
def test_explicit_span_metadata_keeps_non_ascii(value, expected):
    _trace, span = _ingest({"traceroot.span.metadata": value})

    _assert_stored_as_written(span["metadata"], expected)


def test_string_and_array_attributes_store_the_same_characters():
    _trace, as_string = _ingest({"gen_ai.input.messages": {"stringValue": TEXT}})
    _trace, as_array = _ingest({"gen_ai.input.messages": _array(TEXT)})

    assert as_string["input"] == TEXT
    assert as_array["input"] == f'["{TEXT}"]'
