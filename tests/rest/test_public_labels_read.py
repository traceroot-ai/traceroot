"""The public label feed: keyset paging over the label service, trace eligibility in ClickHouse.

The label service is a respx fake that keeps rows in memory and pages them the way
the internal route does (``(create_time, id)`` ascending, one extra row for
``hasMore``). The trace reader is a fake ``matching_trace_ids`` that knows each
trace's project, start time and whether it is an evaluation trace, so a test can
see that the router passes the retention cutoff and leaves evaluations out.
"""

import base64
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock
from urllib.parse import parse_qs, urlparse

import pytest
import respx
from fastapi.testclient import TestClient
from httpx import Response

from rest.main import app
from rest.routers.public.deps import AuthResult, authenticate_public_caller
from shared.config import settings

_PUBLIC = "/api/v1/public/labels"
_FEED = "/api/internal/labels/feed"
_NOW = datetime.now(UTC).replace(tzinfo=None)


def _ts(dt: datetime) -> str:
    return dt.isoformat(timespec="microseconds")


def _label(
    label_id: str,
    trace_id: str,
    created: datetime,
    *,
    project: str = "proj-a",
    span_id: str = "",
    value: str = "correct",
    source: str = "SDK",
) -> dict:
    return {
        "projectId": project,
        "id": label_id,
        "traceId": trace_id,
        "spanId": span_id,
        "value": value,
        "source": source,
        "createTime": _ts(created),
        # Stored on the row, never served.
        "authorId": "end-user-7",
    }


class FakeLabelService:
    """In-memory stand-in for GET /api/internal/labels/feed."""

    def __init__(self) -> None:
        self.rows: list[dict] = []
        self.requests: list[dict[str, list[str]]] = []

    def __call__(self, request):
        assert request.headers["X-Internal-Secret"] == "test-secret"
        query = parse_qs(urlparse(str(request.url)).query)
        self.requests.append(query)
        one = {key: values[0] for key, values in query.items()}
        rows = [row for row in self.rows if row["projectId"] == one["projectId"]]
        if "traceId" in query:
            rows = [row for row in rows if row["traceId"] in query["traceId"]]
        if "value" in one:
            rows = [row for row in rows if row["value"] == one["value"]]
        if "createdAfter" in one:
            rows = [row for row in rows if row["createTime"] >= one["createdAfter"]]
        if "createdBefore" in one:
            rows = [row for row in rows if row["createTime"] < one["createdBefore"]]
        if "afterTime" in one:
            after = (one["afterTime"], one["afterId"])
            rows = [row for row in rows if (row["createTime"], row["id"]) > after]
        rows.sort(key=lambda row: (row["createTime"], row["id"]))
        limit = int(one["limit"])
        page = [
            {
                k: v
                for k, v in row.items()
                if k in {"id", "traceId", "spanId", "value", "source", "createTime"}
            }
            for row in rows[:limit]
        ]
        return Response(200, json={"labels": page, "hasMore": len(rows) > limit})


class FakeTraces:
    """``matching_trace_ids`` over a small trace table."""

    def __init__(self) -> None:
        # trace id -> (project, start time, is evaluation)
        self.traces: dict[str, tuple[str, datetime, bool]] = {}
        self.calls: list[dict] = []

    def add(self, trace_id, *, project="proj-a", age_days=1, evaluation=False):
        self.traces[trace_id] = (project, _NOW - timedelta(days=age_days), evaluation)

    def matching_trace_ids(self, trace_ids, **scope):
        self.calls.append({"trace_ids": trace_ids, **scope})
        assert trace_ids, "an empty batch would lift the trace filter"
        start_after = scope["start_after"]
        return [
            trace_id
            for trace_id in trace_ids
            if trace_id in self.traces
            and self.traces[trace_id][0] == scope["project_id"]
            and (start_after is None or self.traces[trace_id][1] >= start_after)
            and (scope["include_evaluations"] or not self.traces[trace_id][2])
        ]


@pytest.fixture()
def labels(monkeypatch):
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")
    service = FakeLabelService()
    with respx.mock(assert_all_called=False) as router:
        router.get(f"{settings.traceroot_ui_url.rstrip('/')}{_FEED}").mock(side_effect=service)
        yield service


@pytest.fixture()
def traces(monkeypatch):
    fake = FakeTraces()
    reader = MagicMock()
    reader.matching_trace_ids.side_effect = fake.matching_trace_ids
    monkeypatch.setattr("rest.routers.public.labels_read.get_trace_reader_service", lambda: reader)
    return fake


def _client(project_id="proj-a", plan="free") -> TestClient:
    access = AuthResult(
        project_id=project_id, workspace_id="ws", billing_plan=plan, ingestion_blocked=False
    )
    app.dependency_overrides[authenticate_public_caller] = lambda: access
    return TestClient(app)


@pytest.fixture()
def client():
    return _client()


def _ids(body: dict) -> list[str]:
    return [item["id"] for item in body["data"]]


def _read_all(client: TestClient, **params) -> tuple[list[str], int]:
    seen: list[str] = []
    pages = 0
    cursor = None
    while True:
        query = {**params, **({"cursor": cursor} if cursor else {})}
        body = client.get(_PUBLIC, params=query).json()
        pages += 1
        seen += _ids(body)
        cursor = body["next_cursor"]
        if cursor is None:
            return seen, pages
        assert pages < 50, "the feed must end"


def test_serves_trace_and_span_labels_without_author(client, labels, traces):
    traces.add("t1")
    labels.rows += [
        _label("l1", "t1", _NOW - timedelta(hours=2), source="HUMAN"),
        _label("l2", "t1", _NOW - timedelta(hours=1), span_id="s1", value="wrong"),
    ]
    response = client.get(_PUBLIC)
    assert response.status_code == 200
    created = [_NOW - timedelta(hours=2), _NOW - timedelta(hours=1)]
    assert response.json() == {
        "data": [
            {
                "id": "l1",
                "trace_id": "t1",
                "span_id": None,
                "value": "correct",
                "source": "human",
                "create_time": created[0].isoformat(timespec="microseconds") + "Z",
            },
            {
                "id": "l2",
                "trace_id": "t1",
                "span_id": "s1",
                "value": "wrong",
                "source": "sdk",
                "create_time": created[1].isoformat(timespec="microseconds") + "Z",
            },
        ],
        "next_cursor": None,
    }
    assert "author" not in response.text


def test_reads_only_the_callers_project(labels, traces):
    traces.add("ta", project="proj-a")
    traces.add("tb", project="proj-b")
    labels.rows += [
        _label("la", "ta", _NOW - timedelta(hours=1), project="proj-a"),
        _label("lb", "tb", _NOW - timedelta(hours=1), project="proj-b"),
        # A label in A that names B's trace id: the trace check is project-scoped too.
        _label("lx", "tb", _NOW - timedelta(minutes=30), project="proj-a"),
    ]
    assert _ids(_client("proj-a").get(_PUBLIC).json()) == ["la"]
    assert labels.requests[-1]["projectId"] == ["proj-a"]
    assert {call["project_id"] for call in traces.calls} == {"proj-a"}
    assert _ids(_client("proj-b").get(_PUBLIC).json()) == ["lb"]
    assert labels.requests[-1]["projectId"] == ["proj-b"]


def test_hides_evaluation_out_of_retention_and_orphaned_traces(client, labels, traces):
    traces.add("live", age_days=1)
    traces.add("eval", evaluation=True)
    traces.add("old", age_days=60)  # Free plan retention is shorter.
    base = _NOW - timedelta(hours=1)
    labels.rows += [
        _label("ok", "live", base),
        _label("on-eval", "eval", base + timedelta(seconds=1)),
        _label("on-old", "old", base + timedelta(seconds=2)),
        _label("orphan", "gone", base + timedelta(seconds=3)),
    ]
    assert _ids(client.get(_PUBLIC).json()) == ["ok"]
    call = traces.calls[0]
    assert call["include_evaluations"] is False
    assert call["start_after"] is not None
    assert call["filters"] == []


def test_enterprise_has_no_retention_cutoff(labels, traces):
    traces.add("old", age_days=400)
    labels.rows.append(_label("l1", "old", _NOW - timedelta(hours=1)))
    assert _ids(_client(plan="enterprise").get(_PUBLIC).json()) == ["l1"]
    assert traces.calls[0]["start_after"] is None


def test_pagination_is_stable_under_equal_create_time(client, labels, traces):
    traces.add("t1")
    same = _NOW - timedelta(hours=1)
    labels.rows += [_label(f"l{i:02d}", "t1", same) for i in range(7)]
    seen, pages = _read_all(client, limit=2)
    assert seen == [f"l{i:02d}" for i in range(7)]
    assert pages == 4


def test_rows_a_microsecond_apart_keep_their_order(client, labels, traces):
    traces.add("t1")
    base = _NOW.replace(microsecond=1000) - timedelta(hours=1)
    # Same millisecond; ids sort the other way, so only the microseconds order them.
    labels.rows += [
        _label("b", "t1", base),
        _label("a", "t1", base + timedelta(microseconds=1)),
    ]
    first = client.get(_PUBLIC, params={"limit": 1}).json()
    assert _ids(first) == ["b"]
    second = client.get(_PUBLIC, params={"limit": 1, "cursor": first["next_cursor"]}).json()
    assert _ids(second) == ["a"]


def test_created_after_picks_up_a_late_label_on_an_old_trace(client, labels, traces):
    traces.add("old-trace", age_days=5)
    traces.add("new-trace", age_days=0)
    labels.rows += [
        _label("early", "new-trace", _NOW - timedelta(days=2)),
        _label("late", "old-trace", _NOW - timedelta(minutes=5)),
    ]
    since = (_NOW - timedelta(hours=1)).replace(tzinfo=UTC).isoformat()
    assert _ids(client.get(_PUBLIC, params={"created_after": since}).json()) == ["late"]
    sent = labels.requests[-1]["createdAfter"][0]
    assert sent == _ts(_NOW - timedelta(hours=1))


def test_bounds_value_and_trace_filters_reach_the_label_service(client, labels, traces):
    traces.add("t1")
    traces.add("t2")
    base = _NOW - timedelta(hours=3)
    labels.rows += [
        _label("a", "t1", base, value="good"),
        _label("b", "t2", base + timedelta(hours=1), value="good"),
        _label("c", "t1", base + timedelta(hours=1), value="bad"),
        _label("d", "t1", base + timedelta(hours=2), value="good"),
    ]
    params = {
        "trace_id": ["t1"],
        "value": "good",
        "created_after": "2000-01-01T00:00:00+02:00",
        "created_before": (base + timedelta(hours=2)).isoformat(),
    }
    assert _ids(client.get(_PUBLIC, params=params).json()) == ["a"]
    sent = labels.requests[-1]
    assert sent["traceId"] == ["t1"]
    assert sent["value"] == ["good"]
    assert sent["createdAfter"] == ["1999-12-31T22:00:00.000000"]
    assert sent["createdBefore"] == [_ts(base + timedelta(hours=2))]


def test_short_page_still_advances_the_cursor(client, labels, traces):
    traces.add("live")
    base = _NOW - timedelta(hours=1)
    labels.rows += [_label(f"x{i}", "gone", base + timedelta(seconds=i)) for i in range(6)]
    labels.rows.append(_label("y", "live", base + timedelta(seconds=10)))
    first = client.get(_PUBLIC, params={"limit": 2}).json()
    # Two reads of two rows each, all orphaned: an empty page that still moves on.
    assert first["data"] == []
    assert first["next_cursor"] is not None
    assert len(labels.requests) == 2
    assert labels.requests[1]["limit"] == ["2"]
    seen, _ = _read_all(client, limit=2)
    assert seen == ["y"]


def test_top_up_read_fills_the_page_and_scans_at_most_twice_the_limit(client, labels, traces):
    traces.add("live")
    base = _NOW - timedelta(hours=1)
    labels.rows += [
        _label("a", "live", base),
        _label("b", "gone", base + timedelta(seconds=1)),
        _label("c", "gone", base + timedelta(seconds=2)),
        _label("d", "live", base + timedelta(seconds=3)),
        _label("e", "live", base + timedelta(seconds=4)),
        _label("f", "live", base + timedelta(seconds=5)),
    ]
    body = client.get(_PUBLIC, params={"limit": 3}).json()
    assert _ids(body) == ["a", "d", "e"]
    # First read 3 rows (a, b, c), kept 1; one top-up of the 2 still missing (d, e).
    assert [r["limit"] for r in labels.requests] == [["3"], ["2"]]
    rest = client.get(_PUBLIC, params={"limit": 3, "cursor": body["next_cursor"]}).json()
    assert _ids(rest) == ["f"]
    assert rest["next_cursor"] is None


def test_next_cursor_is_null_only_when_the_scan_is_exhausted(client, labels, traces):
    traces.add("t1")
    labels.rows += [_label(f"l{i}", "t1", _NOW - timedelta(hours=1, seconds=-i)) for i in range(2)]
    full = client.get(_PUBLIC, params={"limit": 2}).json()
    assert _ids(full) == ["l0", "l1"]
    assert full["next_cursor"] is None
    labels.rows.clear()
    assert client.get(_PUBLIC).json() == {"data": [], "next_cursor": None}
    assert len(traces.calls) == 1  # No trace check for an empty page.


@pytest.mark.parametrize(
    "params",
    [
        {"limit": 501},
        {"limit": 0},
        {"trace_id": [f"t{i}" for i in range(101)]},
        {"trace_id": ["x" * 129]},
        {"value": "v" * 101},
        {"cursor": "not base64!"},
        {"cursor": base64.urlsafe_b64encode(b"2026-01-01|id").decode()},
        {"cursor": base64.urlsafe_b64encode(b"2026-13-01T00:00:00.000000|id").decode()},
        {"cursor": base64.urlsafe_b64encode(b"2026-01-01T00:00:00.000000|").decode()},
        {"created_after": "yesterday"},
        {"value": ""},
        {"value": "   "},
        {"value": " good"},
        {"value": "good\t"},
        # Aware times that have no UTC equivalent.
        {"created_after": "0001-01-01T00:00:00+05:00"},
        {"created_before": "9999-12-31T23:59:59-05:00"},
    ],
)
def test_out_of_range_requests_are_422(client, labels, traces, params):
    response = client.get(_PUBLIC, params=params)
    assert response.status_code == 422
    assert labels.requests == []


def test_hundred_trace_ids_are_allowed(client, labels, traces):
    response = client.get(_PUBLIC, params={"trace_id": [f"t{i}" for i in range(100)]})
    assert response.status_code == 200
    assert len(labels.requests[0]["traceId"]) == 100


def test_label_service_failure_is_503(client, monkeypatch, traces):
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")
    with respx.mock() as router:
        router.get(f"{settings.traceroot_ui_url.rstrip('/')}{_FEED}").mock(
            return_value=Response(500, json={"error": "boom"})
        )
        response = client.get(_PUBLIC)
    assert response.status_code == 503
    assert response.json()["detail"] == "Label service error"


def test_malformed_label_service_time_is_503(client, labels, traces):
    traces.add("t1")
    labels.rows.append({**_label("l1", "t1", _NOW), "createTime": "2026-01-01T00:00:00Z"})
    assert client.get(_PUBLIC).status_code == 503


def test_trace_check_failure_is_500(client, labels, monkeypatch):
    reader = MagicMock()
    reader.matching_trace_ids.side_effect = RuntimeError("clickhouse down")
    monkeypatch.setattr("rest.routers.public.labels_read.get_trace_reader_service", lambda: reader)
    labels.rows.append(_label("l1", "t1", _NOW - timedelta(hours=1)))
    response = client.get(_PUBLIC)
    assert response.status_code == 500
    assert response.json()["detail"] == "Failed to check label traces"


def test_value_with_inner_spaces_is_sent_as_is(client, labels, traces):
    traces.add("t1")
    labels.rows.append(_label("l1", "t1", _NOW - timedelta(hours=1), value="needs review"))
    assert _ids(client.get(_PUBLIC, params={"value": "needs review"}).json()) == ["l1"]
    assert labels.requests[-1]["value"] == ["needs review"]


def test_out_of_range_time_names_its_parameter(client, labels, traces):
    response = client.get(_PUBLIC, params={"created_after": "0001-01-01T00:00:00+05:00"})
    assert response.status_code == 422
    assert response.json()["detail"] == "created_after: Time is out of range in UTC"


def test_label_service_refusal_is_a_client_error(client, monkeypatch, traces):
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")
    with respx.mock() as router:
        router.get(f"{settings.traceroot_ui_url.rstrip('/')}{_FEED}").mock(
            return_value=Response(400, json={"error": "Invalid label feed request"})
        )
        response = client.get(_PUBLIC)
    assert response.status_code == 422
    assert response.json()["detail"] == "Invalid label feed request"
