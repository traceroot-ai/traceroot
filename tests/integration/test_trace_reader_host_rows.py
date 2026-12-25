"""Live check of the trace reader's cost breakdown for host-priced spans (#3317).

A Groq gpt-oss span is stored with Groq's cost, and nothing stored says Groq served it.
get_trace finds Groq's row anyway: the model's own rows first, then each host's, keeping
the one that adds up to the stored cost. Runs the reader's own SQL against the
migrations as written, with the real catalog.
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

PROJECT = "proj_host_rows"
TRACE = "host-rows-t0"
# 1M input and 1M output tokens: Groq bills $0.33 + $0.71 for gpt-oss-120b.
M = 1_000_000
GROQ_COST = "1.04"
SPANS = {
    # span id: (model, stored metadata, stored cost)
    "groq": ("openai/gpt-oss-120b", json.dumps({"llm.provider": "groq"}), GROQ_COST),
    "groq-free-text": ("openai/gpt-oss-120b", "nightly eval run", GROQ_COST),
    # The same model from OpenRouter with a cost its caller reported: no row adds up.
    "openrouter-reported": (
        "openai/gpt-oss-120b",
        json.dumps({"server.address": "openrouter.ai"}),
        "0.9",
    ),
    # A model priced by its own row, untouched by the host rows: $2 + $10.
    "sonnet": ("claude-sonnet-5-5", json.dumps({"team": "search"}), "12"),
    # Metadata naming a host, in a string only ClickHouse parses as JSON, changes nothing.
    "sonnet-host-key": (
        "claude-sonnet-5-5",
        '\ufeff{"traceroot.price_host": "groq"}',
        "12",
    ),
}


@pytest.fixture(scope="module")
def spans(gateway):
    rows = []
    for i, (span_id, (model, metadata, cost)) in enumerate(SPANS.items()):
        row = _span(
            PROJECT, span_id, TRACE, T0 + timedelta(seconds=i), model=model, metadata=metadata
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


@pytest.mark.parametrize("span_id", ["groq", "groq-free-text"])
def test_a_groq_spans_breakdown_uses_groqs_rates(spans, span_id):
    details = spans[span_id]["cost_details"]

    assert details["input_uncached_cost"] == pytest.approx(0.33)
    assert details["output_cost"] == pytest.approx(0.71)
    assert sum(details.values()) == pytest.approx(float(GROQ_COST))


def test_a_reported_cost_on_another_hosts_span_has_no_breakdown(spans):
    assert spans["openrouter-reported"]["cost"] == pytest.approx(0.9)
    assert spans["openrouter-reported"]["cost_details"] == {}


@pytest.mark.parametrize("span_id", ["sonnet", "sonnet-host-key"])
def test_a_model_priced_by_its_own_row_is_unchanged(spans, span_id):
    details = spans[span_id]["cost_details"]

    assert details["input_uncached_cost"] == pytest.approx(2.0)
    assert details["output_cost"] == pytest.approx(10.0)


def test_the_skeleton_still_carries_only_the_span_path_metadata(spans):
    assert all(span["metadata"] is None for span in spans.values())
