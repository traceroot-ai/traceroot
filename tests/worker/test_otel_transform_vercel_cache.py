"""Cache counts of Claude calls through the Vercel AI SDK.

The AI SDK reports one cache-write count, and the 1-hour part only inside the JSON string
ai.response.providerMetadata. generateObject and streamObject spans leave more counts off,
and AI SDK 5 reports an input count without the cache. The attributes below are the ones AI
SDK 5, 6 and 7 set on a model call through @ai-sdk/anthropic, and 6 and 7 through
@ai-sdk/amazon-bedrock. Each test runs raw OTLP through the real transform, buckets and
pricing.
"""

import json
import logging

import pytest

from tests.fixtures.otel_payloads import make_attr, make_span
from tests.fixtures.priced_spans import MODEL, ignored_usage, ingest, read_side_matches, stored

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


# generateObject and streamObject calls with the same usage, and what each span leaves off.
OBJECT = {
    "openinference.span.kind": "LLM",
    "gen_ai.request.model": "claude-" + MODEL,
    "gen_ai.usage.input_tokens": 1300,
    "gen_ai.usage.output_tokens": 50,
}
AI_SDK_6_GENERATE = {**OBJECT, "ai.operationId": "ai.generateObject.doGenerate"}
AI_SDK_6_STREAM = {
    **OBJECT,
    "ai.operationId": "ai.streamObject.doStream",
    "ai.usage.cachedInputTokens": 100,
}
# Every AI SDK 5 call reports Anthropic's input_tokens as is, which leaves out the cache.
AI_SDK_5_GENERATE = {
    **OBJECT,
    "ai.operationId": "ai.generateText.doGenerate",
    "gen_ai.usage.input_tokens": 1000,
}
AI_SDK_5_STREAM = {
    **AI_SDK_5_GENERATE,
    "ai.operationId": "ai.streamText.doStream",
    "ai.usage.cachedInputTokens": 100,
}
AI_SDK_7_OBJECT = {
    **OBJECT,
    "gen_ai.operation.name": "chat",
    "gen_ai.usage.cache_read.input_tokens": 100,
    "ai.usage.inputTokenDetails.noCacheTokens": 1000,
}


def anthropic(five_minute, one_hour):
    split = {"ephemeral_5m_input_tokens": five_minute, "ephemeral_1h_input_tokens": one_hour}
    usage = {
        "input_tokens": 1000,
        "cache_read_input_tokens": 100,
        "cache_creation_input_tokens": 200,
        "cache_creation": split,
    }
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


@pytest.mark.parametrize(
    "scope,attrs,metadata,write_1h,cost",
    [
        ("ai", AI_SDK_6_GENERATE, anthropic(200, 0), 0, 0.00453),
        ("ai", AI_SDK_6_GENERATE, anthropic(50, 150), 150, 0.0048675),
        ("ai", AI_SDK_6_STREAM, anthropic(200, 0), 0, 0.00453),
        ("gen_ai", AI_SDK_7_OBJECT, anthropic(50, 150), 150, 0.0048675),
        ("gen_ai", AI_SDK_7_OBJECT, bedrock((50, "5m"), (150, "1h")), 150, 0.0048675),
        # Without the metadata, the write is known but not its 1-hour part.
        ("gen_ai", AI_SDK_7_OBJECT, None, 0, 0.00453),
    ],
    ids=["6-generate", "6-generate-1h", "6-stream", "7-1h", "7-bedrock-1h", "7-no-metadata"],
)
def test_object_call_is_priced_with_its_cache(scope, attrs, metadata, write_1h, cost):
    (record,) = ingest(model_call(attrs, metadata), scope=scope)
    assert stored(record) == {
        "input": 1300,
        "output": 50,
        "total": 1350,
        "read": 100,
        "write": 200,
        "write_1h": write_1h,
        "cost": cost,
    }
    assert read_side_matches(record)


@pytest.mark.parametrize("attrs", [AI_SDK_5_GENERATE, AI_SDK_5_STREAM], ids=["generate", "stream"])
@pytest.mark.parametrize(
    "five_minute,one_hour,cost", [(200, 0, 0.00453), (50, 150, 0.0048675)], ids=["5m", "1h"]
)
def test_ai_sdk_5_call_gains_its_cache(attrs, five_minute, one_hour, cost):
    (record,) = ingest(model_call(attrs, anthropic(five_minute, one_hour)), scope="ai")
    assert stored(record) == {
        "input": 1300,
        "output": 50,
        "total": 1350,
        "read": 100,
        "write": 200,
        "write_1h": one_hour,
        "cost": cost,
    }
    assert read_side_matches(record)


@pytest.mark.parametrize("attrs", [AI_SDK_5_GENERATE, AI_SDK_5_STREAM], ids=["generate", "stream"])
def test_ai_sdk_5_cache_read_larger_than_its_input(attrs):
    # An agent's later turns: most of the prompt is read from the cache, nothing is written.
    usage = {"input_tokens": 1000, "cache_read_input_tokens": 50_000}
    if "ai.usage.cachedInputTokens" in attrs:
        attrs = {**attrs, "ai.usage.cachedInputTokens": 50_000}
    (record,) = ingest(model_call(attrs, {"anthropic": {"usage": usage}}), scope="ai")
    assert (stored(record)["input"], stored(record)["read"]) == (51_000, 50_000)
    assert stored(record)["cost"] == 0.01875


def test_other_vendors_model_keeps_its_input():
    # An API behind the Anthropic provider can count the cache in input_tokens.
    attrs = {**AI_SDK_5_GENERATE, "gen_ai.request.model": "synthetic-m2"}
    (record,) = ingest(model_call(attrs, anthropic(200, 0)), scope="ai")
    assert (stored(record)["input"], stored(record)["write"]) == (1000, 0)


def test_declared_gross_input_is_not_overruled():
    attrs = {**AI_SDK_5_GENERATE, "traceroot.llm.usage.input_is_net": False}
    (record,) = ingest(model_call(attrs, anthropic(200, 0)), scope="ai")
    assert (stored(record)["input"], stored(record)["write"]) == (1000, 0)


def test_cache_read_without_a_write_is_added():
    metadata = {"anthropic": {"usage": {"input_tokens": 1000, "cache_read_input_tokens": 300}}}
    (record,) = ingest(model_call(AI_SDK_6_GENERATE, metadata), scope="ai")
    assert (stored(record)["read"], stored(record)["write"]) == (300, 0)
    assert stored(record)["cost"] == 0.00384


@pytest.mark.parametrize(
    "attrs,metadata",
    [
        # With compaction AI SDK 5 reports the sum of the steps, which can be larger than the
        # cache.
        ({**AI_SDK_6_GENERATE, "gen_ai.usage.input_tokens": 9000}, anthropic(200, 0)),
        # Bedrock's metadata has the write but no read and no input count.
        (AI_SDK_6_GENERATE, bedrock((200, "5m"))),
        # What is left of the input could be reads or writes.
        ({**OBJECT, "ai.usage.inputTokenDetails.noCacheTokens": 1000}, None),
        ({**AI_SDK_7_OBJECT, "gen_ai.request.model": "gpt-synthetic"}, None),
    ],
    ids=["ai-sdk-5-compaction", "bedrock", "no-read-count", "not-claude"],
)
def test_counts_that_cannot_be_trusted_add_no_write(attrs, metadata):
    (record,) = ingest(model_call(attrs, metadata), scope="ai")
    assert stored(record)["input"] == attrs["gen_ai.usage.input_tokens"]
    assert stored(record)["write"] == 0


def test_compaction_uses_the_uncached_count_the_span_reports():
    # The span sums the steps; the metadata has the last step's input and all of the cache.
    attrs = {
        **AI_SDK_7_OBJECT,
        "gen_ai.usage.input_tokens": 9300,
        "ai.usage.inputTokenDetails.noCacheTokens": 9000,
    }
    (record,) = ingest(model_call(attrs, anthropic(50, 150)), scope="gen_ai")
    details = stored(record)
    assert (details["read"], details["write"], details["write_1h"]) == (100, 200, 150)


def test_one_hour_count_on_the_span_is_kept():
    attrs = {**AI_SDK_7_OBJECT, "gen_ai.usage.cache_creation.ephemeral_1h_input_tokens": 120}
    (record,) = ingest(model_call(attrs, None), scope="gen_ai")
    assert (stored(record)["write"], stored(record)["write_1h"]) == (200, 120)


def test_one_hour_count_reported_twice_is_not_called_ignored():
    usage = json.dumps({"cache_write_tokens": 200, "cache_write_1h_tokens": 150})
    attrs = {**AI_SDK_6, "traceroot.llm.usage": usage}
    (record,) = ingest(model_call(attrs, anthropic(50, 150)), scope="ai")
    assert stored(record)["write_1h"] == 150
    assert ignored_usage(record) is None


@pytest.mark.parametrize("attrs", [AI_SDK_6_GENERATE, AI_SDK_7_OBJECT], ids=["6", "7"])
def test_declared_net_input_gains_its_cache(attrs):
    net = {"gen_ai.usage.input_tokens": 1000, "traceroot.llm.usage.input_is_net": True}
    (record,) = ingest(model_call({**attrs, **net}, anthropic(200, 0)), scope="ai")
    assert (stored(record)["input"], stored(record)["cost"]) == (1300, 0.00453)


def test_reported_usage_json_comes_before_the_metadata():
    attrs = {
        **AI_SDK_6_GENERATE,
        "traceroot.llm.usage": json.dumps({"cache_read_tokens": 50, "cache_write_tokens": 100}),
        "traceroot.llm.usage.input_is_net": False,
    }
    (record,) = ingest(model_call(attrs, anthropic(200, 0)), scope="ai")
    assert (stored(record)["read"], stored(record)["write"]) == (50, 100)


def test_write_from_the_usage_json_gets_its_one_hour_part():
    attrs = {
        **AI_SDK_6_GENERATE,
        "traceroot.llm.usage": json.dumps({"cache_read_tokens": 100, "cache_write_tokens": 200}),
        "traceroot.llm.usage.input_is_net": False,
    }
    (record,) = ingest(model_call(attrs, anthropic(50, 150)), scope="ai")
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (150, 0.0048675)


def test_metadata_that_adds_nothing_is_not_logged(caplog):
    # generateObject's agent span repeats the metadata and is never priced.
    agent = {**OBJECT, "openinference.span.kind": "AGENT"}
    del agent["gen_ai.usage.input_tokens"], agent["gen_ai.usage.output_tokens"]
    with caplog.at_level(logging.WARNING):
        ingest(model_call(AI_SDK_6_STREAM, '{"openai": {"logprobs": [['), scope="ai")
        ingest(model_call(agent, '{"anthropic": {"usage": {'), scope="ai")
    assert "not a JSON object" not in caplog.text
