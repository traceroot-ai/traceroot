"""Paging the users list must not change a user's usage totals."""

from datetime import timedelta
from unittest.mock import patch

import pytest

from rest.services.trace_reader import TraceReaderService

from .conftest import T0, V1, V2, _insert, _span, _trace


@pytest.mark.integration
def test_user_totals_do_not_depend_on_page_size(gateway):
    project = "user-page-totals"
    # A child initially attributed the trace to Alice. Its root started on
    # the preceding day, so both versions survive the table's date sort key.
    earlier = T0 - timedelta(days=1)
    _insert(
        gateway.admin,
        "traces",
        [
            dict(_trace(project, "own", T0), user_id="alice"),
            dict(_trace(project, "moved", T0, updated=V1), user_id="alice"),
            dict(_trace(project, "moved", earlier, updated=V2), user_id="bob"),
        ],
    )
    _insert(
        gateway.admin,
        "spans",
        [_span(project, "s1", "own", T0), _span(project, "s2", "moved", earlier)],
    )

    with patch("rest.services.trace_reader.get_clickhouse_client", return_value=gateway.admin):
        reader = TraceReaderService()
        together = reader.list_users(project, limit=2, include_evaluations=True)["data"]
        separate = [
            reader.list_users(project, page=i, limit=1, include_evaluations=True)["data"][0]
            for i in range(2)
        ]

    assert [row["user_id"] for row in together] == ["alice", "bob"]
    assert [row["total_input_tokens"] for row in together] == [10, 10]
    assert separate == together
