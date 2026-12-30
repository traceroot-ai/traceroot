"""Unit tests for trace query endpoints.

Uses FastAPI TestClient with mocked dependencies — no ClickHouse needed.
"""

import asyncio
import copy
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from rest.routers.deps import ProjectAccessInfo, get_project_access
from rest.routers.internal import detectors
from rest.routers.public import traces_read as public_traces_read
from rest.routers.public.deps import AuthResult, authenticate_public_caller
from shared.config import settings

TRACE_LIST_ITEM = {
    "trace_id": "abc123",
    "project_id": "test-project",
    "name": "test-trace",
    "trace_start_time": datetime(2024, 1, 15, 12, 0, 0),
    "user_id": "user-1",
    "session_id": None,
    "span_count": 3,
    "duration_ms": 1500.0,
    "error_count": 0,
    "input": "hello",
    "output": "world",
}

TRACE_DETAIL = {
    "trace_id": "abc123",
    "project_id": "test-project",
    "name": "test-trace",
    "trace_start_time": datetime(2024, 1, 15, 12, 0, 0),
    "user_id": None,
    "session_id": None,
    "git_ref": None,
    "git_repo": None,
    "input": None,
    "output": None,
    "metadata": None,
    "spans": [
        {
            "span_id": "span-1",
            "trace_id": "abc123",
            "parent_span_id": None,
            "name": "root-span",
            "span_kind": "SPAN",
            "span_start_time": datetime(2024, 1, 15, 12, 0, 0),
            "span_end_time": datetime(2024, 1, 15, 12, 0, 1),
            "status": "OK",
            "status_message": None,
            "model_name": None,
            "cost": None,
            "input_tokens": None,
            "output_tokens": None,
            "total_tokens": None,
            "usage_details": {},
            "cost_details": {},
        }
    ],
}

# Full I/O payload returned by the dedicated per-span endpoint.
SPAN_IO = {
    "span_id": "span-1",
    "trace_id": "abc123",
    "input": '{"prompt": "hello"}',
    "output": '{"completion": "world"}',
    "metadata": '{"traceroot.span.path": ["root"]}',
}


@pytest.fixture()
def mock_trace_reader():
    """Mock TraceReaderService."""
    return MagicMock()


@pytest.fixture()
def mock_trace_discovery():
    """Mock TraceDiscoveryService.

    Distinct-value and metadata-key routes read from discovery, not the reader. Left
    unpatched they build a real service and open a real ClickHouse connection, so these
    tests pass or fail on whether a container happens to be listening.
    """
    return MagicMock()


@pytest.fixture()
def client(mock_trace_reader, mock_trace_discovery):
    """TestClient with mocked auth and trace services."""

    async def mock_get_access(project_id: str, x_user_id=None):
        # Mirror the validate-project-access contract (workspaceId + billingPlan)
        # so get_rate_limited_project_access stamps a real workspace for the
        # per-workspace rate limiter.
        return ProjectAccessInfo(
            project_id=project_id,
            user_id="test-user",
            role="ADMIN",
            workspace_id="ws-test",
            billing_plan="enterprise",
        )

    app.dependency_overrides[get_project_access] = mock_get_access

    import rest.routers.traces as traces_mod

    original = traces_mod.get_trace_reader_service
    original_discovery = traces_mod.get_trace_discovery_service
    traces_mod.get_trace_reader_service = lambda: mock_trace_reader
    traces_mod.get_trace_discovery_service = lambda: mock_trace_discovery

    yield TestClient(app)

    traces_mod.get_trace_reader_service = original
    traces_mod.get_trace_discovery_service = original_discovery


class TestTracesExist:
    def test_returns_true_when_traces_exist(self, client, mock_trace_reader):
        mock_trace_reader.has_traces.return_value = True
        response = client.get("/api/v1/projects/test-project/traces/exists")
        assert response.status_code == 200
        assert response.json() == {"exists": True}

    def test_returns_false_when_no_traces(self, client, mock_trace_reader):
        mock_trace_reader.has_traces.return_value = False
        response = client.get("/api/v1/projects/test-project/traces/exists")
        assert response.status_code == 200
        assert response.json() == {"exists": False}


class TestListTraces:
    def test_200(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [TRACE_LIST_ITEM],
            "meta": {"page": 0, "limit": 50, "total": 1},
        }
        response = client.get("/api/v1/projects/test-project/traces")
        assert response.status_code == 200
        data = response.json()
        assert len(data["data"]) == 1
        assert data["data"][0]["trace_id"] == "abc123"
        assert data["data"][0]["error_count"] == 0
        assert "status" not in data["data"][0]
        assert data["meta"]["total"] == 1

    def test_with_name_and_user_filters(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/traces?name=foo&user_id=bar")
        assert response.status_code == 200
        kw = mock_trace_reader.list_traces.call_args.kwargs
        assert kw["name"] == "foo"
        assert kw["user_id"] == "bar"

    def test_pagination(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 2, "limit": 10, "total": 25},
        }
        response = client.get("/api/v1/projects/test-project/traces?page=2&limit=10")
        assert response.status_code == 200
        kw = mock_trace_reader.list_traces.call_args.kwargs
        assert kw["page"] == 2
        assert kw["limit"] == 10

    def test_search_query(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/traces?search_query=abc")
        assert response.status_code == 200
        assert mock_trace_reader.list_traces.call_args.kwargs["search_query"] == "abc"

    def test_date_range_filters(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get(
            "/api/v1/projects/test-project/traces"
            "?start_after=2024-01-01T00:00:00"
            "&end_before=2024-01-31T23:59:59"
        )
        assert response.status_code == 200
        kw = mock_trace_reader.list_traces.call_args.kwargs
        assert kw["start_after"] == datetime(2024, 1, 1, 0, 0, 0)
        assert kw["end_before"] == datetime(2024, 1, 31, 23, 59, 59)

    def test_empty_result(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/traces")
        assert response.status_code == 200
        assert response.json()["data"] == []
        assert response.json()["meta"]["total"] == 0

    def test_service_error_returns_500(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.side_effect = Exception("ClickHouse down")
        response = client.get("/api/v1/projects/test-project/traces")
        assert response.status_code == 500

    def test_limit_validation_rejects_over_200(self, client, mock_trace_reader):
        response = client.get("/api/v1/projects/test-project/traces?limit=500")
        assert response.status_code == 422

    def test_page_validation_rejects_negative(self, client, mock_trace_reader):
        response = client.get("/api/v1/projects/test-project/traces?page=-1")
        assert response.status_code == 422


class TestListTracesTraceIds:
    """``?trace_ids=`` (repeatable): looks up a known, bounded set of traces —
    e.g. a signal's member traces — rather than filtering a scan."""

    def test_repeated_param_threads_the_list_to_the_service(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/traces?trace_ids=a&trace_ids=b")
        assert response.status_code == 200
        assert mock_trace_reader.list_traces.call_args.kwargs["trace_ids"] == ["a", "b"]

    def test_absent_param_threads_none(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/traces")
        assert response.status_code == 200
        assert mock_trace_reader.list_traces.call_args.kwargs["trace_ids"] is None

    def test_over_100_values_is_422(self, client, mock_trace_reader):
        params = [("trace_ids", f"t{i}") for i in range(101)]
        response = client.get("/api/v1/projects/test-project/traces", params=params)
        assert response.status_code == 422
        mock_trace_reader.list_traces.assert_not_called()

    def test_exactly_100_values_is_accepted(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        params = [("trace_ids", f"t{i}") for i in range(100)]
        response = client.get("/api/v1/projects/test-project/traces", params=params)
        assert response.status_code == 200
        assert len(mock_trace_reader.list_traces.call_args.kwargs["trace_ids"]) == 100

    def test_empty_value_is_422(self, client, mock_trace_reader):
        response = client.get("/api/v1/projects/test-project/traces", params=[("trace_ids", "")])
        assert response.status_code == 422
        mock_trace_reader.list_traces.assert_not_called()


class TestGetTrace:
    def test_200(self, client, mock_trace_reader):
        mock_trace_reader.get_trace.return_value = TRACE_DETAIL
        response = client.get("/api/v1/projects/test-project/traces/abc123")
        assert response.status_code == 200
        data = response.json()
        assert data["trace_id"] == "abc123"
        assert len(data["spans"]) == 1
        assert data["spans"][0]["span_id"] == "span-1"

    def test_404(self, client, mock_trace_reader):
        mock_trace_reader.get_trace.return_value = None
        response = client.get("/api/v1/projects/test-project/traces/nonexistent")
        assert response.status_code == 404

    def test_source_param_reaches_the_service(self, client, mock_trace_reader):
        mock_trace_reader.get_trace.return_value = TRACE_DETAIL
        response = client.get("/api/v1/projects/test-project/traces/abc123?source=detector")
        assert response.status_code == 200
        assert mock_trace_reader.get_trace.call_args.kwargs["source"] == "detector"

    def test_absent_source_passes_none(self, client, mock_trace_reader):
        mock_trace_reader.get_trace.return_value = TRACE_DETAIL
        response = client.get("/api/v1/projects/test-project/traces/abc123")
        assert response.status_code == 200
        assert mock_trace_reader.get_trace.call_args.kwargs["source"] is None

    def test_invalid_source_is_rejected(self, client, mock_trace_reader):
        response = client.get("/api/v1/projects/test-project/traces/abc123?source=banana")
        assert response.status_code == 422
        mock_trace_reader.get_trace.assert_not_called()

    def test_default_skeleton_io_is_null_and_no_bulk_query(self, client, mock_trace_reader):
        """Default (skeleton) projection: per-span I/O fields are present but null,
        and the bulk span-I/O query is NOT issued.

        The #1040 win is preserved by never *fetching* the heavy blobs on the
        default read; the null I/O keys are additive (a few bytes/span) so the
        shipped CLI's generated types keep finding the fields they declare.
        """
        mock_trace_reader.get_trace.return_value = copy.deepcopy(TRACE_DETAIL)
        response = client.get("/api/v1/projects/test-project/traces/abc123")
        assert response.status_code == 200
        span = response.json()["spans"][0]
        # I/O fields are present and null — the bulk read was skipped.
        assert span["input"] is None
        assert span["output"] is None
        assert span["metadata"] is None
        mock_trace_reader.get_trace_spans_io.assert_not_called()
        # Tree/display fields are still present.
        assert span["span_id"] == "span-1"
        assert span["parent_span_id"] is None
        assert "usage_details" in span
        assert "cost_details" in span

    def test_fields_full_merges_bulk_span_io(self, client, mock_trace_reader):
        """fields=full issues ONE bulk query and attaches per-span I/O."""
        mock_trace_reader.get_trace.return_value = copy.deepcopy(TRACE_DETAIL)
        mock_trace_reader.get_trace_spans_io.return_value = {
            "span-1": {"input": "the-in", "output": "the-out", "metadata": "the-meta"}
        }
        response = client.get("/api/v1/projects/test-project/traces/abc123?fields=full")
        assert response.status_code == 200
        span = response.json()["spans"][0]
        assert span["input"] == "the-in"
        assert span["output"] == "the-out"
        assert span["metadata"] == "the-meta"
        # One trace-scoped bulk query, all three columns requested.
        mock_trace_reader.get_trace_spans_io.assert_called_once()
        kw = mock_trace_reader.get_trace_spans_io.call_args.kwargs
        assert kw["project_id"] == "test-project"
        assert kw["trace_id"] == "abc123"
        assert set(kw["columns"]) == {"input", "output", "metadata"}

    def test_fields_io_requests_input_output_only(self, client, mock_trace_reader):
        """fields=io requests input+output (not metadata); metadata stays null."""
        mock_trace_reader.get_trace.return_value = copy.deepcopy(TRACE_DETAIL)
        mock_trace_reader.get_trace_spans_io.return_value = {
            "span-1": {"input": "the-in", "output": "the-out"}
        }
        response = client.get("/api/v1/projects/test-project/traces/abc123?fields=io")
        assert response.status_code == 200
        span = response.json()["spans"][0]
        assert span["input"] == "the-in"
        assert span["output"] == "the-out"
        assert span["metadata"] is None
        assert set(mock_trace_reader.get_trace_spans_io.call_args.kwargs["columns"]) == {
            "input",
            "output",
        }

    def test_fields_full_missing_span_in_map_serializes_null(self, client, mock_trace_reader):
        """A span absent from the bulk I/O map keeps null I/O (no 500)."""
        mock_trace_reader.get_trace.return_value = copy.deepcopy(TRACE_DETAIL)
        mock_trace_reader.get_trace_spans_io.return_value = {}  # span-1 absent
        response = client.get("/api/v1/projects/test-project/traces/abc123?fields=full")
        assert response.status_code == 200
        span = response.json()["spans"][0]
        assert span["input"] is None
        assert span["output"] is None
        assert span["metadata"] is None

    def test_unknown_fields_returns_400(self, client, mock_trace_reader):
        mock_trace_reader.get_trace.return_value = copy.deepcopy(TRACE_DETAIL)
        response = client.get("/api/v1/projects/test-project/traces/abc123?fields=bogus")
        assert response.status_code == 400
        assert "bogus" in response.json()["detail"]
        mock_trace_reader.get_trace_spans_io.assert_not_called()

    def test_trace_level_io_is_preserved(self, client, mock_trace_reader):
        """Trace-level input/output/metadata stay on the trace (only spans drop I/O)."""
        detail = {
            **TRACE_DETAIL,
            "input": "trace-input",
            "output": "trace-output",
            "metadata": "trace-metadata",
        }
        mock_trace_reader.get_trace.return_value = detail
        response = client.get("/api/v1/projects/test-project/traces/abc123")
        assert response.status_code == 200
        data = response.json()
        assert data["input"] == "trace-input"
        assert data["output"] == "trace-output"
        assert data["metadata"] == "trace-metadata"


class TestGetSpanIO:
    def test_200_returns_span_blobs(self, client, mock_trace_reader):
        mock_trace_reader.get_span_io.return_value = SPAN_IO
        response = client.get("/api/v1/projects/test-project/traces/abc123/spans/span-1/io")
        assert response.status_code == 200
        data = response.json()
        assert data == {
            "span_id": "span-1",
            "trace_id": "abc123",
            "input": '{"prompt": "hello"}',
            "output": '{"completion": "world"}',
            "metadata": '{"traceroot.span.path": ["root"]}',
        }

    def test_passes_through_path_params(self, client, mock_trace_reader):
        mock_trace_reader.get_span_io.return_value = SPAN_IO
        response = client.get("/api/v1/projects/test-project/traces/abc123/spans/span-1/io")
        assert response.status_code == 200
        kw = mock_trace_reader.get_span_io.call_args.kwargs
        assert kw["project_id"] == "test-project"
        assert kw["trace_id"] == "abc123"
        assert kw["span_id"] == "span-1"

    def test_404_for_unknown_span(self, client, mock_trace_reader):
        mock_trace_reader.get_span_io.return_value = None
        response = client.get("/api/v1/projects/test-project/traces/abc123/spans/missing/io")
        assert response.status_code == 404

    def test_500_on_service_error(self, client, mock_trace_reader):
        """An unexpected reader error maps to the controlled 500 contract."""
        mock_trace_reader.get_span_io.side_effect = RuntimeError("clickhouse down")
        response = client.get("/api/v1/projects/test-project/traces/abc123/spans/span-1/io")
        assert response.status_code == 500
        assert response.json()["detail"] == "Failed to get span I/O"

    def test_null_io_fields_serialize(self, client, mock_trace_reader):
        """A span row that exists but has empty I/O still returns 200 with nulls."""
        mock_trace_reader.get_span_io.return_value = {
            "span_id": "span-1",
            "trace_id": "abc123",
            "input": None,
            "output": None,
            "metadata": None,
        }
        response = client.get("/api/v1/projects/test-project/traces/abc123/spans/span-1/io")
        assert response.status_code == 200
        data = response.json()
        assert data["input"] is None
        assert data["output"] is None
        assert data["metadata"] is None

    def test_trace_with_multiple_spans(self, client, mock_trace_reader):
        detail = {
            **TRACE_DETAIL,
            "spans": [
                TRACE_DETAIL["spans"][0],
                {
                    **TRACE_DETAIL["spans"][0],
                    "span_id": "span-2",
                    "parent_span_id": "span-1",
                    "name": "child-span",
                    "span_kind": "LLM",
                    "model_name": "gpt-4o",
                    "cost": 0.005,
                    "input_tokens": 100,
                    "output_tokens": 50,
                    "total_tokens": 150,
                },
            ],
        }
        mock_trace_reader.get_trace.return_value = detail
        response = client.get("/api/v1/projects/test-project/traces/abc123")
        assert response.status_code == 200
        spans = response.json()["spans"]
        assert len(spans) == 2
        assert spans[1]["model_name"] == "gpt-4o"
        assert spans[1]["cost"] == 0.005


class TestDashboardKeepsSpanTreeMetadata:
    """The dashboard route MUST return the reader's span-path metadata subset.

    This is the delivery path the live-tree repair depends on: children are
    exported before their parents, so mid-run the client only reconnects the
    tree because these path attributes ride along on the skeleton. The public
    routes deliberately drop them (their contract is `metadata: null`), which
    makes "drop them on this route too, for consistency" an inviting cleanup —
    one that would silently reintroduce the orphaned-tree bug. These tests fail
    if anyone does that.
    """

    TREE_METADATA = '{"traceroot.span.ids_path":["root-id"],"traceroot.span.path":["root","child"]}'

    def _trace_with_tree_metadata(self):
        trace = copy.deepcopy(TRACE_DETAIL)
        trace["spans"][0]["metadata"] = self.TREE_METADATA
        return trace

    def test_default_skeleton_preserves_the_subset(self, client, mock_trace_reader):
        mock_trace_reader.get_trace.return_value = self._trace_with_tree_metadata()
        response = client.get("/api/v1/projects/test-project/traces/abc123")
        assert response.status_code == 200
        assert response.json()["spans"][0]["metadata"] == self.TREE_METADATA
        mock_trace_reader.get_trace_spans_io.assert_not_called()

    def test_fields_io_preserves_the_subset(self, client, mock_trace_reader):
        """`fields=io` does not request metadata, so the subset stays — the
        dashboard still needs it to build the tree."""
        mock_trace_reader.get_trace.return_value = self._trace_with_tree_metadata()
        mock_trace_reader.get_trace_spans_io.return_value = {
            "span-1": {"input": "the-in", "output": "the-out"}
        }
        response = client.get("/api/v1/projects/test-project/traces/abc123?fields=io")
        assert response.status_code == 200
        span = response.json()["spans"][0]
        assert span["input"] == "the-in"
        assert span["metadata"] == self.TREE_METADATA

    def test_fields_full_replaces_subset_with_the_real_blob(self, client, mock_trace_reader):
        mock_trace_reader.get_trace.return_value = self._trace_with_tree_metadata()
        mock_trace_reader.get_trace_spans_io.return_value = {
            "span-1": {"input": "i", "output": "o", "metadata": '{"user":"real-blob"}'}
        }
        response = client.get("/api/v1/projects/test-project/traces/abc123?fields=full")
        assert response.status_code == 200
        assert response.json()["spans"][0]["metadata"] == '{"user":"real-blob"}'


@pytest.fixture()
def free_plan_client(mock_trace_reader, mock_trace_discovery):
    """TestClient with free-plan billing for retention gate tests."""

    async def mock_get_access(project_id: str, x_user_id=None):
        return ProjectAccessInfo(
            project_id=project_id,
            user_id="test-user",
            role="ADMIN",
            workspace_id="ws-test",
            billing_plan="free",
        )

    app.dependency_overrides[get_project_access] = mock_get_access

    import rest.routers.traces as traces_mod

    original = traces_mod.get_trace_reader_service
    original_discovery = traces_mod.get_trace_discovery_service
    traces_mod.get_trace_reader_service = lambda: mock_trace_reader
    traces_mod.get_trace_discovery_service = lambda: mock_trace_discovery

    yield TestClient(app)

    traces_mod.get_trace_reader_service = original
    traces_mod.get_trace_discovery_service = original_discovery


def _now_naive():
    return datetime.now(UTC).replace(tzinfo=None)


class TestRetentionGate:
    """Retention access-window enforcement on trace endpoints."""

    def test_list_traces_clamps_default_query(self, free_plan_client, mock_trace_reader):
        """Default list (no start_after) clamps to the plan's cutoff."""
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = free_plan_client.get("/api/v1/projects/test-project/traces")
        assert response.status_code == 200
        kw = mock_trace_reader.list_traces.call_args.kwargs
        assert kw["start_after"] is not None

    def test_list_traces_clamps_when_start_after_outside_window(
        self, free_plan_client, mock_trace_reader
    ):
        """Old start_after is silently clamped to the retention cutoff."""
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        old = (_now_naive() - timedelta(days=30)).isoformat()
        response = free_plan_client.get(f"/api/v1/projects/test-project/traces?start_after={old}")
        assert response.status_code == 200
        kw = mock_trace_reader.list_traces.call_args.kwargs
        expected = _now_naive() - timedelta(days=15, hours=1)
        assert abs((kw["start_after"] - expected).total_seconds()) < 2

    def test_trace_ids_lookup_still_clamped_on_free_plan(self, free_plan_client, mock_trace_reader):
        """An id-only lookup is not a loophole around retention: a signal's older
        member traces stay out of reach on a finite-retention plan, same as any
        other read."""
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = free_plan_client.get("/api/v1/projects/test-project/traces?trace_ids=old-trace")
        assert response.status_code == 200
        kw = mock_trace_reader.list_traces.call_args.kwargs
        assert kw["start_after"] is not None

    def test_get_filter_values_clamps_when_outside_window(
        self, free_plan_client, mock_trace_discovery
    ):
        mock_trace_discovery.get_distinct_span_values.return_value = []
        old = (_now_naive() - timedelta(days=30)).isoformat()
        response = free_plan_client.get(
            f"/api/v1/projects/test-project/traces/filter-values/model_name?start_after={old}"
        )
        assert response.status_code == 200
        kw = mock_trace_discovery.get_distinct_span_values.call_args.kwargs
        expected = _now_naive() - timedelta(days=15, hours=1)
        assert abs((kw["start_after"] - expected).total_seconds()) < 2

    def test_get_trace_403_when_trace_outside_window(self, free_plan_client, mock_trace_reader):
        old_trace = {**TRACE_DETAIL, "trace_start_time": datetime(2020, 1, 1)}
        mock_trace_reader.get_trace.return_value = old_trace
        response = free_plan_client.get("/api/v1/projects/test-project/traces/old-trace")
        assert response.status_code == 403

    def test_get_trace_200_when_trace_in_window(self, free_plan_client, mock_trace_reader):
        recent_trace = {
            **TRACE_DETAIL,
            "trace_start_time": _now_naive() - timedelta(days=5),
        }
        mock_trace_reader.get_trace.return_value = recent_trace
        response = free_plan_client.get("/api/v1/projects/test-project/traces/recent-trace")
        assert response.status_code == 200

    def test_get_span_io_403_when_trace_outside_window(self, free_plan_client, mock_trace_reader):
        mock_trace_reader.get_trace_start_time.return_value = datetime(2020, 1, 1)
        mock_trace_reader.get_span_io.return_value = SPAN_IO
        response = free_plan_client.get(
            "/api/v1/projects/test-project/traces/old-trace/spans/span-1/io"
        )
        assert response.status_code == 403

    def test_get_span_io_200_when_trace_in_window(self, free_plan_client, mock_trace_reader):
        mock_trace_reader.get_trace_start_time.return_value = _now_naive() - timedelta(days=1)
        mock_trace_reader.get_span_io.return_value = SPAN_IO
        response = free_plan_client.get(
            "/api/v1/projects/test-project/traces/abc123/spans/span-1/io"
        )
        assert response.status_code == 200

    def test_get_span_io_403_when_root_missing_and_earliest_span_outside_window(
        self, free_plan_client, mock_trace_reader
    ):
        """A trace whose root span never arrived is judged by its earliest span, so a
        missing root does not let expired span I/O through."""
        mock_trace_reader.get_trace_start_time.return_value = None
        mock_trace_reader.get_trace_earliest_span_time.return_value = datetime(2020, 1, 1)
        mock_trace_reader.get_span_io.return_value = SPAN_IO
        response = free_plan_client.get(
            "/api/v1/projects/test-project/traces/old-trace/spans/span-1/io"
        )
        assert response.status_code == 403
        mock_trace_reader.get_span_io.assert_not_called()
        mock_trace_reader.get_trace_earliest_span_time.assert_called_once_with(
            "test-project", "old-trace", customer_only=False
        )

    def test_get_span_io_200_when_root_missing_and_earliest_span_in_window(
        self, free_plan_client, mock_trace_reader
    ):
        mock_trace_reader.get_trace_start_time.return_value = None
        mock_trace_reader.get_trace_earliest_span_time.return_value = _now_naive() - timedelta(
            days=1
        )
        mock_trace_reader.get_span_io.return_value = SPAN_IO
        response = free_plan_client.get(
            "/api/v1/projects/test-project/traces/abc123/spans/span-1/io"
        )
        assert response.status_code == 200

    def test_get_span_io_skips_fallback_when_root_present(
        self, free_plan_client, mock_trace_reader
    ):
        mock_trace_reader.get_trace_start_time.return_value = _now_naive() - timedelta(days=1)
        mock_trace_reader.get_span_io.return_value = SPAN_IO
        response = free_plan_client.get(
            "/api/v1/projects/test-project/traces/abc123/spans/span-1/io"
        )
        assert response.status_code == 200
        mock_trace_reader.get_trace_earliest_span_time.assert_not_called()


class TestSpanIoCustomerOnly:
    """``customer_only`` scopes the span I/O route's three reads to customer traffic.

    The trace viewer reads detector and agent traces through this route too, so the
    default stays unscoped. The save-a-trace-as-a-test-case write asks for the scope,
    since it picked the span from a customer-only trace read.
    """

    URL = "/api/v1/projects/test-project/traces/abc123/spans/span-1/io"

    @staticmethod
    def _rootless(reader):
        # No root yet, so the route also takes the earliest-span fallback: all three reads run.
        reader.get_trace_start_time.return_value = None
        reader.get_trace_earliest_span_time.return_value = _now_naive() - timedelta(days=1)
        reader.get_span_io.return_value = SPAN_IO

    def test_scopes_all_three_reads(self, free_plan_client, mock_trace_reader):
        self._rootless(mock_trace_reader)

        response = free_plan_client.get(self.URL, params={"customer_only": "true"})

        assert response.status_code == 200
        mock_trace_reader.get_trace_start_time.assert_called_once_with(
            "test-project", "abc123", customer_only=True
        )
        mock_trace_reader.get_trace_earliest_span_time.assert_called_once_with(
            "test-project", "abc123", customer_only=True
        )
        mock_trace_reader.get_span_io.assert_called_once_with(
            project_id="test-project", trace_id="abc123", span_id="span-1", customer_only=True
        )

    @pytest.mark.parametrize("params", [{}, {"customer_only": "false"}], ids=["omitted", "false"])
    def test_reads_every_source_by_default(self, free_plan_client, mock_trace_reader, params):
        self._rootless(mock_trace_reader)

        response = free_plan_client.get(self.URL, params=params)

        assert response.status_code == 200
        mock_trace_reader.get_trace_start_time.assert_called_once_with(
            "test-project", "abc123", customer_only=False
        )
        mock_trace_reader.get_trace_earliest_span_time.assert_called_once_with(
            "test-project", "abc123", customer_only=False
        )
        mock_trace_reader.get_span_io.assert_called_once_with(
            project_id="test-project", trace_id="abc123", span_id="span-1", customer_only=False
        )

    def test_a_value_that_is_not_a_boolean_is_refused(self, client, mock_trace_reader):
        response = client.get(self.URL, params={"customer_only": "user"})

        assert response.status_code == 422
        mock_trace_reader.get_span_io.assert_not_called()


class _OneSpanTwoSources:
    """A spans table holding one span twice: written by customer traffic, then a newer
    row with the same span ID under an internal source (a detector or agent trace).

    Answers the span I/O route's reads as ClickHouse would, keeping only customer rows
    when the query carries the reader's customer-traffic clause (``source = 'user'``).
    ``scoped`` records, per query, whether it carried that clause.
    """

    # Oldest first: each read's ORDER BY ch_update_time DESC picks the last match.
    ROWS = (
        {"source": "user", "input": "the customer's input"},
        {"source": "detector", "input": "an internal span's input"},
    )

    def __init__(self):
        self.scoped: list[bool] = []

    def query(self, query: str, parameters: dict):
        customer_only = "source = 'user'" in query
        self.scoped.append(customer_only)
        rows = [r for r in self.ROWS if r["source"] == "user"] if customer_only else self.ROWS
        if "isNull(parent_span_id)" in query:
            return SimpleNamespace(result_rows=[(None,)])  # no root yet
        if "SELECT span_id, trace_id, input, output, metadata" in query:
            latest = rows[-1]
            return SimpleNamespace(
                result_rows=[(parameters["span_id"], "abc123", latest["input"], None, None)]
            )
        if "minOrNull(span_start_time)" in query:
            return SimpleNamespace(result_rows=[(_now_naive() - timedelta(days=1),)])
        raise AssertionError(f"unexpected query: {query}")


class TestSpanIoCustomerOnlyThroughTheReader:
    """Regression for the saved input: the real reader over a fake spans table, so the
    scope is proved where it is applied, in the reader's SQL."""

    URL = TestSpanIoCustomerOnly.URL

    @pytest.fixture()
    def table(self, free_plan_client, monkeypatch):
        import rest.routers.traces as traces_mod
        from rest.services.trace_reader import TraceReaderService

        table = _OneSpanTwoSources()
        with patch("rest.services.trace_reader.get_clickhouse_client", return_value=table):
            service = TraceReaderService()
        monkeypatch.setattr(traces_mod, "get_trace_reader_service", lambda: service)
        return table

    def test_a_newer_internal_row_cannot_supply_the_input(self, free_plan_client, table):
        response = free_plan_client.get(self.URL, params={"customer_only": "true"})

        assert response.status_code == 200
        assert response.json()["input"] == "the customer's input"
        # Root lookup, earliest-span fallback, span I/O: each carried the clause.
        assert table.scoped == [True, True, True]

    def test_the_default_still_reads_the_newest_row_from_any_source(self, free_plan_client, table):
        response = free_plan_client.get(self.URL)

        assert response.status_code == 200
        assert response.json()["input"] == "an internal span's input"
        assert table.scoped == [False, False, False]


class TestRetentionGateEnterprise:
    """Enterprise plan has no retention limit — uses the main client fixture (enterprise)."""

    def test_enterprise_list_no_clamp(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/traces")
        assert response.status_code == 200
        kw = mock_trace_reader.list_traces.call_args.kwargs
        assert kw["start_after"] is None

    def test_enterprise_old_start_after_passes(self, client, mock_trace_reader):
        mock_trace_reader.list_traces.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get(
            "/api/v1/projects/test-project/traces?start_after=2020-01-01T00:00:00"
        )
        assert response.status_code == 200

    def test_enterprise_old_trace_accessible(self, client, mock_trace_reader):
        old_trace = {**TRACE_DETAIL, "trace_start_time": datetime(2020, 1, 1)}
        mock_trace_reader.get_trace.return_value = old_trace
        response = client.get("/api/v1/projects/test-project/traces/old")
        assert response.status_code == 200


class TestBlockingReadsRunOffTheEventLoop:
    """The synchronous ClickHouse reads must be handed to a worker thread.

    Nothing observable changes when this regresses. The endpoint returns the same body
    with the same status; the only difference is that the whole process's event loop is
    parked for the duration of the query, so every other in-flight request stalls behind
    it (one uvicorn worker, one replica — there is no second process to absorb it). That
    makes it exactly the kind of change a later refactor drops without noticing.

    What IS observable is where the blocking call runs. Work handed to
    ``asyncio.to_thread`` executes on a worker thread, which has no running event loop,
    while a call awaited inline executes on the loop thread itself — so asking for the
    running loop from inside the mocked service call distinguishes the two directly.
    """

    @staticmethod
    def _loop_visible_to(recorder: list[bool], result):
        """Service stub recording whether it ran somewhere an event loop was running."""

        def _call(*_args, **_kwargs):
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                recorder.append(False)
            else:
                recorder.append(True)
            return result

        return _call

    def test_the_sentinel_would_catch_a_call_left_on_the_loop(self):
        """Guard on the guard: the two tests below only mean something if this stub
        reports True when it really does run on the event loop."""
        ran_on_loop: list[bool] = []
        stub = self._loop_visible_to(ran_on_loop, None)

        async def call_inline():
            stub()

        asyncio.run(call_inline())

        assert ran_on_loop == [True]

    def test_list_traces_reads_off_the_loop(self, client, mock_trace_reader):
        ran_on_loop: list[bool] = []
        mock_trace_reader.list_traces.side_effect = self._loop_visible_to(
            ran_on_loop,
            {"data": [], "meta": {"page": 0, "limit": 50, "total": 0}},
        )

        response = client.get("/api/v1/projects/test-project/traces")

        assert response.status_code == 200
        assert ran_on_loop == [False]

    def test_metadata_keys_reads_off_the_loop(self, client, mock_trace_discovery):
        ran_on_loop: list[bool] = []
        mock_trace_discovery.get_distinct_metadata_keys.side_effect = self._loop_visible_to(
            ran_on_loop, []
        )

        response = client.get("/api/v1/projects/test-project/traces/metadata-keys")

        assert response.status_code == 200
        assert ran_on_loop == [False]

    @pytest.mark.parametrize(
        "path",
        [
            "/api/v1/projects/test-project/traces/abc123?fields=full",
            "/api/v1/public/traces/abc123?fields=full",
            "/api/v1/public/traces/abc123/export",
        ],
    )
    def test_whole_trace_reads_off_the_loop(self, client, mock_trace_reader, monkeypatch, path):
        monkeypatch.setattr(
            public_traces_read, "get_trace_reader_service", lambda: mock_trace_reader
        )
        app.dependency_overrides[authenticate_public_caller] = lambda: AuthResult(
            project_id="test-project",
            workspace_id="ws-test",
            billing_plan="enterprise",
            ingestion_blocked=False,
        )
        ran_on_loop: list[bool] = []
        mock_trace_reader.get_trace.side_effect = self._loop_visible_to(
            ran_on_loop, copy.deepcopy(TRACE_DETAIL)
        )
        mock_trace_reader.get_trace_spans_io.side_effect = self._loop_visible_to(ran_on_loop, {})

        response = client.get(path)

        assert response.status_code == 200
        assert ran_on_loop == [False, False]

    def test_spans_jsonl_reads_off_the_loop(self, client, monkeypatch):
        monkeypatch.setattr(settings, "internal_api_secret", "test-secret")
        ran_on_loop: list[bool] = []
        ch = MagicMock()
        ch.query.side_effect = self._loop_visible_to(
            ran_on_loop, MagicMock(column_names=["span_id"], result_rows=[("span-1",)])
        )
        monkeypatch.setattr(detectors, "get_clickhouse_client", lambda: ch)

        response = client.get(
            "/api/v1/internal/traces/abc123/spans-jsonl",
            params={"project_id": "test-project"},
            headers={"X-Internal-Secret": "test-secret"},
        )

        assert response.status_code == 200
        assert response.text == '{"span_id": "span-1"}'
        assert ran_on_loop == [False]

    def test_a_read_that_raises_in_the_worker_thread_still_maps_to_500(
        self, client, mock_trace_reader
    ):
        """The thread hop must not swallow or reshape the failure: the exception has to
        propagate back out of the await and into the handler's own except block."""
        mock_trace_reader.list_traces.side_effect = Exception("ClickHouse down")

        response = client.get("/api/v1/projects/test-project/traces")

        assert response.status_code == 500
        assert response.json()["detail"] == "Failed to list traces"

    def test_a_bad_predicate_is_rejected_before_any_thread_is_taken(
        self, client, mock_trace_reader
    ):
        """Filter parsing stays in front of the hop, so a malformed predicate is a 422
        and never costs a worker thread or a query."""
        response = client.get("/api/v1/projects/test-project/traces?filters=not-json")

        assert response.status_code == 422
        mock_trace_reader.list_traces.assert_not_called()
