"""Live check that the trace reader reads the priced service tier out of span metadata.

get_trace extracts traceroot.service_tier from each span's metadata blob in ClickHouse,
so a Fast or Flex span's cost breakdown uses the rates its stored cost used. This runs
the reader's own SQL against the migrations applied as written, with the real catalog.
"""

from __future__ import annotations

import json
from datetime import timedelta
from decimal import Decimal
from unittest.mock import patch

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.services.trace_reader import TraceReaderService
from tests.fixtures.price_catalog import catalog_cache

from .conftest import T0, _insert, _span, _trace

pytestmark = pytest.mark.integration

PROJECT = "proj_service_tier"
TRACE = "tier-t0"
M = 1_000_000
# gpt-5.4-mini, 1M input and 1M output tokens, as OpenAI bills each tier. The last
# span's own metadata is free text, which is stored as sent and cannot carry the tier.
CALLS = {
    "tier-fast": ("priority", "10.5"),
    "tier-flex": ("flex", "2.625"),
    "tier-std": (None, "5.25"),
    "tier-fast-free-text": ("priority", "10.5"),
}


@pytest.fixture(scope="module")
def spans(gateway):
    rows = []
    for i, (span_id, (tier, cost)) in enumerate(CALLS.items()):
        metadata = {"openai.response.service_tier": tier or "default", "team": "search"}
        if tier:
            metadata["traceroot.service_tier"] = tier
        stored = "training run" if span_id.endswith("free-text") else json.dumps(metadata)
        row = _span(
            PROJECT,
            span_id,
            TRACE,
            T0 + timedelta(seconds=i),
            model="gpt-5.4-mini",
            metadata=stored,
        )
        row.update(
            input_tokens=M,
            output_tokens=M,
            total_tokens=2 * M,
            cost=Decimal(cost),
            usage_details={"cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0},
        )
        rows.append(row)
    _insert(gateway.admin, "traces", [_trace(PROJECT, TRACE, T0)])
    _insert(gateway.admin, "spans", rows)

    cache = catalog_cache()
    with (
        patch(
            "rest.services.trace_reader.get_clickhouse_client",
            return_value=ClickHouseClient(gateway.admin),
        ),
        patch("worker.tokens.pricing._load_cache", lambda: cache),
    ):
        trace = TraceReaderService().get_trace(PROJECT, TRACE)
    return {span["span_id"]: span for span in trace["spans"]}


@pytest.mark.parametrize("span_id", list(CALLS))
def test_each_span_breakdown_adds_up_to_its_tier_cost(spans, span_id):
    span = spans[span_id]
    cost = float(CALLS[span_id][1])
    assert span["cost"] == pytest.approx(cost)
    assert sum(span["cost_details"].values()) == pytest.approx(cost)


@pytest.mark.parametrize("span_id", ["tier-fast", "tier-fast-free-text"])
def test_the_fast_breakdown_uses_the_fast_rates(spans, span_id):
    details = spans[span_id]["cost_details"]
    assert details["input_uncached_cost"] == pytest.approx(1.50)
    assert details["output_cost"] == pytest.approx(9.00)


def test_the_skeleton_still_carries_only_the_span_path_metadata(spans):
    # The tier is read for pricing only; the skeleton's metadata stays the path subset.
    assert all(span["metadata"] is None for span in spans.values())
