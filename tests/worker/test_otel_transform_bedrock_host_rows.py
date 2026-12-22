"""Bedrock GovCloud and Kimi K3 spans priced at AWS's own rates, end to end.

Each span runs through the real ingest transform with the worker's price cache built
from the real standard-model-prices.json, the way the TS sync writes it (see
tests/fixtures/price_catalog.py). No price lookup is mocked. The stored record then
goes through the trace reader's cost breakdown, which has only the stored model, tokens
and cost to find the row by.
"""

import pytest

from rest.services.trace_reader import span_cost_details
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from tests.fixtures.price_catalog import catalog_cache
from worker.otel_transform import transform_otel_to_clickhouse

M = 1_000_000


@pytest.fixture(scope="module")
def real_cache():
    return catalog_cache()


@pytest.fixture(autouse=True)
def real_prices(real_cache, monkeypatch):
    monkeypatch.setattr("worker.tokens.pricing._load_cache", lambda: real_cache)


def _ingest(model, *, prompt, completion, cache_read=0, cache_write=0):
    """One OpenInference Bedrock LLM span; the prompt count includes the cache."""
    attributes = [
        make_attr("openinference.span.kind", "LLM"),
        make_attr("llm.model_name", model),
        make_attr("llm.token_count.prompt", prompt),
        make_attr("llm.token_count.completion", completion),
        make_attr("llm.token_count.prompt_details.cache_read", cache_read),
        make_attr("llm.token_count.prompt_details.cache_write", cache_write),
    ]
    span = make_span("aa" * 16, "bb" * 8, name="bedrock.converse", attributes=attributes)
    payload = make_otel_payload([span], scope_name="openinference.instrumentation.bedrock")
    _, records = transform_otel_to_clickhouse(payload, "proj-1")
    (record,) = records
    return record


def _breakdown(record):
    return span_cost_details(
        record["model_name"],
        record["input_tokens"],
        record["output_tokens"],
        record["usage_details"],
        record["cost"],
    )


# 10,000 prompt tokens, 4,000 of them cache reads and 2,000 cache writes, and 1,000
# output tokens.
COUNTS = {"prompt": 10_000, "completion": 1_000, "cache_read": 4_000, "cache_write": 2_000}
UNCACHED = 4_000


def _expected(input_, output, cache_read, cache_write):
    """Per-category cost of COUNTS at these rates per 1M tokens."""
    return {
        "input_uncached_cost": UNCACHED * input_ / M,
        "cache_read_cost": COUNTS["cache_read"] * cache_read / M,
        "cache_write_cost": COUNTS["cache_write"] * cache_write / M,
        "output_cost": COUNTS["completion"] * output / M,
    }


@pytest.mark.parametrize(
    "model_id,rates",
    [
        # AWS GovCloud standard: input, output, cache read, cache write per 1M.
        ("us-gov.anthropic.claude-opus-5-5", (4.8, 24, 0.24, 6)),
        ("us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0", (3.6, 18, 0.36, 4.5)),
        ("us-gov.anthropic.claude-sonnet-5-6", (2.4, 12, 0.12, 3)),
        ("us-gov.openai.gpt-5.6-terra", (2.70, 16.20, 0.27, 3.375)),
        ("us-gov.openai.gpt-5.6-cyber", (16.875, 101.25, 1.6875, 21.09375)),
        ("us-gov.xai.grok-4.7", (2.64, 7.92, 0.66, 0)),
    ],
)
def test_a_govcloud_span_is_priced_at_awss_govcloud_rates(model_id, rates):
    record = _ingest(model_id, **COUNTS)
    expected = _expected(*rates)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


def test_a_long_govcloud_prompt_uses_awss_govcloud_long_context_rates():
    # Haiku 5.5's long card starts one token past 100,000 prompt tokens.
    record = _ingest("us-gov.anthropic.claude-haiku-5-5", prompt=150_000, completion=1_000)
    expected = {
        "input_uncached_cost": 150_000 * 0.60 / M,
        "cache_read_cost": 0.0,
        "cache_write_cost": 0.0,
        "output_cost": 1_000 * 3 / M,
    }

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


@pytest.mark.parametrize(
    "model_id,rates",
    [
        # The model's own rows, as on main: the global card, and 1.1x it for us.
        ("global.anthropic.claude-opus-5-5", (4, 20, 0.2, 5)),
        ("us.anthropic.claude-opus-5-5", (4.4, 22, 0.22, 5.5)),
        ("claude-opus-5-5", (4, 20, 0.2, 5)),
        ("us.openai.gpt-5.6-terra", (2.2, 13.2, 0.22, 2.75)),
        ("us.xai.grok-4.7", (2.2, 6.6, 0.55, 0)),
    ],
)
def test_the_models_other_ids_keep_their_rates(model_id, rates):
    record = _ingest(model_id, **COUNTS)
    expected = _expected(*rates)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


def test_an_unlisted_govcloud_id_records_tokens_with_no_cost():
    # A GovCloud spelling AWS does not list; the model's own row must not price it.
    record = _ingest("us-gov.anthropic.claude-opus-5-5-v1:0", **COUNTS)

    assert record["input_tokens"] == COUNTS["prompt"]
    assert record.get("cost") is None


@pytest.mark.parametrize(
    "model_id,rates",
    [
        # AWS's Kimi K3 rates per 1M: the global tier's cache write is 3.75, not the 3
        # Moonshot's own API charges, and us. and in. bill AWS's regional standard rate.
        ("global.moonshotai.kimi-k3", (3, 15, 0.30, 3.75)),
        ("us.moonshotai.kimi-k3", (3.3, 16.5, 0.33, 4.125)),
        ("in.moonshotai.kimi-k3", (3.3, 16.5, 0.33, 4.125)),
        # Moonshot's own API, unchanged.
        ("kimi-k3", (3, 15, 0.30, 3)),
    ],
)
def test_a_kimi_k3_span_bills_its_hosts_cache_writes(model_id, rates):
    record = _ingest(model_id, **COUNTS)
    expected = _expected(*rates)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


def test_an_in_region_kimi_k3_span_records_tokens_with_no_cost():
    # AWS bills moonshotai.kimi-k3 at one rate in commercial regions and another in
    # GovCloud, and the ID does not say which region served it.
    record = _ingest("moonshotai.kimi-k3", **COUNTS)

    assert record["input_tokens"] == COUNTS["prompt"]
    assert record.get("cost") is None
