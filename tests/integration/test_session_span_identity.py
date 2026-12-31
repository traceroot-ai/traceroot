"""Session reads keep distinct traces even when their root spans share an ID."""

from datetime import timedelta
from unittest.mock import patch

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.services.trace_reader import TraceReaderService

from .conftest import T0, V1, _insert, _span, _trace

pytestmark = pytest.mark.integration


def test_session_counts_the_latest_root_span_per_trace(gateway):
    project = "proj_session_span_identity"
    later = T0 + timedelta(minutes=1)
    _insert(gateway.admin, "traces", [_trace(project, "a", T0), _trace(project, "b", later)])
    stale = _span(project, "root", "a", T0, updated=V1 - timedelta(seconds=1))
    first = _span(project, "root", "a", T0)
    last = _span(project, "root", "b", later, updated=V1 + timedelta(seconds=1))
    stale.update(input="stale", output="stale", input_tokens=99)
    first.update(input="first question", output="first answer", input_tokens=10)
    last.update(input="last question", output="last answer", input_tokens=20)
    _insert(gateway.admin, "spans", [stale, first, last])

    with patch(
        "rest.services.trace_reader.get_clickhouse_client",
        return_value=ClickHouseClient(gateway.admin),
    ):
        reader = TraceReaderService()
    (session,) = reader.list_sessions(project)["data"]
    detail = reader.get_session(project, session["session_id"])

    assert session["total_input_tokens"] == detail["total_input_tokens"] == 30
    assert (session["input"], session["output"]) == ("first question", "last answer")
    assert [t["input"] for t in detail["traces"]] == ["first question", "last question"]
