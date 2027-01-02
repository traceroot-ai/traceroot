"""Claude Agent SDK sessions on a 1M context window, priced end to end.

On Claude Code 2.1.301 and older, a session started with a model such as
claude-sonnet-5[1m] reports that ID as its model and as the key of its per-model usage,
and the OpenInference Claude Agent SDK instrumentor names its query span's model with
it. GovCloud IDs such as us-gov.anthropic.claude-opus-5-5[1m] are reported the same way.
The span runs through the real ingest transform with the worker's price cache built from
the real standard-model-prices.json (see tests/fixtures/price_catalog.py). No price
lookup is mocked.
"""

import pytest

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from tests.fixtures.price_catalog import catalog_cache
from worker.otel_transform import transform_otel_to_clickhouse


@pytest.fixture(scope="module")
def real_cache():
    return catalog_cache()


@pytest.fixture(autouse=True)
def real_prices(real_cache, monkeypatch):
    monkeypatch.setattr("worker.tokens.pricing._load_cache", lambda: real_cache)


def _ingest(model):
    """The query span the instrumentor exports: 1,200 uncached input tokens, 300 cache
    reads, 50 cache writes and 5 output tokens."""
    attributes = [
        make_attr("openinference.span.kind", "AGENT"),
        make_attr("llm.model_name", model),
        make_attr("llm.token_count.prompt", 1_550),
        make_attr("llm.token_count.completion", 5),
        make_attr("llm.token_count.total", 1_555),
        make_attr("llm.token_count.prompt_details.cache_read", 300),
        make_attr("llm.token_count.prompt_details.cache_write", 50),
    ]
    span = make_span("aa" * 16, "bb" * 8, name="ClaudeAgentSDK.query", attributes=attributes)
    payload = make_otel_payload([span], scope_name="openinference.instrumentation.claude_agent_sdk")
    _, records = transform_otel_to_clickhouse(payload, "proj-1")
    (record,) = records
    return record


MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-haiku-5-5"]


# The GovCloud IDs are priced by their own rows, at the GovCloud card.
@pytest.mark.parametrize("model", MODELS + [f"us-gov.anthropic.{model}" for model in MODELS])
def test_a_1m_session_costs_what_the_same_session_without_it_costs(model):
    plain = _ingest(model)
    one_m = _ingest(f"{model}[1m]")

    assert plain["cost"] > 0
    assert one_m["model_name"] == f"{model}[1m]"
    assert one_m.get("cost") == pytest.approx(plain["cost"])
    assert one_m["input_tokens"] == plain["input_tokens"] == 1_550
    assert one_m["usage_details"] == plain["usage_details"]
