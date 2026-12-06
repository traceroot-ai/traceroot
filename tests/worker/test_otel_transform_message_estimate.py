"""Token estimates for spans that report no usage count the message text.

OpenInference spans hold the whole serialized request and response in input.value and
output.value. The estimate should run over the message text on the span instead, and
fall back to the raw values only when the span carries no message attributes.
Claude model names are used so the estimate is the offline `len(text) // 4`.
"""

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import _message_text, transform_otel_to_clickhouse

TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
MODEL = "claude-sonnet-4-20250514"
RAW_REQUEST = '{"id": "chatcmpl-1", "created": 1, "model": "gpt-4o", "messages": []}' * 10
RAW_RESPONSE = '{"id": "chatcmpl-2", "choices": [{"finish_reason": "stop"}]}' * 10


def _run(attrs):
    span = make_span(TRACE_ID, "00f067aa0ba902b7", name="ChatCompletion", attributes=attrs)
    _, out = transform_otel_to_clickhouse(
        make_otel_payload([span], scope_name="openinference.instrumentation.openai"),
        project_id="proj-1",
    )
    return out[0]


def _base():
    return [
        make_attr("openinference.span.kind", "LLM"),
        make_attr("llm.model_name", MODEL),
        make_attr("input.value", RAW_REQUEST),
        make_attr("output.value", RAW_RESPONSE),
    ]


def test_estimate_counts_message_text_not_serialized_payload():
    span = _run(
        [
            *_base(),
            make_attr("llm.input_messages.0.message.content", "x" * 40),
            make_attr("llm.output_messages.0.message.content", "y" * 28),
        ]
    )
    assert span["input_tokens"] == 10
    assert span["output_tokens"] == 7


def test_estimate_counts_tool_call_name_and_arguments():
    span = _run(
        [
            *_base(),
            make_attr("llm.input_messages.0.message.content", "x" * 40),
            make_attr(
                "llm.output_messages.0.message.tool_calls.0.tool_call.function.name", "a" * 12
            ),
            make_attr(
                "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments",
                "b" * 23,
            ),
        ]
    )
    # 12 + newline + 23 = 36 characters
    assert span["output_tokens"] == 9


def test_raw_values_are_the_fallback_without_message_attributes():
    span = _run(_base())
    assert span["input_tokens"] == len(RAW_REQUEST) // 4
    assert span["output_tokens"] == len(RAW_RESPONSE) // 4


def test_each_side_falls_back_on_its_own():
    span = _run([*_base(), make_attr("llm.output_messages.0.message.content", "y" * 28)])
    assert span["input_tokens"] == len(RAW_REQUEST) // 4
    assert span["output_tokens"] == 7


def test_message_text_orders_messages_and_ignores_other_prefix():
    attrs = {
        "llm.output_messages.1.message.content": "second",
        "llm.output_messages.0.message.content": "first",
        "llm.input_messages.0.message.content": "input",
        "llm.output_messages.0.message.role": "assistant",
    }
    assert _message_text(attrs, "llm.output_messages") == "first\nsecond"
    assert _message_text(attrs, "llm.input_messages") == "input"
    assert _message_text({}, "llm.input_messages") is None
