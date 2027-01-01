"""Groq-hosted gpt-oss spans priced at Groq's own rates, end to end (#3317).

Each span runs through the real ingest transform with the worker's price cache built
from the real standard-model-prices.json, the way the TS sync writes it (see
tests/fixtures/price_catalog.py). No price lookup is mocked. The stored record then
goes through the trace reader's cost breakdown, which has only the stored model, tokens
and cost to find the row by.
"""

import json
from unittest.mock import patch

import pytest

from rest.services.trace_reader import span_cost_details
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from tests.fixtures.price_catalog import catalog_cache
from worker.otel_transform import transform_otel_to_clickhouse

GPT_OSS_120B = "openai/gpt-oss-120b"
# Issue #3317's call: 312 prompt tokens and 35 completion tokens.
PROMPT, COMPLETION = 312, 35
# Groq's rates on 2026-12-20, USD per 1M tokens: 120b input 0.33, cached input 0.17,
# output 0.71; 20b input 0.17, cached input 0.09, output 0.36.
COST_120B = (312 * 0.33 + 35 * 0.71) / 1e6
COST_20B = (312 * 0.17 + 35 * 0.36) / 1e6
# Groq's prompt-caching example: 4641 prompt tokens, 4608 of them served from cache.
COST_120B_CACHED = (33 * 0.33 + 4608 * 0.17 + 35 * 0.71) / 1e6


@pytest.fixture(scope="module")
def real_cache():
    return catalog_cache()


@pytest.fixture(autouse=True)
def real_prices(real_cache):
    with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
        yield


def _usage(prompt=PROMPT, completion=COMPLETION, *, genai=True):
    if genai:
        return {"gen_ai.usage.input_tokens": prompt, "gen_ai.usage.output_tokens": completion}
    return {"llm.token_count.prompt": prompt, "llm.token_count.completion": completion}


def _openinference_groq(model=GPT_OSS_120B, *, provider=True, **usage):
    attrs = {"openinference.span.kind": "LLM", "llm.model_name": model, **_usage(genai=False)}
    if provider:
        attrs["llm.provider"] = "groq"
    return "openinference.instrumentation.groq", {**attrs, **usage}


def _openai_client(host, model=GPT_OSS_120B, **extra):
    """OpenTelemetry's openai-v2 instrumentation, the OpenAI client pointed at host."""
    attrs = {
        "gen_ai.operation.name": "chat",
        "gen_ai.system": "openai",
        "server.address": host,
        "gen_ai.request.model": model,
        **_usage(),
    }
    return "opentelemetry.instrumentation.openai_v2", {**attrs, **extra}


# How each integration that can trace a Groq call names Groq on its span.
GROQ_SPANS = {
    # The traceroot Python SDK's Groq integration (OpenInference's Groq instrumentation).
    "openinference": _openinference_groq(),
    # OpenInference's Groq releases before 0.1.20 record no provider: only the scope.
    "openinference before 0.1.20": _openinference_groq(provider=False),
    "ai sdk 6": (
        "ai",
        {
            "operation.name": "ai.generateText.doGenerate",
            "ai.operationId": "ai.generateText.doGenerate",
            "ai.model.provider": "groq.chat",
            "ai.model.id": GPT_OSS_120B,
            "gen_ai.system": "groq.chat",
            "gen_ai.request.model": GPT_OSS_120B,
            **_usage(),
        },
    ),
    "ai sdk 7": (
        "gen_ai",
        {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": "groq",
            "gen_ai.request.model": GPT_OSS_120B,
            **_usage(),
        },
    ),
    "openai client at groq": _openai_client("api.groq.com"),
    "openai client at groq, with a port": _openai_client("api.groq.com:443"),
    "traceloop": (
        "opentelemetry.instrumentation.groq",
        {"gen_ai.provider.name": "groq", "gen_ai.request.model": GPT_OSS_120B, **_usage()},
    ),
}

# The same model ID served by anyone else.
OTHER_HOSTS = {
    "openrouter": _openai_client("openrouter.ai"),
    "self-hosted": _openai_client("10.0.0.5"),
    "self-hosted, with a port": _openai_client("10.0.0.5:8000"),
    "no host named": (
        "acme.tracer",
        {"openinference.span.kind": "LLM", "llm.model_name": GPT_OSS_120B, **_usage(genai=False)},
    ),
    "openinference openrouter": (
        "openinference.instrumentation.openai",
        {
            "openinference.span.kind": "LLM",
            "llm.provider": "openrouter",
            "server.address": "openrouter.ai",
            "llm.model_name": GPT_OSS_120B,
            **_usage(genai=False),
        },
    ),
}


def ingest(scope, attrs, span_id="bb" * 8):
    span = make_span(
        "aa" * 16,
        span_id,
        name="chat",
        attributes=[make_attr(key, value) for key, value in attrs.items()],
    )
    _, records = transform_otel_to_clickhouse(make_otel_payload([span], scope_name=scope), "p1")
    (record,) = records
    return record


def recorded_tier(record):
    """The tier ingest recorded in the span's metadata, which the trace reader reads back
    ('' when none was recorded)."""
    return json.loads(record.get("metadata") or "{}").get("traceroot.service_tier", "")


def breakdown(record):
    """The trace reader's cost breakdown of a stored record, on the recorded tier. An
    estimated span has no usage_details, which ClickHouse stores as an empty map."""
    return span_cost_details(
        record["model_name"],
        record["input_tokens"],
        record["output_tokens"],
        record.get("usage_details", {}),
        record.get("cost"),
        recorded_tier(record),
    )


@pytest.mark.parametrize("emitter", list(GROQ_SPANS))
def test_a_groq_span_is_priced_at_groqs_rates(emitter):
    record = ingest(*GROQ_SPANS[emitter])

    assert record["input_tokens"] == PROMPT
    assert record["cost"] == pytest.approx(COST_120B, rel=1e-9)


@pytest.mark.parametrize("emitter", list(GROQ_SPANS))
def test_the_breakdown_of_a_groq_span_adds_up_on_groqs_rates(emitter):
    # The stored span doesn't say Groq served it: the reader finds Groq's row after
    # the model's own rows find nothing.
    details = breakdown(ingest(*GROQ_SPANS[emitter]))

    assert details["input_uncached_cost"] == pytest.approx(312 * 0.33e-6)
    assert details["output_cost"] == pytest.approx(35 * 0.71e-6)
    assert sum(details.values()) == pytest.approx(COST_120B, rel=1e-9)


def test_gpt_oss_20b_on_groq_is_priced_at_its_own_rates():
    record = ingest(*_openinference_groq("openai/gpt-oss-20b"))

    assert record["cost"] == pytest.approx(COST_20B, rel=1e-9)
    assert sum(breakdown(record).values()) == pytest.approx(COST_20B, rel=1e-9)


def test_cached_input_is_billed_at_groqs_cached_rate():
    scope, attrs = _openinference_groq(
        **{
            "llm.token_count.prompt": 4641,
            "llm.token_count.prompt_details.cache_read": 4608,
        }
    )
    record = ingest(scope, attrs)

    assert record["usage_details"]["cache_read_tokens"] == 4608
    assert record["cost"] == pytest.approx(COST_120B_CACHED, rel=1e-9)
    assert breakdown(record)["cache_read_cost"] == pytest.approx(4608 * 0.17e-6)


def test_tokens_estimated_from_text_are_priced_at_groqs_rates():
    # No counts on the span, so ingest estimates them from the text. A fixed counter
    # keeps the test offline; the rates still come from the real price file.
    def count(text, model):
        return len(text or "") // 4

    def estimate(scope, attrs):
        counts = ("llm.token_count.", "gen_ai.usage.")
        attrs = {k: v for k, v in attrs.items() if not k.startswith(counts)}
        texts = {"input.value": "a" * 400, "output.value": "b" * 80}
        with patch("worker.tokens.pricing.count_tokens", count):
            return ingest(scope, {**attrs, **texts})

    groq = estimate(*GROQ_SPANS["openinference"])
    openrouter = estimate(*OTHER_HOSTS["openinference openrouter"])

    assert (groq["input_tokens"], groq["output_tokens"]) == (100, 20)
    assert groq["cost"] == pytest.approx((100 * 0.33 + 20 * 0.71) / 1e6, rel=1e-9)
    assert sum(breakdown(groq).values()) == pytest.approx(groq["cost"], rel=1e-9)
    assert (openrouter["input_tokens"], openrouter["output_tokens"]) == (100, 20)
    assert openrouter.get("cost") is None


@pytest.mark.parametrize("host", list(OTHER_HOSTS))
def test_the_same_model_id_from_another_host_stays_unpriced(host):
    record = ingest(*OTHER_HOSTS[host])

    assert record["input_tokens"] == PROMPT
    assert record.get("cost") is None


@pytest.mark.parametrize(
    ("tier", "recorded"),
    [("on_demand", ""), ("flex", "flex"), ("performance", ""), ("auto", "")],
)
def test_a_groq_service_tier_is_priced_at_the_on_demand_rates(tier, recorded):
    # Groq bills Flex at on-demand prices. It bills Performance by provisioned capacity and
    # lists no per-token rates, so a Performance span gets the on-demand estimate. A Flex
    # span's tier is still recorded, and the reader prices its breakdown on it.
    record = ingest(*_openai_client("api.groq.com", **{"openai.response.service_tier": tier}))

    assert recorded_tier(record) == recorded
    assert record["cost"] == pytest.approx(COST_120B, rel=1e-9)
    assert sum(breakdown(record).values()) == pytest.approx(COST_120B, rel=1e-9)


def test_a_regional_bedrock_id_keeps_its_premium_on_a_span_naming_groq():
    # Groq has no row for this model, so its own row prices it, premium included.
    plain = ingest(
        "openinference.instrumentation.bedrock",
        {
            "openinference.span.kind": "LLM",
            "llm.model_name": "us.anthropic.claude-sonnet-5-5",
            **_usage(1000, 100, genai=False),
        },
    )
    named_groq = ingest(
        *_openinference_groq("us.anthropic.claude-sonnet-5-5", **_usage(1000, 100, genai=False))
    )

    # claude-sonnet-5-5 is $2 / $10 per 1M, times the 1.1 regional premium.
    assert plain["cost"] == pytest.approx((1000 * 2 + 100 * 10) * 1.1 / 1e6, rel=1e-9)
    assert named_groq["cost"] == plain["cost"]
    assert sum(breakdown(named_groq).values()) == pytest.approx(plain["cost"], rel=1e-9)


def test_a_groq_prefixed_model_id_is_priced_by_its_name():
    # LiteLLM's spelling names the host in the model ID itself.
    record = ingest(*_openinference_groq("groq/openai/gpt-oss-120b"))

    assert record["cost"] == pytest.approx(COST_120B, rel=1e-9)
    assert sum(breakdown(record).values()) == pytest.approx(COST_120B, rel=1e-9)


def test_a_reported_cost_on_another_hosts_span_gets_no_groq_breakdown():
    # A caller-reported cost is stored as sent, and no row adds up to it.
    scope, attrs = OTHER_HOSTS["openrouter"]
    record = ingest(scope, {**attrs, "llm.cost.total": 0.0002})

    assert record["cost"] == pytest.approx(0.0002)
    assert breakdown(record) == {}
