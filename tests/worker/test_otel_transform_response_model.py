"""Pricing falls back to gen_ai.response.model when the request model has no price.

A GenAI semconv span records the model the caller asked for in
gen_ai.request.model and the model that ran in gen_ai.response.model. The request
can name a deployment or a router alias (an Azure OpenAI deployment, openrouter/auto)
that the price catalog cannot know, while the response names a catalog model.
"""

from unittest.mock import patch

import pytest

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse

TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
GPT_4O = {"input": 0.0000025, "output": 0.00001}
CLAUDE = {"input": 0.000003, "output": 0.000015}
CATALOG = {"gpt-4o": GPT_4O, "gpt-4o-2024-08-06": GPT_4O, "claude-sonnet-4-20250514": CLAUDE}


def _transform(attrs: list[dict]) -> dict:
    payload = make_otel_payload(
        [make_span(TRACE_ID, "00f067aa0ba902b7", name="chat", attributes=attrs)],
        scope_name="pydantic-ai",
    )
    with patch("worker.tokens.pricing.get_model_price", side_effect=CATALOG.get) as lookup:
        _, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
    spans[0]["_lookups"] = [call.args[0] for call in lookup.call_args_list]
    return spans[0]


def _usage_span(request_model: str, response_model: str | None) -> list[dict]:
    attrs = [
        make_attr("gen_ai.operation.name", "chat"),
        make_attr("gen_ai.request.model", request_model),
        make_attr("gen_ai.usage.input_tokens", 1000),
        make_attr("gen_ai.usage.output_tokens", 500),
    ]
    if response_model is not None:
        attrs.append(make_attr("gen_ai.response.model", response_model))
    return attrs


def test_unpriced_request_model_is_priced_from_the_response_model():
    span = _transform(_usage_span("my-gpt4o-deployment", "gpt-4o-2024-08-06"))

    assert span["cost"] == pytest.approx(1000 * GPT_4O["input"] + 500 * GPT_4O["output"])
    # The stored model stays the one the caller asked for.
    assert span["model_name"] == "my-gpt4o-deployment"


def test_priced_request_model_is_kept_when_the_response_model_differs():
    span = _transform(_usage_span("gpt-4o", "claude-sonnet-4-20250514"))

    assert span["cost"] == pytest.approx(1000 * GPT_4O["input"] + 500 * GPT_4O["output"])


def test_no_cost_when_neither_model_has_a_price():
    span = _transform(_usage_span("my-deployment", "some-private-model"))

    assert span["input_tokens"] == 1000
    assert "cost" not in span or span["cost"] is None


def test_span_without_a_response_model_does_no_extra_lookup():
    span = _transform(_usage_span("gpt-4o", None))

    assert span["cost"] == pytest.approx(1000 * GPT_4O["input"] + 500 * GPT_4O["output"])
    assert span["_lookups"] == ["gpt-4o"]


def test_span_whose_response_model_matches_the_request_does_no_extra_lookup():
    span = _transform(_usage_span("gpt-4o", "gpt-4o"))

    assert span["cost"] == pytest.approx(1000 * GPT_4O["input"] + 500 * GPT_4O["output"])
    assert span["_lookups"] == ["gpt-4o"]


def test_estimated_usage_is_priced_from_the_response_model():
    text = "What is the weather in Tokyo and San Francisco today? " * 10
    span = _transform(
        [
            make_attr("openinference.span.kind", "LLM"),
            make_attr("gen_ai.request.model", "prod-claude"),
            make_attr("gen_ai.response.model", "claude-sonnet-4-20250514"),
            make_attr("input.value", text),
            make_attr("output.value", text),
        ]
    )

    # Claude estimates are len(text) // 4, so the expected cost is exact.
    tokens = len(text) // 4
    assert span["input_tokens"] == tokens
    assert span["cost"] == pytest.approx(tokens * CLAUDE["input"] + tokens * CLAUDE["output"])
