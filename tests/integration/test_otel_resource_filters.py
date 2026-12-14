"""Resource metadata and environments remain filterable after ClickHouse insertion."""

from datetime import timedelta

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.services import trace_reader
from rest.services.filters.translate import Predicate
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse

from .conftest import T0

pytestmark = pytest.mark.integration


def test_resource_attributes_on_child_spans_filter_traces(gateway, monkeypatch):
    project_id = "otel_resource_filters"
    match_id = "11" * 16
    control_id = "22" * 16
    root_id = "ab" * 8
    start = int(T0.timestamp()) * 10**9
    client = ClickHouseClient(gateway.admin)

    for trace_id, service, environment in (
        (match_id, "checkout", "staging"),
        (control_id, "payments", "development"),
    ):
        root = make_span(
            trace_id,
            root_id,
            start_nanos=start,
            end_nanos=start + 10**9,
            attributes=[make_attr("traceroot.environment", "production")],
        )
        child = make_span(
            trace_id,
            "cd" * 8,
            parent_span_id_hex=root_id,
            start_nanos=start,
            end_nanos=start + 10**8,
        )
        payload = make_otel_payload([root])
        child_resource = make_otel_payload([child])["resourceSpans"][0]
        child_resource["resource"]["attributes"] = [
            make_attr("service.name", service),
            make_attr("deployment.environment.name", environment),
        ]
        payload["resourceSpans"].append(child_resource)
        traces, spans = transform_otel_to_clickhouse(payload, project_id)
        client.insert_traces_batch(traces)
        client.insert_spans_batch(spans)

    monkeypatch.setattr(trace_reader, "get_clickhouse_client", lambda: client)
    reader = trace_reader.TraceReaderService()
    for predicate in (
        Predicate(field="metadata", op="eq", key="service.name", value="checkout"),
        Predicate(field="environment", op="in", value=["staging"]),
    ):
        result = reader.list_traces(
            project_id,
            filters=[predicate],
            start_after=T0 - timedelta(days=1),
            end_before=T0 + timedelta(days=1),
        )
        assert [row["trace_id"] for row in result["data"]] == [match_id]
        assert result["meta"]["total"] == 1
