"""Vercel AI SDK spans with a 1-hour cache write.

The AI SDK reports one cache-write count, and the 1-hour part only inside the JSON string
ai.response.providerMetadata. The attributes below are the ones AI SDK 6 and 7 set on a
model call through @ai-sdk/anthropic and @ai-sdk/amazon-bedrock. Each test runs raw OTLP
through the real transform, buckets and pricing.
"""

import json
import logging

import pytest

from tests.fixtures.otel_payloads import make_attr, make_span
from tests.fixtures.priced_spans import MODEL, ingest, read_side_matches, stored

# 1000 uncached, 100 read, 200 written, 50 output.
AI_SDK_6 = {
    "ai.operationId": "ai.generateText.doGenerate",
    "openinference.span.kind": "LLM",
    "gen_ai.request.model": MODEL,
    "gen_ai.usage.input_tokens": 1300,
    "gen_ai.usage.output_tokens": 50,
    "ai.usage.inputTokenDetails.cacheReadTokens": 100,
    "ai.usage.inputTokenDetails.cacheWriteTokens": 200,
}
AI_SDK_7 = {
    "gen_ai.operation.name": "chat",
    "openinference.span.kind": "LLM",
    "gen_ai.request.model": MODEL,
    "gen_ai.usage.input_tokens": 1300,
    "gen_ai.usage.output_tokens": 50,
    "gen_ai.usage.cache_read.input_tokens": 100,
    "gen_ai.usage.cache_creation.input_tokens": 200,
}
SDKS = pytest.mark.parametrize(
    "scope,attrs", [("ai", AI_SDK_6), ("gen_ai", AI_SDK_7)], ids=["ai-sdk-6", "ai-sdk-7"]
)


def anthropic(five_minute, one_hour):
    split = {"ephemeral_5m_input_tokens": five_minute, "ephemeral_1h_input_tokens": one_hour}
    usage = {"input_tokens": 1000, "cache_creation_input_tokens": 200, "cache_creation": split}
    return {"anthropic": {"usage": usage, "stopSequence": None}}


def bedrock(*details):
    entries = [{"inputTokens": tokens, "ttl": ttl} for tokens, ttl in details]
    entry = {"usage": {"cacheWriteInputTokens": 200, "cacheDetails": entries}}
    # AI SDK 7 sends the same entry under both names.
    return {"amazonBedrock": entry, "bedrock": entry}


def model_call(attrs, metadata):
    if metadata is not None:
        raw = metadata if isinstance(metadata, str) else json.dumps(metadata)
        attrs = {**attrs, "ai.response.providerMetadata": raw}
    attributes = [make_attr(k, v) for k, v in attrs.items()]
    return make_span("aa" * 16, "bb" * 8, name="model call", attributes=attributes)


@SDKS
@pytest.mark.parametrize(
    "metadata",
    [anthropic(50, 150), bedrock((50, "5m"), (150, "1h"))],
    ids=["anthropic", "bedrock"],
)
def test_one_hour_cache_write_is_priced_at_its_rate(scope, attrs, metadata):
    (record,) = ingest(model_call(attrs, metadata), scope=scope)
    assert stored(record) == {
        "input": 1300,
        "output": 50,
        "total": 1350,
        "read": 100,
        "write": 200,
        "write_1h": 150,
        "cost": 0.0048675,
    }
    assert read_side_matches(record)


@SDKS
@pytest.mark.parametrize(
    "metadata",
    [
        anthropic(200, 0),
        bedrock((200, "5m")),
        {"bedrock": {"usage": {"cacheWriteInputTokens": 200}}},
        {"openai": {"responseId": "resp_1"}},
        None,
    ],
    ids=["anthropic-5m", "bedrock-5m", "bedrock-no-split", "other-provider", "no-metadata"],
)
def test_cache_write_without_a_one_hour_part_keeps_the_default_rate(scope, attrs, metadata):
    (record,) = ingest(model_call(attrs, metadata), scope=scope)
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (0, 0.00453)


@pytest.mark.parametrize(
    "metadata",
    [
        "not json",
        "[" * 100_000,
        "[]",
        '{"anthropic": null, "bedrock": 1}',
        '{"anthropic": {"usage": {"cache_creation": {"ephemeral_1h_input_tokens": Infinity}}}}',
        '{"anthropic": {"usage": {"cache_creation": {"ephemeral_1h_input_tokens": true}}}}',
        '{"bedrock": {"usage": {"cacheDetails": [null, {"ttl": "1h"}, {"ttl": "1h", '
        '"inputTokens": -5}]}}}',
    ],
    ids=["not-json", "deep", "list", "wrong-types", "infinity", "bool", "bad-details"],
)
def test_unreadable_metadata_keeps_the_reported_counts(metadata):
    (record,) = ingest(model_call(AI_SDK_6, metadata), scope="ai")
    assert (stored(record)["write"], stored(record)["cost"]) == (200, 0.00453)


# An attribute length limit on the sender cuts the JSON string.
@pytest.mark.parametrize(
    "metadata", [json.dumps(anthropic(0, 200))[:-5], "[]"], ids=["cut", "list"]
)
def test_unreadable_metadata_is_logged_once(metadata, caplog):
    # AI SDK 7 repeats the metadata on the agent span, which is never priced, so only the
    # model call is worth a warning.
    agent = {**AI_SDK_7, "gen_ai.operation.name": "invoke_agent"}
    with caplog.at_level(logging.WARNING):
        ingest(model_call(agent, metadata), scope="gen_ai")
        assert "not a JSON object" not in caplog.text
        ingest(model_call(AI_SDK_7, metadata), scope="gen_ai")
    assert f"on span {'bb' * 8} in trace {'aa' * 16} is not a JSON object" in caplog.text


def test_split_larger_than_the_cache_write_is_capped():
    (record,) = ingest(model_call(AI_SDK_6, anthropic(0, 900)), scope="ai")
    assert (stored(record)["write"], stored(record)["write_1h"]) == (200, 200)


def test_agent_span_that_repeats_the_metadata_is_not_priced():
    # ai.generateText carries its model call's usage and metadata again.
    wrapper = {
        "ai.operationId": "ai.generateText",
        "openinference.span.kind": "AGENT",
        "gen_ai.request.model": MODEL,
        "ai.usage.inputTokens": 1300,
        "ai.usage.outputTokens": 50,
        "ai.usage.inputTokenDetails.cacheWriteTokens": 200,
    }
    (record,) = ingest(model_call(wrapper, anthropic(0, 200)), scope="ai")
    assert stored(record)["cost"] is None
