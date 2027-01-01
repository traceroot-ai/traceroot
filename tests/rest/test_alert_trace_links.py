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
from rest.services.widget_registry import ALERT_REGISTRY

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


# --- Retention security: the lookback cannot read past the plan cutoff -------


def test_retention_cutoff_caps_the_scan_the_payload_and_the_aggregates():
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=START,  # already clamped by the router
        end_before=END,
        span_time_basis="span_end",
        retention_cutoff=START,
    )
    page_sql, count_sql = _sqls(svc)
    params = svc._client.query.call_args_list[0].kwargs["parameters"]

    # The lookback stops at the cutoff instead of reaching one hour before it.
    assert params["scan_start_time"] == START.replace(tzinfo=None)
    assert params["retention_cutoff"] == START.replace(tzinfo=None)
    assert params["scan_start_time"] != START.replace(tzinfo=None) - MAX_ALERT_SPAN_LOOKBACK

    # The old trace row still qualifies (correct alert population), but its
    # input/output/metadata are withheld from a reader with finite retention.
    assert "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, t.input, NULL)" in page_sql
    assert "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, t.output, NULL)" in page_sql
    # Metadata's guard must be asserted in full, not by a trailing fragment: a
    # projection that forgot the cutoff would still contain "map()) AS metadata_map".
    assert (
        "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, "
        "t.metadata_map, map()) AS metadata_map" in page_sql
    )
    # Identifying fields are withheld on the same pre-cutoff rows.
    assert (
        "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, "
        "t.user_id, NULL) AS user_id" in page_sql
    )
    assert (
        "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, "
        "t.session_id, NULL) AS session_id" in page_sql
    )

    # Every aggregate subquery is bounded by the same floor: no pre-cutoff span
    # can contribute a count, duration, token total or cost to the list row.
    assert "AND trace_id IN (SELECT trace_id FROM page)" in page_sql
    assert page_sql.count("span_start_time >= {scan_start_time:DateTime64(3)}") >= 3
    assert "span_start_time >= {scan_start_time:DateTime64(3)}" in count_sql


def test_retention_cutoff_does_not_affect_ordinary_trace_lists():
    svc = _service()
    svc.list_traces(project_id="p1", start_after=START, end_before=END, retention_cutoff=START)
    page_sql = _sqls(svc)[0]
    params = svc._client.query.call_args_list[0].kwargs["parameters"]
    assert "scan_start_time" not in params
    assert "retention_cutoff" not in params
    assert "if(t.trace_start_time" not in page_sql
    assert "t.input" in page_sql


def test_non_utc_window_binds_naive_utc_with_millisecond_precision():
    from datetime import timedelta as _td
    from datetime import timezone as _tz

    aware_start = START.astimezone(_tz(_td(hours=5, minutes=30))).replace(microsecond=125_000)
    aware_end = END.astimezone(_tz(_td(hours=-7))).replace(microsecond=125_000)
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=aware_start,
        end_before=aware_end,
        span_time_basis="span_end",
        retention_cutoff=aware_start - _td(hours=2),
    )
    params = svc._client.query.call_args_list[0].kwargs["parameters"]
    assert params["start_after"] == START.replace(microsecond=125_000, tzinfo=None)
    assert params["end_before"] == END.replace(microsecond=125_000, tzinfo=None)
    assert params["scan_start_time"] == (START - MAX_ALERT_SPAN_LOOKBACK).replace(
        microsecond=125_000, tzinfo=None
    )
    for key in ("start_after", "end_before", "scan_start_time", "retention_cutoff"):
        assert params[key].tzinfo is None
        assert params[key].microsecond == 125_000


# --- The trace-row selector and filter semi-joins share one population ------


def test_trace_selector_and_filter_semi_joins_use_the_same_candidate_relation():
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=START,
        end_before=END,
        filters=[Predicate(field="model_name", op="in", value=["gpt-4"])],
        span_time_basis="span_end",
    )
    page_sql = _sqls(svc)[0]
    # Both semi-joins are built from _span_scan_relation: identical dedup-then-
    # end-time shape, identical customer-traffic and scan bounds. The filter's
    # only difference is the extra value column it projects for its predicate.
    dedup = "ORDER BY ch_update_time DESC LIMIT 1 BY project_id, trace_id, span_id"
    end_pred = "WHERE span_end_time >= {start_after:DateTime64(3)}"
    scan_bound = "span_start_time >= {scan_start_time:DateTime64(3)}"
    assert page_sql.count(dedup) >= 2
    assert page_sql.count(end_pred) >= 2
    assert page_sql.count(scan_bound) >= 3  # selector, filter, and aggregate
    assert page_sql.count("source = 'user'") >= 2
    first_dedup = page_sql.index(dedup)
    first_end = page_sql.index(end_pred, first_dedup)
    second_dedup = page_sql.index(dedup, first_end)
    assert first_dedup < first_end < second_dedup < page_sql.index(end_pred, second_dedup)
    assert page_sql.index("model_name IN") > page_sql.index(end_pred, second_dedup)


# --- Trace-level alert base is bounded by qualifying spans ------------------


def test_trace_level_base_uses_a_wider_efficiency_guard_not_the_span_lookback():
    base = ALERT_REGISTRY["traces"].base_sql
    assert "trace_start_time >= {trace_scan_start_time:DateTime64(3)}" in base
    assert "trace_start_time >= {scan_start_time:DateTime64(3)}" not in base
    assert "INNER JOIN" in base  # only traces with a qualifying span qualify
    assert "span_end_time >= {start_time:DateTime64(3)}" in base
    assert "source = 'user'" in base


# --- Pre-cutoff identifiers and predicates ---------------------------------


_GUARD = "t.trace_start_time >= {retention_cutoff:DateTime64(3)}"


def test_pre_cutoff_user_and_session_ids_are_redacted_in_the_page_projection():
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=START,
        end_before=END,
        span_time_basis="span_end",
        retention_cutoff=START,
    )
    page_sql = _sqls(svc)[0]
    assert f"if({_GUARD}, t.user_id, NULL) AS user_id" in page_sql
    assert f"if({_GUARD}, t.session_id, NULL) AS session_id" in page_sql
    # The unguarded raw identifiers must not survive in the projection; they
    # only remain inside WHERE predicates bound to the cutoff.
    assert "t.user_id, t.session_id," not in page_sql


def test_unrestricted_end_keyed_reader_sees_identifiers_unchanged():
    svc = _service()
    svc.list_traces(project_id="p1", start_after=START, end_before=END, span_time_basis="span_end")
    page_sql = _sqls(svc)[0]
    assert "t.user_id AS user_id" in page_sql
    assert "t.session_id AS session_id" in page_sql
    assert "if(t.trace_start_time" not in page_sql


def test_metadata_filter_cannot_match_pre_cutoff_metadata():
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=START,
        end_before=END,
        filters=[Predicate(field="metadata", op="eq", value="secret", key="tenant_id")],
        span_time_basis="span_end",
        retention_cutoff=START,
    )
    page_sql, count_sql = _sqls(svc)
    for sql in (page_sql, count_sql):
        # The guard sits between the metadata trace arm and its span arm. The
        # span half — and the end-keyed trace selector — stay unguarded so an
        # old root can still qualify through its newer completed spans.
        meta_at = sql.index("mapContains(t.metadata_map")
        guard_at = sql.index(_GUARD, meta_at)
        span_arm_at = sql.index("t.trace_id IN (", meta_at)
        assert meta_at < guard_at < span_arm_at
        assert _GUARD not in sql[span_arm_at:]


def test_user_id_filter_and_search_identifiers_are_guarded():
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=START,
        end_before=END,
        user_id="user-old",
        search_query="session-old",
        span_time_basis="span_end",
        retention_cutoff=START,
    )
    page_sql = _sqls(svc)[0]
    assert f"(t.user_id = {{user_id:String}}) AND ({_GUARD})" in page_sql
    assert "t.session_id ILIKE {search_kw:String}" in page_sql
    assert f"t.user_id ILIKE {{search_kw:String}}) AND ({_GUARD})" in page_sql
    # trace_id/name search arms remain usable — they are not redacted fields.
    assert "t.trace_id ILIKE {search_kw:String} OR t.name ILIKE {search_kw:String}" in page_sql


def test_retention_guards_apply_to_both_reader_paths():
    """matching_trace_ids (used before paging) and list_traces must share the
    same scope, so a candidate can't pass one path and be filtered by the other."""
    svc = _service()
    kwargs = dict(
        project_id="p1",
        name=None,
        user_id=None,
        search_query=None,
        start_after=START,
        end_before=END,
        filters=[Predicate(field="metadata", op="eq", value="secret", key="tenant_id")],
        include_evaluations=False,
        span_time_basis="span_end",
        retention_cutoff=START,
    )
    svc.matching_trace_ids(trace_ids=["t1"], **kwargs)
    candidate_sql = svc._client.query.call_args.args[0]
    assert _GUARD in candidate_sql

    svc = _service()
    svc.list_traces(
        **{
            k: v
            for k, v in kwargs.items()
            if k not in ("name", "user_id", "search_query", "trace_ids")
        }
    )
    page_sql = _sqls(svc)[0]
    assert _GUARD in page_sql


# --- Timezone normalization -------------------------------------------------


def test_utc_aware_and_equivalent_offsets_bind_the_same_instants():
    from datetime import timezone as _tz

    aware_start = START.astimezone(_tz(timedelta(hours=5, minutes=30)))
    aware_end = END.astimezone(_tz(timedelta(hours=-7)))
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=aware_start,
        end_before=aware_end,
        span_time_basis="span_end",
        retention_cutoff=aware_start - timedelta(hours=2),
    )
    params = svc._client.query.call_args_list[0].kwargs["parameters"]
    assert params["start_after"] == START.replace(tzinfo=None)
    assert params["end_before"] == END.replace(tzinfo=None)
    assert params["scan_start_time"] == (START - MAX_ALERT_SPAN_LOOKBACK).replace(tzinfo=None)
    assert all(value.tzinfo is None for value in params.values() if hasattr(value, "tzinfo"))


def test_naive_input_is_bound_as_utc_without_conversion():
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=START.replace(tzinfo=None),
        end_before=END.replace(tzinfo=None),
        span_time_basis="span_end",
        retention_cutoff=(START - timedelta(hours=2)).replace(tzinfo=None),
    )
    params = svc._client.query.call_args_list[0].kwargs["parameters"]
    assert params["start_after"] == START.replace(tzinfo=None)
    assert params["end_before"] == END.replace(tzinfo=None)
    assert params["retention_cutoff"] == (START - timedelta(hours=2)).replace(tzinfo=None)


def test_dst_transition_instant_normalizes_to_the_same_utc_bound():
    from zoneinfo import ZoneInfo

    # 01:30 local on the spring-forward day exists in both offsets only in the
    # sense that the *instant* is what matters: a Europe/Berlin 02:30 CEST and a
    # UTC 00:30 are the same instant and must bind identically.
    utc_instant = datetime(2026, 3, 29, 0, 30, tzinfo=UTC)
    local_instant = utc_instant.astimezone(ZoneInfo("Europe/Berlin"))
    svc = _service()
    svc.list_traces(
        project_id="p1",
        start_after=local_instant,
        end_before=(utc_instant + timedelta(minutes=1)).astimezone(ZoneInfo("Europe/Berlin")),
        span_time_basis="span_end",
    )
    params = svc._client.query.call_args_list[0].kwargs["parameters"]
    assert params["start_after"] == datetime(2026, 3, 29, 0, 30)
    assert params["end_before"] == datetime(2026, 3, 29, 0, 31)
