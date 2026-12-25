"""Stored-row usage counts for multiple projects sharing trace and span IDs."""

from datetime import timedelta

import pytest

import rest.routers.internal.usage as usage
from db.clickhouse.client import ClickHouseClient

from .conftest import T0, V1, V2, _insert, _span, _trace


@pytest.mark.integration
@pytest.mark.asyncio
async def test_usage_deduplicates_ids_within_each_project(gateway, monkeypatch):
    monkeypatch.setattr(usage, "get_clickhouse_client", lambda: ClickHouseClient(gateway.admin))
    projects = ["it_usage_a", "it_usage_b"]
    for version in (V1, V2):
        traces = [_trace(p, "shared", T0, updated=version) for p in projects]
        spans = [_span(p, "same", "shared", T0, updated=version) for p in projects]
        for row in traces + spans:
            row["ch_create_time"] = T0
        _insert(gateway.admin, "traces", traces)
        _insert(gateway.admin, "spans", spans)

    for ids, count in [(projects[0], 1), (",".join(projects), 2)]:
        end = T0 + timedelta(hours=1)
        total = await usage.get_usage_total(ids, T0, end)
        details = await usage.get_usage_details(ids, T0, end)
        assert (total.total_events, details.traces, details.spans) == (2 * count, count, count)
        assert details.by_source["user"] == usage.SourceCount(traces=count, spans=count)
