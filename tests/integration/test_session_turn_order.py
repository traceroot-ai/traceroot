"""Trace-level previews and conversation detail share one turn ordering."""

from unittest.mock import patch

import pytest

from rest.services.trace_reader import TraceReaderService

from .conftest import T0, V1, V2, _insert, _trace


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
