"""Tests for Langfuse OTel attribute mapping in otel_transform (#3805).

Langfuse SDK v3+ spans carry `langfuse.observation.*` attributes. They are a
fallback convention: traceroot/OpenInference/GenAI attributes already present
on the span keep precedence, Langfuse fills the gaps.
"""

import base64
import json

from worker.otel_transform import get_span_kind, transform_otel_to_clickhouse


def _tid(byte: int = 0x01) -> str:
    return base64.b64encode(bytes([byte] * 16)).decode()


def _sid(byte: int = 0x02) -> str:
    return base64.b64encode(bytes([byte] * 8)).decode()


def _str_attr(key: str, value: str) -> dict:
    return {"key": key, "value": {"stringValue": value}}


def _span(attributes: list[dict]) -> dict:
    return {
        "traceId": _tid(),
        "spanId": _sid(),
        "name": "answer",
        "kind": "SPAN_KIND_INTERNAL",
        "startTimeUnixNano": "1700000000000000000",
        "endTimeUnixNano": "1700000001000000000",
        "attributes": attributes,
        "status": {},
    }


def _transform(attributes: list[dict]) -> dict:
    payload = {
        "resourceSpans": [
            {
                "resource": {"attributes": []},
                "scopeSpans": [{"scope": {"name": "langfuse-sdk"}, "spans": [_span(attributes)]}],
            }
        ]
    }
    _, spans = transform_otel_to_clickhouse(payload, "proj-1")
    assert len(spans) == 1
    return spans[0]


def test_langfuse_observation_types_map_to_span_kinds():
    assert get_span_kind({"langfuse.observation.type": "generation"}, None) == "LLM"
    assert get_span_kind({"langfuse.observation.type": "embedding"}, None) == "LLM"
    assert get_span_kind({"langfuse.observation.type": "tool"}, None) == "TOOL"
    assert get_span_kind({"langfuse.observation.type": "agent"}, None) == "AGENT"
    assert get_span_kind({"langfuse.observation.type": "span"}, None) == "SPAN"
    assert get_span_kind({"langfuse.observation.type": "event"}, None) == "SPAN"
    assert get_span_kind({"langfuse.observation.type": "retriever"}, None) == "SPAN"


def test_existing_conventions_keep_precedence_over_langfuse():
    attrs = {
        "openinference.span.kind": "TOOL",
        "langfuse.observation.type": "generation",
    }
    assert get_span_kind(attrs, None) == "TOOL"


def test_langfuse_generation_populates_model_input_output():
    span = _transform(
        [
            _str_attr("langfuse.observation.type", "generation"),
            _str_attr("langfuse.observation.model.name", "gpt-4o-mini"),
            _str_attr("langfuse.observation.input", '{"messages": [{"role": "user"}]}'),
            _str_attr("langfuse.observation.output", "hello"),
            _str_attr("langfuse.observation.usage_details", '{"input": 18, "output": 4}'),
        ]
    )
    assert span["span_kind"] == "LLM"
    assert span["model_name"] == "gpt-4o-mini"
    assert span["input"] == '{"messages": [{"role": "user"}]}'
    assert span["output"] == "hello"
    # Extracted Langfuse attributes must not also land in metadata.
    metadata = json.loads(span["metadata"]) if span.get("metadata") else {}
    assert not any(key.startswith("langfuse.observation.") for key in metadata)


def test_gen_ai_model_keeps_precedence_over_langfuse_model():
    span = _transform(
        [
            _str_attr("langfuse.observation.type", "generation"),
            _str_attr("langfuse.observation.model.name", "langfuse-model"),
            _str_attr("gen_ai.request.model", "genai-model"),
        ]
    )
    assert span["model_name"] == "genai-model"


def test_langfuse_usage_and_cost_details_populate_tokens_and_cost():
    span = _transform(
        [
            _str_attr("langfuse.observation.type", "generation"),
            _str_attr("langfuse.observation.model.name", "some-model"),
            _str_attr(
                "langfuse.observation.usage_details", '{"input": 18, "output": 4, "total": 22}'
            ),
            _str_attr(
                "langfuse.observation.cost_details",
                '{"input": 0.001, "output": 0.002, "total": 0.003}',
            ),
        ]
    )
    assert span["input_tokens"] == 18
    assert span["output_tokens"] == 4
    assert span["cost"] == 0.003


def test_malformed_langfuse_usage_details_is_ignored_not_fatal():
    span = _transform(
        [
            _str_attr("langfuse.observation.type", "generation"),
            _str_attr("langfuse.observation.model.name", "some-model"),
            _str_attr("langfuse.observation.usage_details", "not json"),
            _str_attr("langfuse.observation.cost_details", '{"total": "free"}'),
        ]
    )
    assert span["span_kind"] == "LLM"
    assert span.get("cost") is None
