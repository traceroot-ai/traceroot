"""Filter suggestions for adjacent windows against the same ClickHouse data."""

import json
from datetime import timedelta

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.services import trace_discovery

from .conftest import T0, _insert, _span, _trace


@pytest.mark.integration
def test_adjacent_windows_offer_their_own_names_and_metadata(gateway, monkeypatch):
    project = "it_discovery_windows"
    client = ClickHouseClient(gateway.admin)
    monkeypatch.setattr(trace_discovery, "get_clickhouse_client", lambda: client)
    service = trace_discovery.TraceDiscoveryService()
    width = timedelta(seconds=10)
    for label, at in (("early", T0), ("late", T0 + width)):
        trace = _trace(project, label, at, name=label)
        span = _span(project, label, label, at, metadata=json.dumps({label: "yes"}))
        _insert(gateway.admin, "traces", [trace])
        _insert(gateway.admin, "spans", [span])

    for label, start in (("early", T0), ("late", T0 + width), ("early", T0)):
        names = service.get_distinct_trace_values(project, "name", start, start + width)
        keys = service.get_distinct_metadata_keys(project, start, start + width)
        assert names == [{"value": label, "count": 1}]
        assert {row["value"] for row in keys} == {"env", label}
