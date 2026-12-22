"""Bedrock in-region model IDs, which carry only the vendor (openai.gpt-6-sol), priced
end to end at the regional premium AWS bills them at.

Each span runs through the real ingest transform with the worker's price cache built from
the real standard-model-prices.json, the way the price sync writes it. No price lookup is
mocked. The stored record then goes through the trace reader's cost breakdown, which has
only the stored model, tokens and cost to work from.
"""

import json
from pathlib import Path
from unittest.mock import patch

import pytest

from rest.services.trace_reader import span_cost_details
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse

PRICES_JSON = (
    Path(__file__).resolve().parents[2]
    / "frontend"
    / "packages"
    / "core"
    / "src"
    / "standard-model-prices.json"
)

# 1200 prompt tokens, 200 of them read from the cache and 100 written to it, and 100
# completion tokens.
PROMPT, READ, WRITE, COMPLETION = 1200, 200, 100, 100
UNCACHED = PROMPT - READ - WRITE


def _price_cache() -> list[dict]:
    """The worker's price cache as _load_cache builds it from the synced tables: rows in
    model_name order, null rates left out."""
    cache = []
    for row in json.loads(PRICES_JSON.read_text()):
        entry = {
            "model_name": row["modelName"],
            "match_pattern": row["matchPattern"],
            "regional_premium": row.get("regionalPremium"),
            "prices": {k: v for k, v in row["prices"].items() if v is not None},
        }
        long = row.get("longContext") or {}
        if long.get("thresholdTokens") is not None:
            entry["long_context"] = {
                "threshold": long["thresholdTokens"],
                "prices": {k: v for k, v in long["prices"].items() if v is not None},
            }
        cache.append(entry)
    return sorted(cache, key=lambda entry: entry["model_name"])


@pytest.fixture(autouse=True)
def real_prices():
    cache = _price_cache()
    with patch("worker.tokens.pricing._load_cache", lambda: cache):
        yield


def _ingest(model_id: str) -> dict:
    attributes = [
        make_attr("openinference.span.kind", "LLM"),
        make_attr("llm.model_name", model_id),
        make_attr("llm.token_count.prompt", PROMPT),
        make_attr("llm.token_count.completion", COMPLETION),
        make_attr("llm.token_count.prompt_details.cache_read", READ),
        make_attr("llm.token_count.prompt_details.cache_write", WRITE),
    ]
    span = make_span("aa" * 16, "bb" * 8, name="bedrock.converse", attributes=attributes)
    _, records = transform_otel_to_clickhouse(make_otel_payload([span]), "proj-1")
    (record,) = records
    return record


def _breakdown(record: dict) -> dict[str, float]:
    return span_cost_details(
        record["model_name"],
        record["input_tokens"],
        record["output_tokens"],
        record["usage_details"],
        record.get("cost"),
    )


def _expected(input_, output, cache_read, cache_write):
    """Each category's cost at these USD-per-1M rates."""
    return {
        "input_uncached_cost": UNCACHED * input_ / 1e6,
        "cache_read_cost": READ * cache_read / 1e6,
        "cache_write_cost": WRITE * cache_write / 1e6,
        "output_cost": COMPLETION * output / 1e6,
    }


@pytest.mark.parametrize(
    "model_id,rates",
    [
        # AWS's Bedrock Price List, us-east-1, in-region standard tier, USD per 1M tokens
        # on 2026-12-22: input, output, cache read, cache write. Each is the row's x1.1.
        ("openai.gpt-6-sol", (2.2, 11.0, 0.22, 2.75)),
        ("anthropic.claude-opus-4-6-v1", (5.5, 27.5, 0.55, 6.875)),
        # Matched on main too, at the row's own rates.
        ("anthropic.claude-sonnet-4-5-20250929-v1:0", (3.3, 16.5, 0.33, 4.125)),
        # The row has no cache-write rate, and AWS lists none.
        ("xai.grok-4.7", (2.2, 6.6, 0.55, 0.0)),
    ],
)
def test_in_region_span_is_priced_at_the_regional_premium(model_id, rates):
    record = _ingest(model_id)
    expected = _expected(*rates)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


@pytest.mark.parametrize(
    "model_id,rates",
    [
        # Bedrock's global profile is the row's own rates.
        ("global.openai.gpt-6-sol", (2.0, 10.0, 0.2, 2.5)),
        # A row with no regionalPremium: AWS bills Opus 4.1 in-region at its own rates.
        ("anthropic.claude-opus-4-1-20250805-v1:0", (15.0, 75.0, 1.5, 18.75)),
    ],
)
def test_global_and_no_premium_spans_keep_the_rows_own_rates(model_id, rates):
    record = _ingest(model_id)
    expected = _expected(*rates)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


@pytest.mark.parametrize("model_id", ["openai.gpt-5.6-cyber", "xai.grok-4.3"])
def test_in_region_ids_aws_does_not_confirm_record_no_cost(model_id):
    record = _ingest(model_id)

    assert record.get("cost") is None
    assert record["input_tokens"] == PROMPT
    assert _breakdown(record) == {}
