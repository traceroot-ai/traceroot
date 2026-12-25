"""Alert trace lists discover filter options from the SAME end-keyed population.

The filter-value and metadata-key dropdowns are fed by a separate scan from the
trace list. When the list is opened from an alert (``span_time_basis=span_end``),
that scan must also select completed spans by end time, with the plan retention
cutoff bounding the lookback — otherwise a value/key found only on a span that
started before the window cannot be picked from the UI.
"""

from datetime import UTC, datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest

from rest.services import trace_discovery as td

START = datetime(2026, 7, 1, 12, 0, tzinfo=UTC)
END = START + timedelta(minutes=1)


def _service():
    svc = td.TraceDiscoveryService.__new__(td.TraceDiscoveryService)
    svc._client = MagicMock()
    svc._discovery_cache = {}
    result = MagicMock()
    result.result_rows = [("gpt-4", 3)]
    svc._client.query.return_value = result
    return svc


def _sql(svc):
    return svc._client.query.call_args.args[0]


def _params(svc):
    return svc._client.query.call_args.kwargs["parameters"]


def test_span_end_discovery_selects_completed_spans_with_the_retention_cap():
    svc = _service()
    svc.get_distinct_span_values(
        "p1",
        "model_name",
        START,
        END,
        span_time_basis="span_end",
        retention_cutoff=START,
    )
    sql, params = _sql(svc), _params(svc)
    assert "span_end_time >= {start_after:DateTime64(3)}" in sql
    assert "span_end_time < {end_before:DateTime64(3)}" in sql
    assert "span_start_time >= {scan_start_time:DateTime64(3)}" in sql
    assert "source = 'user'" in sql
    assert sql.index("LIMIT 1 BY project_id, trace_id, span_id") < sql.index(
        "span_end_time >= {start_after"
    )
    assert params["scan_start_time"] == START.replace(tzinfo=None)
    assert params["span_time_basis"] == "span_end"


def test_discovery_cache_keys_distinguish_start_and_end_bases():
    svc = _service()
    svc.get_distinct_span_values("p1", "model_name", START, END)
    svc.get_distinct_span_values("p1", "model_name", START, END, span_time_basis="span_end")
    assert svc._client.query.call_count == 2
    assert "span_end_time >= {start_after:DateTime64(3)}" in _sql(svc)  # last call was span_end
    assert len(svc._discovery_cache) == 2


def test_metadata_discovery_uses_both_end_keyed_halves():
    svc = _service()
    svc.get_distinct_metadata_keys(
        "p1", START, END, span_time_basis="span_end", retention_cutoff=START
    )
    sql, params = _sql(svc), _params(svc)
    assert sql.count("span_end_time >= {start_after:DateTime64(3)}") >= 1
    assert "trace_start_time >= {trace_scan_start_time:DateTime64(3)}" in sql
    assert "source = 'user'" in sql
    assert params["trace_scan_start_time"] == START.replace(tzinfo=None)


def test_default_discovery_is_unchanged():
    svc = _service()
    svc.get_distinct_span_values("p1", "model_name", START, END)
    sql, params = _sql(svc), _params(svc)
    assert "span_start_time >= {start_after:DateTime64(3)}" in sql
    assert "span_end_time >= {start_after" not in sql
    assert "scan_start_time" not in params


class TestDiscoveryCacheIsolatedByRetentionCutoff:
    """The discovery cache is keyed by the effective retention cutoff, so a plan
    downgrade cannot reuse an answer computed from a less-restricted scan."""

    @staticmethod
    def _rows(svc, **kwargs):
        return svc.get_distinct_span_values("p1", "model_name", START, END, **kwargs)

    def test_different_cutoffs_do_not_share_a_cached_answer(self):
        svc = _service()
        self._rows(svc, span_time_basis="span_end", retention_cutoff=START - timedelta(days=30))
        self._rows(svc, span_time_basis="span_end", retention_cutoff=START - timedelta(days=15))
        assert svc._client.query.call_count == 2
        assert len(svc._discovery_cache) == 2

    def test_unrestricted_answer_is_not_reused_by_a_finite_retention_reader(self):
        svc = _service()
        self._rows(svc, span_time_basis="span_end")  # enterprise: no cutoff
        assert svc._client.query.call_count == 1
        self._rows(svc, span_time_basis="span_end", retention_cutoff=START - timedelta(days=30))
        assert svc._client.query.call_count == 2
        # Both discovery surfaces carry the cutoff in their key.
        assert all(len(key) == 6 for key in svc._discovery_cache)

    def test_metadata_keys_are_isolated_by_cutoff_too(self):
        svc = _service()
        svc.get_distinct_metadata_keys(
            "p1",
            START,
            END,
            span_time_basis="span_end",
            retention_cutoff=START - timedelta(days=30),
        )
        svc.get_distinct_metadata_keys(
            "p1",
            START,
            END,
            span_time_basis="span_end",
            retention_cutoff=START - timedelta(days=15),
        )
        assert svc._client.query.call_count == 2
        assert len(svc._discovery_cache) == 2

    def test_equivalent_normalized_cutoffs_share_one_entry(self):
        # Same instant expressed in two offsets, and a sub-minute jitter, must
        # quantize to the same normalized key rather than bypass the cache.
        cutoff = datetime(2026, 6, 1, 11, 0, 0, tzinfo=UTC)
        other_offset = cutoff.astimezone(timezone(timedelta(hours=5, minutes=30)))
        svc = _service()
        self._rows(svc, span_time_basis="span_end", retention_cutoff=cutoff)
        self._rows(svc, span_time_basis="span_end", retention_cutoff=other_offset)
        self._rows(
            svc,
            span_time_basis="span_end",
            retention_cutoff=cutoff + timedelta(seconds=42),
        )
        assert svc._client.query.call_count == 1
        assert len(svc._discovery_cache) == 1

    def test_span_start_caching_behavior_is_unchanged(self):
        svc = _service()
        self._rows(svc)
        self._rows(svc)
        assert svc._client.query.call_count == 1
        assert len(svc._discovery_cache) == 1
        key = next(iter(svc._discovery_cache))
        assert key[-1] is None  # no cutoff for the dashboard's start basis


@pytest.mark.parametrize("route", ["filter-values/model_name", "metadata-keys"])
def test_router_threads_end_basis_and_cutoff_into_discovery(route):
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
            billing_plan="free",
        )

    app.dependency_overrides[get_project_access] = access
    discovery = MagicMock()
    if route.startswith("filter-values"):
        discovery.get_distinct_span_values.return_value = []
    else:
        discovery.get_distinct_metadata_keys.return_value = []
    original = traces_mod.get_trace_discovery_service
    traces_mod.get_trace_discovery_service = lambda: discovery
    try:
        client = TestClient(app)
        resp = client.get(
            f"/api/v1/projects/p1/traces/{route}",
            params={
                "start_after": START.isoformat(),
                "end_before": END.isoformat(),
                "span_time_basis": "span_end",
            },
        )
        assert resp.status_code == 200
        kw = (
            discovery.get_distinct_span_values.call_args.kwargs
            if route.startswith("filter-values")
            else discovery.get_distinct_metadata_keys.call_args.kwargs
        )
        assert kw["span_time_basis"] == "span_end"
        assert kw["retention_cutoff"] is not None
    finally:
        traces_mod.get_trace_discovery_service = original
        app.dependency_overrides.clear()
