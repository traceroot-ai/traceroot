"""Live ClickHouse regressions for PR #3601's reviewed findings.

These run in the ``SQL Gateway Integration`` job against clickhouse/clickhouse-server:25.2.
They assert behaviour against real MergeTree/ReplacingMergeTree tables rather than
SQL strings: the grouped aggregate filter executes, duplicated trace versions do not
inflate end-keyed key discovery, and pre-cutoff identifiers/metadata are not exposed
or matchable through a restricted plan's trace list.
"""

from datetime import UTC, datetime, timedelta

import pytest

from rest.services.alert_window import ALERT_SPAN_WINDOW, MAX_ALERT_SPAN_LOOKBACK
from rest.services.filters.translate import Predicate, build_conditions
from rest.services.trace_discovery import TraceDiscoveryService
from rest.services.trace_reader import TraceReaderService

from .conftest import _insert, _span, _trace

pytestmark = pytest.mark.integration

W_START = datetime(2026, 8, 1, 12, 0, 0, tzinfo=UTC)
W_END = W_START + timedelta(minutes=1)
AGG_PROJECT = "pr3601_agg"
DEDUP_PROJECT = "pr3601_dedup"
RET_PROJECT = "pr3601_retention"


def _param_values(params):
    """clickhouse-connect reads naive values in the client's local timezone."""
    return {k: v.replace(tzinfo=UTC) if isinstance(v, datetime) else v for k, v in params.items()}


class _UtcClient:
    def __init__(self, admin):
        self.admin = admin

    def query(self, sql, parameters=None, settings=None):
        return self.admin.query(sql, parameters=_param_values(parameters or {}), settings=settings)


def _condition(field, value, basis):
    params = {
        "project_id": AGG_PROJECT,
        "start_after": W_START,
        "end_before": W_END,
    }
    if basis == "span_end":
        params[ALERT_SPAN_WINDOW] = "span_end"
        params["scan_start_time"] = W_START - MAX_ALERT_SPAN_LOOKBACK
    return build_conditions([Predicate(field=field, op="gte", value=value)], params)[0], params


@pytest.fixture(scope="module")
def agg_spans(gateway):
    trace = _trace(AGG_PROJECT, "t-agg", W_START, name="agg")
    # Starts before the window so the 60s span ends inside it (end-keyed mode).
    span = _span(AGG_PROJECT, "s-agg", "t-agg", W_START - timedelta(seconds=30), duration_ms=60_000)
    span.update(
        cost=1.5,
        total_tokens=100,
        status="ERROR",
        metadata='{"tier": "pro"}',
    )
    _insert(gateway.admin, "traces", [trace])
    _insert(gateway.admin, "spans", [span])


@pytest.mark.parametrize(
    "field,value",
    [("cost", 1), ("total_tokens", 100), ("duration_ms", 60_000), ("errors", 1)],
)
@pytest.mark.parametrize("basis", ["span_start", "span_end"])
@pytest.mark.usefixtures("agg_spans")
def test_aggregate_filter_executes_and_selects_the_trace(gateway, field, value, basis):
    """The grouped layer projects only trace_id; ClickHouse accepts the query and
    the HAVING predicate still filters the per-trace aggregate."""
    condition, params = _condition(field, value, basis)
    sql = f"SELECT count() FROM traces AS t WHERE t.project_id = {{project_id:String}} AND {condition}"
    matched = gateway.admin.query(sql, parameters=_param_values(params)).result_rows[0][0]
    assert matched == 1

    # A threshold above the seeded aggregate must reject the trace, proving the
    # semi-join is a real filter rather than a no-op.
    rejecting, reject_params = _condition(field, value * 2 + 1, basis)
    reject_sql = (
        f"SELECT count() FROM traces AS t "
        f"WHERE t.project_id = {{project_id:String}} AND {rejecting}"
    )
    rejected = gateway.admin.query(reject_sql, parameters=_param_values(reject_params)).result_rows[
        0
    ][0]
    assert rejected == 0


@pytest.fixture(scope="module")
def duplicated_trace(gateway):
    """One trace stored in two ReplacingMergeTree versions, both carrying the
    same metadata key, plus one span that qualifies it for end-keyed discovery."""
    base = _trace(
        DEDUP_PROJECT,
        "t-dup",
        W_START + timedelta(seconds=1),
        metadata='{"pr3601_dup_key": "v"}',
        updated=datetime(2026, 8, 1, 10, 0, tzinfo=UTC),
    )
    newer = dict(base)
    newer["metadata"] = '{"pr3601_dup_key": "v2"}'
    newer["ch_update_time"] = datetime(2026, 8, 1, 11, 0, tzinfo=UTC)
    span = _span(
        DEDUP_PROJECT,
        "s-dup",
        "t-dup",
        W_START + timedelta(seconds=2),
        metadata='{"pr3601_span_key": "v"}',
    )
    span["span_end_time"] = W_START + timedelta(seconds=10)
    _insert(gateway.admin, "traces", [base, newer])
    _insert(gateway.admin, "spans", [span])


@pytest.mark.usefixtures("duplicated_trace")
def test_duplicate_trace_versions_do_not_inflate_end_keyed_key_discovery(gateway):
    svc = TraceDiscoveryService.__new__(TraceDiscoveryService)
    svc._client = _UtcClient(gateway.admin)
    svc._discovery_cache = {}

    def count(rows, key):
        return next((row["count"] for row in rows if row["value"] == key), 0)

    ended = svc.get_distinct_metadata_keys(
        DEDUP_PROJECT, W_START, W_END, span_time_basis="span_end"
    )
    started = svc.get_distinct_metadata_keys(
        DEDUP_PROJECT, W_START, W_END, span_time_basis="span_start"
    )
    for rows in (ended, started):
        assert count(rows, "pr3601_dup_key") == 1  # one logical trace, not two versions
        assert count(rows, "pr3601_span_key") == 1  # tenant's span key still counted


@pytest.fixture(scope="module")
def retention_trace(gateway):
    """An old root with a child completing inside the window, both carrying
    identifying fields/metadata a restricted plan must not read."""
    old = _trace(RET_PROJECT, "t-old", W_START - timedelta(hours=2))
    old.update(
        user_id="secret-user",
        session_id="secret-session",
        input="secret-old-input",
        output="secret-old-output",
        # _trace hardcodes '{"env": "test"}'; override it to seed a trace-only key.
        metadata='{"pr3601_secret": "hidden"}',
    )
    child = _span(
        RET_PROJECT,
        "s-child",
        "t-old",
        W_START - timedelta(minutes=5),
        metadata='{"pr3601_visible": "shown"}',
    )
    child["span_end_time"] = W_START + timedelta(seconds=10)
    _insert(gateway.admin, "traces", [old])
    _insert(gateway.admin, "spans", [child])


@pytest.mark.usefixtures("duplicated_trace")
def test_end_keyed_trace_value_discovery_dedups_versions(gateway):
    """The traces half of _distinct_values uses the same deduped relation as
    key discovery, so duplicate versions must not inflate a column's frequency."""
    svc = TraceDiscoveryService.__new__(TraceDiscoveryService)
    svc._client = _UtcClient(gateway.admin)
    svc._discovery_cache = {}
    values = svc._distinct_values(
        table="traces",
        time_column="trace_start_time",
        dedup_keys="project_id, trace_id",
        project_id=DEDUP_PROJECT,
        column="name",
        start_after=W_START,
        end_before=W_END,
        span_time_basis="span_end",
    )
    # Both versions carry name "t-dup-name"; one logical trace means count 1.
    assert values == [{"value": "t-dup-name", "count": 1}]


@pytest.mark.usefixtures("retention_trace")
def test_pre_cutoff_identifiers_and_metadata_are_withheld_and_unmatchable(gateway):
    svc = TraceReaderService.__new__(TraceReaderService)
    svc._client = _UtcClient(gateway.admin)

    def listing(cutoff, filters=None):
        return svc.list_traces(
            project_id=RET_PROJECT,
            start_after=W_START,
            end_before=W_END,
            filters=filters or [],
            span_time_basis="span_end",
            retention_cutoff=cutoff,
        )

    # The trace still qualifies through its in-window child span.
    restricted = listing(W_START - timedelta(hours=1))
    assert [row["trace_id"] for row in restricted["data"]] == ["t-old"]
    row = restricted["data"][0]
    assert row["user_id"] is None
    assert row["session_id"] is None
    assert row["input"] is None and row["output"] is None
    assert row["metadata_map"] == {}

    # A filter that could only match the withheld trace metadata does not match.
    secret = [Predicate(field="metadata", op="eq", value="hidden", key="pr3601_secret")]
    assert listing(W_START - timedelta(hours=1), secret)["data"] == []

    # The unlimited reader sees everything, proving the assertions are not vacuous.
    full = listing(None)["data"][0]
    assert full["user_id"] == "secret-user"
    assert full["session_id"] == "secret-session"
    assert full["input"] == "secret-old-input"
    assert listing(None, secret)["data"][0]["trace_id"] == "t-old"
