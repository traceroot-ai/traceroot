"""The Slack "View traces" path must show the traces the evaluator measured.

An alert can fire on a span that completed inside the window after starting
before it. A trace list keyed on ``trace_start_time`` would miss that trace or
show unrelated ones, so the alert link asks for ``span_time_basis=span_end`` and
the reader applies the shared end-time predicate to the trace selector and to
every span filter, in both the page and count queries.
"""

from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

from rest.services.alert_window import MAX_ALERT_SPAN_LOOKBACK
from rest.services.filters.translate import Predicate
from rest.services.trace_reader import TraceReaderService

START = datetime(2026, 7, 1, 12, 0, 0, tzinfo=UTC)
END = START + timedelta(minutes=1)


def _service():
    svc = TraceReaderService.__new__(TraceReaderService)
    svc._client = MagicMock()
    page, count = MagicMock(), MagicMock()
    page.result_rows = []
    count.result_rows = [[0]]
    svc._client.query.side_effect = [page, count]
    return svc


def _sqls(svc):
    return [call.args[0] for call in svc._client.query.call_args_list]


def test_end_basis_selects_traces_by_a_span_that_completed_in_the_window():
    svc = _service()
    result = svc.list_traces(
        project_id="p1",
        start_after=START,
        end_before=END,
        span_time_basis="span_end",
    )
    page_sql, count_sql = _sqls(svc)
    assert "t.trace_start_time >=" not in page_sql
    for sql in (page_sql, count_sql):
        assert "span_end_time >= {start_after:DateTime64(3)}" in sql
        assert "span_end_time < {end_before:DateTime64(3)}" in sql
        assert "span_start_time >= {scan_start_time:DateTime64(3)}" in sql
        assert "source = 'user'" in sql
    assert result["meta"]["total"] == 0
    params = svc._client.query.call_args_list[0].kwargs["parameters"]
    assert params["start_after"] == START.replace(tzinfo=None)
    assert params["end_before"] == END.replace(tzinfo=None)
    assert params["scan_start_time"] == START.replace(tzinfo=None) - MAX_ALERT_SPAN_LOOKBACK


def test_default_basis_is_unchanged_for_ordinary_trace_lists():
    svc = _service()
    svc.list_traces(project_id="p1", start_after=START, end_before=END)
    page_sql = _sqls(svc)[0]
    assert "t.trace_start_time >= {start_after:DateTime64(3)}" in page_sql
    assert "t.trace_start_time < {end_before:DateTime64(3)}" in page_sql
    assert "span_end_time >= {start_after:DateTime64(3)}" not in page_sql
    assert "scan_start_time" not in svc._client.query.call_args_list[0].kwargs["parameters"]


def test_span_filters_are_restricted_to_the_same_end_window_in_both_queries():
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=START,
        end_before=END,
        filters=[Predicate(field="model_name", op="in", value=["gpt-4"])],
        span_time_basis="span_end",
    )
    page_sql, count_sql = _sqls(svc)
    dedup = "LIMIT 1 BY project_id, trace_id, span_id"
    end_pred = "span_end_time >= {start_after:DateTime64(3)}"
    for sql in (page_sql, count_sql):
        assert sql.count(end_pred) >= 2
        # Deduplication must happen BEFORE the end-time filter in BOTH the trace
        # selector and the span filter semi-join (before model_name IN).
        first_dedup = sql.index(dedup)
        first_end = sql.index(end_pred)
        second_dedup = sql.index(dedup, first_end)
        second_end = sql.index(end_pred, second_dedup)
        assert first_dedup < first_end < second_dedup < second_end < sql.index("model_name IN")
        assert "source = 'user'" in sql


def test_end_basis_and_trace_ids_keep_the_shared_selector():
    svc = _service()
    svc.list_traces(
        project_id="p1",
        trace_ids=["t1", "t2"],
        start_after=START,
        end_before=END,
        span_time_basis="span_end",
    )
    page_sql, count_sql = _sqls(svc)
    for sql in (page_sql, count_sql):
        assert "t.trace_id IN {trace_ids:Array(String)}" in sql
        assert "span_end_time >= {start_after:DateTime64(3)}" in sql


def test_end_basis_runs_page_and_count_under_the_shared_read_settings():
    from db.clickhouse.query_settings import READ_QUERY_SETTINGS

    svc = _service()
    svc.list_traces(
        project_id="p1",
        page=2,
        limit=25,
        start_after=START,
        end_before=END,
        span_time_basis="span_end",
    )
    for call in svc._client.query.call_args_list:
        assert call.kwargs["settings"] == READ_QUERY_SETTINGS
    params = svc._client.query.call_args_list[0].kwargs["parameters"]
    assert params["offset"] == 50
    assert params["limit"] == 25


# --- Router contract ---


def test_router_requires_both_bounds_for_the_end_basis():
    from fastapi.testclient import TestClient

    import rest.routers.traces as traces_mod
    from rest.main import app
    from rest.routers.deps import ProjectAccessInfo, get_project_access

    async def access(project_id: str, x_user_id=None):
        return ProjectAccessInfo(
            project_id=project_id,
            user_id="u",
            role="ADMIN",
            workspace_id="ws",
            billing_plan="enterprise",
        )

    app.dependency_overrides[get_project_access] = access
    reader = MagicMock()
    reader.list_traces.return_value = {"data": [], "meta": {"page": 0, "limit": 50, "total": 0}}
    original = traces_mod.get_trace_reader_service
    traces_mod.get_trace_reader_service = lambda: reader
    try:
        client = TestClient(app)
        url = "/api/v1/projects/p1/traces"
        assert (
            client.get(
                url, params={"span_time_basis": "span_end", "start_after": START.isoformat()}
            ).status_code
            == 422
        )
        assert client.get(url, params={"span_time_basis": "span_end"}).status_code == 422
        response = client.get(
            url,
            params={
                "span_time_basis": "span_end",
                "start_after": START.isoformat(),
                "end_before": END.isoformat(),
            },
        )
        assert response.status_code == 200
        assert reader.list_traces.call_args.kwargs["span_time_basis"] == "span_end"
        assert client.get(url, params={"span_time_basis": "span_start"}).status_code == 200
        assert client.get(url, params={"span_time_basis": "nonsense"}).status_code == 422
    finally:
        traces_mod.get_trace_reader_service = original
        app.dependency_overrides.clear()


def test_router_threads_end_basis_to_label_resolution_and_omits_default_basis(monkeypatch):
    import json
    from unittest.mock import AsyncMock

    from fastapi.testclient import TestClient

    import rest.routers.traces as traces_mod
    from rest.main import app
    from rest.routers.deps import ProjectAccessInfo, get_project_access
    from rest.routers.labels_common import LabeledTraceIds

    async def access(project_id: str, x_user_id=None):
        return ProjectAccessInfo(
            project_id=project_id,
            user_id="u",
            role="ADMIN",
            workspace_id="ws",
            billing_plan="enterprise",
        )

    app.dependency_overrides[get_project_access] = access
    reader = MagicMock()
    reader.matching_trace_ids.return_value = ["t1"]
    reader.list_traces.return_value = {"data": [], "meta": {"page": 0, "limit": 50, "total": 0}}
    monkeypatch.setattr(
        "rest.routers.labels_common.find_labeled_trace_ids",
        AsyncMock(
            side_effect=[
                LabeledTraceIds(traceIds=["t1"], overflow=True),
                LabeledTraceIds(traceIds=["t2"], overflow=False),
                LabeledTraceIds(traceIds=["t1"], overflow=True),
                LabeledTraceIds(traceIds=["t2"], overflow=False),
            ]
        ),
    )
    original = traces_mod.get_trace_reader_service
    traces_mod.get_trace_reader_service = lambda: reader
    try:
        client = TestClient(app)
        url = "/api/v1/projects/p1/traces"
        label_filter = json.dumps([{"field": "label", "op": "in", "value": ["bug"]}])

        # Default span_start omits span_time_basis from scope kwargs.
        assert client.get(url, params={"filters": label_filter}).status_code == 200
        assert "span_time_basis" not in reader.matching_trace_ids.call_args.kwargs
        assert "span_time_basis" not in reader.list_traces.call_args.kwargs

        # span_end threads into both matching_trace_ids and list_traces.
        assert (
            client.get(
                url,
                params={
                    "filters": label_filter,
                    "span_time_basis": "span_end",
                    "start_after": START.isoformat(),
                    "end_before": END.isoformat(),
                },
            ).status_code
            == 200
        )
        assert reader.matching_trace_ids.call_args.kwargs["span_time_basis"] == "span_end"
        assert reader.list_traces.call_args.kwargs["span_time_basis"] == "span_end"
    finally:
        traces_mod.get_trace_reader_service = original
        app.dependency_overrides.clear()
