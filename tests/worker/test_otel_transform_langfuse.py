"""Tests for Langfuse OTel attribute mapping in otel_transform (#3805).

Langfuse SDK v3+ spans carry `langfuse.observation.*` attributes. They are a
fallback convention: traceroot/OpenInference/GenAI attributes already present
on the span keep precedence, Langfuse fills the gaps.
"""

import base64
import json

from worker.otel_transform import (
    get_span_kind,
    parse_langfuse_cost,
    parse_langfuse_usage,
    transform_otel_to_clickhouse,
)


def _tid(byte: int = 0x01) -> str:
    return base64.b64encode(bytes([byte] * 16)).decode()


def _sid(byte: int = 0x02) -> str:
    return base64.b64encode(bytes([byte] * 8)).decode()


def _str_attr(key: str, value: str) -> dict:
    return {"key": key, "value": {"stringValue": value}}


def _int_attr(key: str, value: int) -> dict:
    return {"key": key, "value": {"intValue": str(value)}}


def _bool_attr(key: str, value: bool) -> dict:
    return {"key": key, "value": {"boolValue": value}}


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
    # GenAI operation names and MCP also outrank the Langfuse type.
    assert (
        get_span_kind(
            {
                "gen_ai.operation.name": "execute_tool",
                "langfuse.observation.type": "generation",
            },
            None,
        )
        == "TOOL"
    )
    assert (
        get_span_kind(
            {
                "gen_ai.operation.name": "invoke_agent",
                "langfuse.observation.type": "generation",
            },
            None,
        )
        == "AGENT"
    )
    assert (
        get_span_kind(
            {"mcp.method.name": "tools/call", "langfuse.observation.type": "generation"},
            None,
        )
        == "TOOL"
    )


def test_langfuse_generation_populates_model_input_output():
    span = _transform(
        [
            _str_attr("langfuse.observation.type", "generation"),
            _str_attr("langfuse.observation.model.name", "gpt-4o-mini"),
            _str_attr("langfuse.observation.input", '{"messages": [{"role": "user"}]}'),
            _str_attr("langfuse.observation.output", "hello"),
            _str_attr("langfuse.observation.usage_details", '{"input": 18, "output": 4}'),
            _str_attr("langfuse.observation.metadata.prompt_version", "v3"),
            _str_attr("langfuse.trace.metadata.experiment", "exp-1"),
        ]
    )
    assert span["span_kind"] == "LLM"
    assert span["model_name"] == "gpt-4o-mini"
    assert span["input"] == '{"messages": [{"role": "user"}]}'
    assert span["output"] == "hello"
    # Extracted Langfuse attributes must not also land in metadata, but the
    # metadata attributes have no dedicated column and are preserved.
    metadata = json.loads(span["metadata"]) if span.get("metadata") else {}
    assert metadata["langfuse.observation.metadata.prompt_version"] == "v3"
    assert metadata["langfuse.trace.metadata.experiment"] == "exp-1"
    assert not any(
        key.startswith("langfuse.observation.")
        and not key.startswith("langfuse.observation.metadata.")
        for key in metadata
    )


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


def test_langfuse_cache_buckets_are_net_and_cost_sums_without_total():
    # Langfuse buckets are disjoint: input excludes cache, so the stored
    # gross input is input + cache_read + cache_write. The cost fallback
    # likewise sums every bucket when no total is reported.
    span = _transform(
        [
            _str_attr("langfuse.observation.type", "generation"),
            _str_attr("langfuse.observation.model.name", "some-model"),
            _str_attr(
                "langfuse.observation.usage_details",
                '{"input": 18, "output": 4, "cache_read_input_tokens": 10,'
                ' "cache_creation_input_tokens": 2, "total": 34}',
            ),
            _str_attr(
                "langfuse.observation.cost_details",
                '{"input": 0.001, "output": 0.002, "cache_read_input_tokens": 0.0005,'
                ' "cache_creation_input_tokens": 0.00025}',
            ),
        ]
    )
    assert span["input_tokens"] == 30
    assert span["output_tokens"] == 4
    assert span["total_tokens"] == 34
    assert span["usage_details"]["cache_read_tokens"] == 10
    assert span["usage_details"]["cache_write_tokens"] == 2
    assert span["cost"] == 0.00375


def test_cache_only_manual_usage_is_not_overwritten_by_langfuse_fallback():
    # A cache-only traceroot.llm.usage report next to instrumentor totals is
    # deliberate: the Langfuse fallback must not replace it, with or without
    # a Langfuse usage_details attribute on the span.
    span = _transform(
        [
            _str_attr("langfuse.observation.type", "generation"),
            _str_attr("langfuse.observation.model.name", "some-model"),
            _int_attr("llm.token_count.prompt", 1000),
            _int_attr("llm.token_count.completion", 50),
            _bool_attr("traceroot.llm.usage.input_is_net", False),
            _str_attr("traceroot.llm.usage", '{"cache_read_tokens": 900}'),
            _str_attr(
                "langfuse.observation.usage_details",
                '{"input": 18, "output": 4, "cache_read_input_tokens": 10}',
            ),
        ]
    )
    assert span["input_tokens"] == 1000
    assert span["output_tokens"] == 50
    assert span["usage_details"]["cache_read_tokens"] == 900


def test_parse_langfuse_cost_bucket_fallback_edges():
    assert parse_langfuse_cost('{"input": 0.001, "output": 0.002}') == 0.003
    # A present but unusable bucket makes the sum unknowable.
    assert (
        parse_langfuse_cost('{"input": 0.001, "output": 0.002, "cache_read_input_tokens": "x"}')
        is None
    )
    assert parse_langfuse_cost('{"input": 0.001}') is None
    assert parse_langfuse_cost("not json") is None
    assert parse_langfuse_cost(None) is None


def test_parse_langfuse_usage_accepts_dict_and_rejects_non_dict():
    usage = parse_langfuse_usage({"input": 3, "output": 1})
    assert (usage.input_tokens, usage.output_tokens) == (3, 1)
    assert parse_langfuse_usage("[1, 2]").reported() == {}
    assert parse_langfuse_usage(None).reported() == {}


def test_langfuse_embedding_without_usage_does_not_estimate_tokens():
    # Embedding spans use reported usage only: their output is a vector, not
    # generated text, so the text-estimation fallback must not invent counts.
    span = _transform(
        [
            _str_attr("langfuse.observation.type", "embedding"),
            _str_attr("langfuse.observation.model.name", "text-embedding-3-small"),
            _str_attr("langfuse.observation.input", "some text to embed " * 20),
            _str_attr("langfuse.observation.output", "[0.1, 0.2, 0.3]"),
        ]
    )
    assert span["span_kind"] == "LLM"
    assert not span.get("input_tokens")
    assert not span.get("output_tokens")
