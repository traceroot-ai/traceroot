"""Live check that the trace reader reads the priced service tier out of span metadata.

get_trace extracts traceroot.service_tier from each span's metadata blob in ClickHouse,
so a Fast or Flex span's cost breakdown uses the rates its stored cost used. Metadata
that cannot show the tier (not a JSON object, or withheld by redaction) is reported as
unknown. This runs the reader's own SQL against the migrations applied as written, with
the real catalog.
"""

from __future__ import annotations

import json
from datetime import timedelta
from decimal import Decimal
from unittest.mock import patch

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.services.trace_reader import TraceReaderService
from shared.secret_redaction import METADATA_WITHHELD_KEY, REDACTED
from tests.fixtures.price_catalog import catalog_cache

from .conftest import T0, _insert, _span, _trace

pytestmark = pytest.mark.integration

PROJECT = "proj_service_tier"
TRACE = "tier-t0"
M = 1_000_000


def _tiered(tier):
    metadata = {"openai.response.service_tier": tier or "default", "team": "search"}
    if tier:
        metadata["traceroot.service_tier"] = tier
    return json.dumps(metadata)


# gpt-5.4-mini, 1M input and 1M output tokens, as OpenAI bills each tier, stored with
# each metadata shape: span id -> (stored metadata, cost).
CALLS = {
    "tier-fast": (_tiered("priority"), "10.5"),
    "tier-flex": (_tiered("flex"), "2.625"),
    "tier-std": (_tiered(None), "5.25"),
    "tier-std-no-metadata": (None, "5.25"),
    # Stored as sent: cannot carry the tier.
    "tier-fast-free-text": ("training run", "10.5"),
    "tier-fast-list": ("[1, 2]", "10.5"),
    # What ingest stores when redaction of the metadata fails.
    "tier-fast-withheld": (json.dumps({METADATA_WITHHELD_KEY: REDACTED}), "10.5"),
    # A number outside Int64/UInt64 range: ClickHouse cannot parse the object.
    "tier-fast-big-number": (
        json.dumps({"traceroot.service_tier": "priority", "n": 18446744073709551616}),
        "10.5",
    ),
}
FAST = [span_id for span_id in CALLS if span_id.startswith("tier-fast")]
# A summed-usage gpt-6.2-sol-healthcare Fast span stored on the short Fast card: 300K
# gross input with 10K cache writes, 5K output. The Standard long card adds up to the
# same $1.285 with another split.
SUMMED = {"summed-fast": _tiered("priority"), "summed-fast-free-text": "run note"}


@pytest.fixture(scope="module")
def spans(gateway):
    rows = []
    for i, (span_id, (stored, cost)) in enumerate(CALLS.items()):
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
    for i, (span_id, stored) in enumerate(SUMMED.items(), start=len(rows)):
        row = _span(
            PROJECT,
            span_id,
            TRACE,
            T0 + timedelta(seconds=i),
            model="gpt-6.2-sol-healthcare",
            metadata=stored,
        )
        row.update(
            input_tokens=300_000,
            output_tokens=5_000,
            total_tokens=305_000,
            cost=Decimal("1.285"),
            usage_details={
                "cache_read_tokens": 0,
                "cache_write_tokens": 10_000,
                "reasoning_tokens": 0,
            },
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


@pytest.mark.parametrize("span_id", FAST)
def test_the_fast_breakdown_uses_the_fast_rates(spans, span_id):
    details = spans[span_id]["cost_details"]
    assert details["input_uncached_cost"] == pytest.approx(1.50)
    assert details["output_cost"] == pytest.approx(9.00)


def test_a_summed_span_with_its_tier_gets_the_fast_split(spans):
    details = spans["summed-fast"]["cost_details"]
    assert details["cache_write_cost"] == pytest.approx(0.025)
    assert details["output_cost"] == pytest.approx(0.10)


def test_a_summed_span_without_its_tier_gets_no_split_when_cards_disagree(spans):
    assert spans["summed-fast-free-text"]["cost"] == pytest.approx(1.285)
    assert spans["summed-fast-free-text"]["cost_details"] == {}


def test_the_skeleton_still_carries_only_the_span_path_metadata(spans):
    # The tier is read for pricing only; the skeleton's metadata stays the path subset.
    assert all(span["metadata"] is None for span in spans.values())
