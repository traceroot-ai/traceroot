"""Trace-level previews and conversation detail share one turn ordering."""

from unittest.mock import patch

import pytest

from rest.services.trace_reader import TraceReaderService

from .conftest import T0, V1, V2, _insert, _span, _trace


@pytest.mark.integration
@pytest.mark.parametrize("ids", [("a", "b"), ("b", "a")])
def test_session_preview_uses_conversation_order_for_tied_starts(gateway, ids):
    project = f"session-tie-{ids[0]}"
    _insert(
        gateway.admin,
        "traces",
        [
            dict(
                _trace(project, key, T0, updated=version),
                input=f"in-{key}",
                output=f"out-{key}",
            )
            for key, version in zip(ids, (V2, V1), strict=True)
        ],
    )

    with patch("rest.services.trace_reader.get_clickhouse_client", return_value=gateway.admin):
        reader = TraceReaderService()
        preview = reader.list_sessions(project, include_evaluations=True)["data"][0]
        detail = reader.get_session(project, "session-1", include_evaluations=True)

    assert detail is not None
    turns = detail["traces"]
    assert [turn["trace_id"] for turn in turns] == ["a", "b"]
    assert preview["input"] == turns[0]["input"] == "in-a"
    assert preview["output"] == turns[-1]["output"] == "out-b"


@pytest.mark.integration
def test_session_preview_breaks_ties_when_only_spans_have_io(gateway):
    project = "session-span-tie"
    _insert(gateway.admin, "traces", [_trace(project, key, T0) for key in ("a", "b")])
    _insert(
        gateway.admin,
        "spans",
        [
            dict(_span(project, "z", "a", T0), input="in-a", output="out-a"),
            dict(_span(project, "a", "b", T0), input="in-b", output="out-b"),
            dict(_span(project, "b", "b", T0), input="later", output="draft", span_end_time=None),
        ],
    )

    with patch("rest.services.trace_reader.get_clickhouse_client", return_value=gateway.admin):
        reader = TraceReaderService()
        preview = reader.list_sessions(project, include_evaluations=True)["data"][0]
        detail = reader.get_session(project, "session-1", include_evaluations=True)

    assert detail is not None
    first, last = detail["traces"]
    assert preview["input"] == first["input"] == "in-a"
    assert preview["output"] == last["output"] == "out-b"


@pytest.mark.integration
def test_tied_spans_supply_input_and_output_independently(gateway):
    project = "session-complementary-spans"
    _insert(gateway.admin, "traces", [_trace(project, "t", T0)])
    _insert(
        gateway.admin,
        "spans",
        [
            dict(_span(project, "a", "t", T0), input=" null ", output="answer"),
            dict(_span(project, "z", "t", T0), input="question", output="{}"),
        ],
    )

    with patch("rest.services.trace_reader.get_clickhouse_client", return_value=gateway.admin):
        reader = TraceReaderService()
        preview = reader.list_sessions(project, include_evaluations=True)["data"][0]
        detail = reader.get_session(project, "session-1", include_evaluations=True)

    assert detail is not None
    turn = detail["traces"][0]
    assert preview["input"] == turn["input"] == "question"
    assert preview["output"] == turn["output"] == "answer"
