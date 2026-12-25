"""Session reads must distinguish a span ID reused in separate traces."""

from datetime import timedelta
from unittest.mock import patch

import pytest

from rest.services.trace_reader import TraceReaderService

from .conftest import T0, V1, V2, _insert, _span, _trace


@pytest.mark.integration
def test_session_deduplicates_versions_within_each_trace(gateway):
    project = "session-span-identity"
    later = T0 + timedelta(seconds=1)
    _insert(gateway.admin, "traces", [_trace(project, "a", T0), _trace(project, "b", later)])
    first = _span(project, "shared", "a", T0, status="ERROR", updated=V1)
    second = _span(project, "shared", "b", later, updated=V2)
    _insert(
        gateway.admin,
        "spans",
        [
            dict(first, input="first", output="failed"),
            dict(second, input="old", output="old", ch_update_time=V1, input_tokens=999),
            dict(second, input="second", output="done"),
        ],
    )

    with patch("rest.services.trace_reader.get_clickhouse_client", return_value=gateway.admin):
        reader = TraceReaderService()
        summary = reader.list_sessions(project, include_evaluations=True)["data"][0]
        detail = reader.get_session(project, "session-1", include_evaluations=True)

    assert detail is not None
    assert detail["total_input_tokens"] == summary["total_input_tokens"] == 20
    assert detail["total_output_tokens"] == summary["total_output_tokens"] == 40
    assert detail["duration_ms"] == summary["duration_ms"] == 500
    assert summary["input"] == "first"
    assert [t["input"] for t in detail["traces"]] == ["first", "second"]
    assert [t["status"] for t in detail["traces"]] == ["error", "ok"]
