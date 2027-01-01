"""Session previews must come from the same window as the session's traces."""

from datetime import timedelta
from unittest.mock import patch

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.services.trace_reader import TraceReaderService

from .conftest import T0, _insert, _span, _trace

pytestmark = pytest.mark.integration


def test_session_preview_backfills_only_from_traces_in_the_window(gateway):
    project = "proj_session_preview_window"
    start = T0 + timedelta(minutes=1)
    end = start + timedelta(minutes=1)
    traces, spans = [], []
    for name, timestamp in [("before", T0), ("inside", start), ("at-end", end)]:
        traces.append(_trace(project, name, timestamp))
        span = _span(project, f"span-{name}", name, timestamp)
        span.update(input=f"{name} question", output=f"{name} answer")
        spans.append(span)
    _insert(gateway.admin, "traces", traces)
    _insert(gateway.admin, "spans", spans)

    with patch(
        "rest.services.trace_reader.get_clickhouse_client",
        return_value=ClickHouseClient(gateway.admin),
    ):
        reader = TraceReaderService()
    (session,) = reader.list_sessions(project, start_after=start, end_before=end)["data"]

    assert session["trace_count"] == 1
    assert (session["input"], session["output"]) == ("inside question", "inside answer")
