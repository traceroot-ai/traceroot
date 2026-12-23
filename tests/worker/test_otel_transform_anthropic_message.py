"""Claude calls traced by OpenInference's Anthropic and LangChain instrumentations, with a
1-hour cache write.

They report one cache-write count and record the response, whose usage has the 1-hour part,
as output.value. The attributes below are the ones openinference-instrumentation-anthropic,
openinference-instrumentation-langchain and their JS packages set, the LangChain outputs
from ChatAnthropic. Each test runs raw OTLP through the real transform, buckets and pricing.
"""

import json
import logging

import pytest

from tests.fixtures.priced_spans import ingest_one, read_side_matches, stored

SCOPES = [
    "openinference.instrumentation.anthropic",
    "@arizeai/openinference-instrumentation-anthropic",
]
# 1000 uncached, 100 read, 200 written, 50 output.
COUNTS = {
    "llm.token_count.prompt": 1300,
    "llm.token_count.completion": 50,
    "llm.token_count.prompt_details.cache_read": 100,
    "llm.token_count.prompt_details.cache_write": 200,
}


def message(five_minute, one_hour):
    split = {"ephemeral_5m_input_tokens": five_minute, "ephemeral_1h_input_tokens": one_hour}
    usage = {
        "input_tokens": 1000,
        "cache_read_input_tokens": 100,
        "cache_creation_input_tokens": 200,
        "cache_creation": split,
        "output_tokens": 50,
    }
    content = [{"type": "text", "text": "hi"}]
    return {"type": "message", "role": "assistant", "content": content, "usage": usage}


LANGCHAIN_SCOPES = [
    "openinference.instrumentation.langchain",
    "@arizeai/openinference-instrumentation-langchain",
]


def langchain_result(response_usage=None, llm_output=None, llm_output_key="llm_output"):
    """A LangChain LLMResult as the LangChain instrumentations record it."""
    metadata = {"model_provider": "anthropic"}
    if response_usage is not None:
        metadata["usage"] = response_usage
    kwargs = {"content": "hi", "response_metadata": metadata}
    generation = {"text": "hi", "message": {"lc": 1, "type": "constructor", "kwargs": kwargs}}
    return {"generations": [[generation]], llm_output_key: llm_output, "type": "LLMResult"}


def claude_call(output, scope=SCOPES[0], **attrs):
    raw = output if isinstance(output, str) else json.dumps(output)
    return ingest_one({**COUNTS, "output.value": raw, **attrs}, scope=scope)


@pytest.mark.parametrize("scope", SCOPES)
def test_one_hour_cache_write_is_priced_at_its_rate(scope):
    record = claude_call(message(50, 150), scope)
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


def test_output_set_by_the_user_does_not_hide_the_message():
    record = claude_call(message(50, 150), **{"traceroot.span.output": "hi"})
    assert record["output"] == "hi"
    assert stored(record)["write_1h"] == 150


def test_one_hour_count_on_the_span_comes_first():
    counted = {"llm.token_count.prompt_details.cache_write_1h": 120}
    assert stored(claude_call(message(50, 150), **counted))["write_1h"] == 120


@pytest.mark.parametrize(
    "output",
    [
        message(200, 0),
        # The split quoted in the model's own text.
        {**message(200, 0), "content": [{"type": "text", "text": json.dumps(message(0, 200))}]},
        [message(0, 200)],
        {"usage": "ephemeral_1h_input_tokens", "ephemeral_1h_input_tokens": 200},
        {"usage": {"cache_creation_input_tokens": 200, "cache_creation": None}},
        # A stream with only 5-minute writes whose total grew after its first event.
        message(50, 0),
        "hi",
    ],
    ids=[
        "five-minute",
        "quoted",
        "list",
        "wrong-usage",
        "null-split",
        "five-minute-stream",
        "text",
    ],
)
def test_other_outputs_keep_the_default_rate(output, caplog):
    with caplog.at_level(logging.WARNING):
        record = claude_call(output)
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (0, 0.00453)
    assert "default rate" not in caplog.text


@pytest.mark.parametrize(
    "output",
    [json.dumps(message(0, 200))[:-5], '{"ephemeral_1h_input_tokens":' + "[" * 100_000],
    ids=["cut", "deep"],
)
def test_unreadable_output_is_logged(output, caplog):
    with caplog.at_level(logging.WARNING):
        record = claude_call(output)
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (0, 0.00453)
    assert f"span {'bb' * 8} in trace {'aa' * 16} has a 1-hour cache write but" in caplog.text


def test_agent_span_that_sums_its_calls_is_not_logged(caplog):
    attrs = {"gen_ai.operation.name": "invoke_agent"}
    with caplog.at_level(logging.WARNING):
        claude_call(message(0, 50), **attrs)
    assert "default rate" not in caplog.text


@pytest.mark.parametrize(
    "output",
    [
        # A stream that fell back to another model: the first event's split, the last total.
        message(0, 5000),
        # A stream whose later steps wrote more to the cache than its first event says.
        message(0, 50),
        json.dumps(message(200, 0)).replace('_1h_input_tokens": 0', '_1h_input_tokens": Infinity'),
        {"usage": {"cache_creation": {"ephemeral_1h_input_tokens": 200}}},
        {"ephemeral_1h_input_tokens": 1, "usage": {"cache_creation": {}}},
    ],
    ids=["larger", "smaller", "infinity", "no-five-minute", "empty-split"],
)
def test_split_that_does_not_add_up_is_logged_and_not_used(output, caplog):
    with caplog.at_level(logging.WARNING):
        record = claude_call(output)
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (0, 0.00453)
    assert f"span {'bb' * 8} in trace {'aa' * 16} do not add up to its 200" in caplog.text


def anthropic_usage(five_minute, one_hour):
    return message(five_minute, one_hour)["usage"]


@pytest.mark.parametrize(
    "scope,output",
    [
        # Python, not streamed: the usage is in llm_output and in the message.
        (
            LANGCHAIN_SCOPES[0],
            langchain_result(anthropic_usage(50, 150), {"usage": anthropic_usage(50, 150)}),
        ),
        # JS, not streamed: the same, under llmOutput.
        (
            LANGCHAIN_SCOPES[1],
            langchain_result(
                anthropic_usage(50, 150), {"usage": anthropic_usage(50, 150)}, "llmOutput"
            ),
        ),
        # JS, streamed: only the message has it, without the input count.
        (
            LANGCHAIN_SCOPES[1],
            langchain_result(
                {
                    "cache_read_input_tokens": 100,
                    "cache_creation_input_tokens": 200,
                    "cache_creation": anthropic_usage(50, 150)["cache_creation"],
                },
                {"tokenUsage": {"promptTokens": 1300}},
                "llmOutput",
            ),
        ),
        # A usage without the split in llm_output does not hide the message's.
        (
            LANGCHAIN_SCOPES[0],
            langchain_result(anthropic_usage(50, 150), {"usage": {"input_tokens": 1000}}),
        ),
        # Nor does a split that is not an object.
        (
            LANGCHAIN_SCOPES[0],
            langchain_result(anthropic_usage(50, 150), {"usage": {"cache_creation": "x"}}),
        ),
    ],
    ids=["python", "js", "js-stream", "split-only-in-message", "malformed-split-first"],
)
def test_langchain_call_prices_its_one_hour_cache_write(scope, output):
    record = claude_call(output, scope)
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


@pytest.mark.parametrize(
    "output",
    [
        # Python streams: LangChain keeps no Anthropic usage at all.
        langchain_result(None, None),
        langchain_result(anthropic_usage(200, 0), {"usage": anthropic_usage(200, 0)}),
        # The split quoted in the model's own text.
        {
            **langchain_result(None, None),
            "generations": [[{"text": json.dumps(message(0, 200))}]],
        },
        {"generations": [], "llm_output": None},
        {"generations": [[]], "llm_output": None},
        {"generations": [["ephemeral_1h_input_tokens"]], "llm_output": "x"},
        {"generations": "ephemeral_1h_input_tokens", "llmOutput": [1]},
    ],
    ids=[
        "python-stream",
        "five-minute",
        "quoted",
        "empty",
        "empty-batch",
        "strings",
        "wrong-types",
    ],
)
def test_other_langchain_outputs_keep_the_default_rate(output, caplog):
    with caplog.at_level(logging.WARNING):
        record = claude_call(output, LANGCHAIN_SCOPES[0])
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (0, 0.00453)
    assert "default rate" not in caplog.text
