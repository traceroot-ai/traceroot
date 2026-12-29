"""Unit tests for OTEL → ClickHouse transformation logic."""

import base64
from datetime import datetime
from typing import ClassVar

import pytest

from tests.fixtures.otel_payloads import (
    make_attr,
    make_exception_event,
    make_otel_payload,
    make_span,
)
from worker.otel_transform import (
    attributes_to_dict,
    decode_otel_id,
    extract_attribute_value,
    first_present_number,
    get_span_kind,
    int_or_zero,
    nanos_to_datetime,
    transform_otel_to_clickhouse,
)


class TestFirstPresentNumber:
    """A malformed high-priority token attr must not suppress a valid fallback."""

    def test_malformed_high_priority_falls_through_to_valid_fallback(self):
        # "" (present-but-empty) and "abc" (non-numeric) must be skipped so the
        # valid lower-priority key is used — otherwise the cache/token count is
        # silently undercounted and the cost is wrong.
        attrs = {"high": "", "mid": "abc", "low": 1000}
        assert first_present_number(attrs, ["high", "mid", "low"]) == 1000

    def test_valid_zero_is_not_skipped(self):
        # 0 is a legitimate token count and must win over lower-priority keys.
        attrs = {"high": 0, "low": 500}
        assert first_present_number(attrs, ["high", "low"]) == 0

    def test_all_missing_or_malformed_returns_none(self):
        attrs = {"high": "", "mid": None, "low": "x"}
        assert first_present_number(attrs, ["high", "mid", "low"]) is None

    def test_numeric_string_is_usable(self):
        assert first_present_number({"k": "4528"}, ["k"]) == "4528"


class TestIntOrZero:
    """int_or_zero must never crash ingestion on present-but-non-numeric values."""

    def test_none_and_missing_become_zero(self):
        assert int_or_zero(None) == 0

    def test_empty_string_becomes_zero(self):
        # first_present returns "" for a present-but-empty attribute; int("") would raise.
        assert int_or_zero("") == 0

    def test_non_numeric_string_becomes_zero(self):
        assert int_or_zero("abc") == 0

    def test_numeric_string_parses(self):
        assert int_or_zero("4528") == 4528

    def test_ints_and_floats_parse(self):
        assert int_or_zero(42) == 42
        assert int_or_zero(3.9) == 3


# ── decode_otel_id ──────────────────────────────────────────────────────


class TestDecodeOtelId:
    def test_valid_16_byte_trace_id(self):
        hex_id = "0123456789abcdef0123456789abcdef"
        b64 = base64.b64encode(bytes.fromhex(hex_id)).decode()
        assert decode_otel_id(b64) == hex_id

    def test_valid_8_byte_span_id(self):
        hex_id = "0123456789abcdef"
        b64 = base64.b64encode(bytes.fromhex(hex_id)).decode()
        assert decode_otel_id(b64) == hex_id

    def test_none_returns_none(self):
        assert decode_otel_id(None) is None

    def test_empty_string_returns_none(self):
        assert decode_otel_id("") is None

    def test_invalid_base64_returns_raw(self):
        raw = "not-valid-base64!!!"
        assert decode_otel_id(raw) == raw

    def test_all_zero_span_id_returns_none(self):
        # Some emitters send zero-filled bytes for "no parent"; OTLP treats
        # all-zero IDs as absent.
        b64 = base64.b64encode(bytes(8)).decode()
        assert decode_otel_id(b64) is None

    def test_all_zero_trace_id_returns_none(self):
        b64 = base64.b64encode(bytes(16)).decode()
        assert decode_otel_id(b64) is None


# ── nanos_to_datetime ───────────────────────────────────────────────────


class TestNanosToDatetime:
    def test_int_nanos(self):
        # 2024-01-15 12:00:00 UTC
        nanos = 1705320000000000000
        result = nanos_to_datetime(nanos)
        assert result == datetime(2024, 1, 15, 12, 0, 0)

    def test_string_nanos(self):
        result = nanos_to_datetime("1705320000000000000")
        assert result == datetime(2024, 1, 15, 12, 0, 0)

    def test_none_returns_none(self):
        assert nanos_to_datetime(None) is None

    def test_empty_string_returns_none(self):
        assert nanos_to_datetime("") is None

    def test_zero_returns_epoch(self):
        result = nanos_to_datetime(0)
        assert result == datetime(1970, 1, 1, 0, 0, 0)


# ── extract_attribute_value ─────────────────────────────────────────────


class TestExtractAttributeValue:
    def test_string_value(self):
        assert extract_attribute_value({"stringValue": "hello"}) == "hello"

    def test_int_value(self):
        assert extract_attribute_value({"intValue": "42"}) == 42

    def test_bool_value(self):
        assert extract_attribute_value({"boolValue": True}) is True

    def test_double_value(self):
        assert extract_attribute_value({"doubleValue": 3.14}) == 3.14

    def test_array_value(self):
        result = extract_attribute_value(
            {"arrayValue": {"values": [{"stringValue": "a"}, {"stringValue": "b"}]}}
        )
        assert result == ["a", "b"]

    def test_kvlist_value(self):
        result = extract_attribute_value(
            {"kvlistValue": {"values": [{"key": "k1", "value": {"stringValue": "v1"}}]}}
        )
        assert result == {"k1": "v1"}

    def test_kvlist_entry_without_value_or_key(self):
        # MessageToDict omits an unset value and an empty key.
        result = extract_attribute_value(
            {"kvlistValue": {"values": [{"key": "a"}, {"value": {"stringValue": "x"}}]}}
        )
        assert result == {"a": None, "": "x"}

    def test_unknown_returns_none(self):
        assert extract_attribute_value({}) is None


# ── attributes_to_dict ──────────────────────────────────────────────────


class TestAttributesToDict:
    def test_mixed_attrs(self):
        attrs = [
            {"key": "foo", "value": {"stringValue": "bar"}},
            {"key": "count", "value": {"intValue": "42"}},
            {"key": "active", "value": {"boolValue": True}},
        ]
        result = attributes_to_dict(attrs)
        assert result == {"foo": "bar", "count": 42, "active": True}

    def test_empty_list(self):
        assert attributes_to_dict([]) == {}


# ── get_span_kind ───────────────────────────────────────────────────────


class TestGetSpanKind:
    def test_explicit_traceroot_llm(self):
        assert get_span_kind({"traceroot.span.type": "LLM"}, None) == "LLM"

    def test_explicit_traceroot_agent(self):
        assert get_span_kind({"traceroot.span.type": "agent"}, None) == "AGENT"

    def test_openinference_agent(self):
        assert get_span_kind({"openinference.span.kind": "AGENT"}, None) == "AGENT"

    def test_openinference_tool(self):
        assert get_span_kind({"openinference.span.kind": "TOOL"}, None) == "TOOL"

    def test_chain_maps_to_span(self):
        assert get_span_kind({"openinference.span.kind": "CHAIN"}, None) == "SPAN"

    def test_infer_from_gen_ai_system(self):
        assert get_span_kind({"gen_ai.system": "openai"}, None) == "LLM"

    def test_infer_from_llm_model_name(self):
        assert get_span_kind({"llm.model_name": "gpt-4"}, None) == "LLM"

    def test_infer_from_traceroot_llm_model(self):
        assert get_span_kind({"traceroot.llm.model": "gpt-4o"}, None) == "LLM"

    def test_default_is_span(self):
        assert get_span_kind({}, None) == "SPAN"


# ── transform_otel_to_clickhouse ────────────────────────────────────────


class TestTransformOtelToClickhouse:
    def test_empty_payload(self):
        traces, spans = transform_otel_to_clickhouse({"resourceSpans": []}, "proj-1")
        assert traces == []
        assert spans == []

    def test_empty_resource_spans_key(self):
        traces, spans = transform_otel_to_clickhouse({}, "proj-1")
        assert traces == []
        assert spans == []

    def test_single_root_span(self):
        """Root span (no parent) creates both trace and span records."""
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload([make_span(trace_hex, span_hex, name="my-trace")])
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert len(traces) == 1
        assert len(spans) == 1
        assert traces[0]["trace_id"] == trace_hex
        assert traces[0]["project_id"] == "proj-1"
        assert traces[0]["name"] == "my-trace"
        assert spans[0]["span_id"] == span_hex
        assert spans[0]["trace_id"] == trace_hex
        assert spans[0]["parent_span_id"] is None
        assert spans[0]["span_kind"] == "SPAN"
        assert spans[0]["status"] == "OK"

    def test_zero_filled_parent_span_id_treated_as_root(self):
        """A zero-byte parentSpanId must normalize to None so the span is a root."""
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [make_span(trace_hex, span_hex, name="root", parent_span_id_hex="00" * 8)]
        )
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert spans[0]["parent_span_id"] is None
        assert len(traces) == 1
        assert traces[0]["name"] == "root"

    def test_child_span_does_not_create_trace(self):
        """Child span creates span record but not trace record."""
        trace_hex = "aa" * 16
        root_hex = "bb" * 8
        child_hex = "cc" * 8
        payload = make_otel_payload(
            [
                make_span(trace_hex, root_hex, name="root"),
                make_span(trace_hex, child_hex, name="child", parent_span_id_hex=root_hex),
            ]
        )
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert len(traces) == 1  # Only root creates trace
        assert len(spans) == 2
        assert traces[0]["name"] == "root"

    @pytest.mark.parametrize("outer_first", [False, True])
    def test_placeholder_uses_earliest_child_start(self, outer_first):
        # The inner call ends first. Using its start would put the outer call
        # outside the trace reader's one-hour lookback while the root is pending.
        trace_id = "aa" * 16
        start = 1_705_320_000_000_000_000
        minute = 60_000_000_000
        outer = make_span(
            trace_id,
            "bb" * 8,
            parent_span_id_hex="cc" * 8,
            start_nanos=start,
            end_nanos=start + 92 * minute,
        )
        inner = make_span(
            trace_id,
            "dd" * 8,
            parent_span_id_hex="bb" * 8,
            start_nanos=start + 90 * minute,
            end_nanos=start + 91 * minute,
        )
        payload = make_otel_payload([outer, inner] if outer_first else [inner, outer])
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert len(spans) == 2
        assert traces[0]["trace_start_time"] == nanos_to_datetime(outer["startTimeUnixNano"])

    @pytest.mark.parametrize("root_first", [False, True])
    def test_root_start_wins_even_when_child_clock_is_behind(self, root_first):
        trace_id = "aa" * 16
        root = make_span(trace_id, "bb" * 8, start_nanos=1_705_320_000_500_000_000)
        child = make_span(trace_id, "cc" * 8, parent_span_id_hex="bb" * 8)
        payload = make_otel_payload([root, child] if root_first else [child, root])
        traces, _ = transform_otel_to_clickhouse(payload, "proj-1")

        assert traces[0]["trace_start_time"] == nanos_to_datetime(root["startTimeUnixNano"])

    def test_root_span_input_output_propagates_to_trace(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("traceroot.span.input", "hello"),
                        make_attr("traceroot.span.output", "world"),
                    ],
                )
            ]
        )
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert traces[0]["input"] == "hello"
        assert traces[0]["output"] == "world"
        assert spans[0]["input"] == "hello"
        assert spans[0]["output"] == "world"

    def test_user_session_from_root_span(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("traceroot.trace.user_id", "user-123"),
                        make_attr("traceroot.trace.session_id", "sess-456"),
                    ],
                )
            ]
        )
        traces, _ = transform_otel_to_clickhouse(payload, "proj-1")

        assert traces[0]["user_id"] == "user-123"
        assert traces[0]["session_id"] == "sess-456"

    def test_user_session_from_child_when_root_has_none(self):
        trace_hex = "aa" * 16
        root_hex = "bb" * 8
        child_hex = "cc" * 8
        payload = make_otel_payload(
            [
                make_span(trace_hex, root_hex, name="root"),
                make_span(
                    trace_hex,
                    child_hex,
                    parent_span_id_hex=root_hex,
                    attributes=[make_attr("user.id", "child-user")],
                ),
            ]
        )
        traces, _ = transform_otel_to_clickhouse(payload, "proj-1")

        assert traces[0]["user_id"] == "child-user"

    def test_git_metadata_from_child_before_root_arrives(self):
        """Repo/ref should be available during live streaming, not only at trace end."""
        trace_hex = "aa" * 16
        root_hex = "bb" * 8
        child_hex = "cc" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    child_hex,
                    name="llm-call",
                    parent_span_id_hex=root_hex,
                    attributes=[
                        make_attr("traceroot.git.repo", "https://github.com/acme/agent"),
                        make_attr("traceroot.git.ref", "feature/live-debug"),
                    ],
                )
            ]
        )

        traces, _ = transform_otel_to_clickhouse(payload, "proj-1")

        assert len(traces) == 1
        assert traces[0]["git_repo"] == "https://github.com/acme/agent"
        assert traces[0]["git_ref"] == "feature/live-debug"

    def test_root_git_metadata_overrides_child_candidate(self):
        """If root and child disagree, root remains the authoritative trace value."""
        trace_hex = "aa" * 16
        root_hex = "bb" * 8
        child_hex = "cc" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    child_hex,
                    name="tool-call",
                    parent_span_id_hex=root_hex,
                    attributes=[
                        make_attr("traceroot.git.repo", "https://github.com/acme/stale-agent"),
                        make_attr("traceroot.git.ref", "stale-ref"),
                    ],
                ),
                make_span(
                    trace_hex,
                    root_hex,
                    name="agent-run",
                    attributes=[
                        make_attr("traceroot.git.repo", "https://github.com/acme/agent"),
                        make_attr("traceroot.git.ref", "main"),
                    ],
                ),
            ]
        )

        traces, _ = transform_otel_to_clickhouse(payload, "proj-1")

        assert len(traces) == 1
        assert traces[0]["git_repo"] == "https://github.com/acme/agent"
        assert traces[0]["git_ref"] == "main"

    def test_child_git_metadata_survives_when_root_has_none(self):
        """Older or partial root spans should not clear git metadata from child spans."""
        trace_hex = "aa" * 16
        root_hex = "bb" * 8
        child_hex = "cc" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    child_hex,
                    name="tool-call",
                    parent_span_id_hex=root_hex,
                    attributes=[
                        make_attr("traceroot.git.repo", "https://github.com/acme/agent"),
                        make_attr("traceroot.git.ref", "main"),
                    ],
                ),
                make_span(trace_hex, root_hex, name="agent-run"),
            ]
        )

        traces, _ = transform_otel_to_clickhouse(payload, "proj-1")

        assert len(traces) == 1
        assert traces[0]["git_repo"] == "https://github.com/acme/agent"
        assert traces[0]["git_ref"] == "main"

    def test_skip_span_with_missing_ids(self):
        """Spans without traceId/spanId are skipped."""
        payload = {
            "resourceSpans": [
                {
                    "resource": {"attributes": []},
                    "scopeSpans": [
                        {
                            "scope": {"name": "test"},
                            "spans": [{"name": "bad-span", "attributes": []}],
                        }
                    ],
                }
            ]
        }
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert traces == []
        assert spans == []

    def test_error_status(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload([make_span(trace_hex, span_hex, status_code=2)])
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert spans[0]["status"] == "ERROR"

    def test_error_status_string_code(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        span = make_span(trace_hex, span_hex)
        span["status"] = {"code": "STATUS_CODE_ERROR", "message": "something failed"}
        payload = make_otel_payload([span])
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert spans[0]["status"] == "ERROR"
        assert spans[0]["status_message"] == "something failed"

    def test_multiple_traces(self):
        trace1 = "aa" * 16
        trace2 = "bb" * 16
        span1 = "11" * 8
        span2 = "22" * 8
        payload = make_otel_payload(
            [
                make_span(trace1, span1, name="trace-one"),
                make_span(trace2, span2, name="trace-two"),
            ]
        )
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert len(traces) == 2
        assert len(spans) == 2
        trace_names = {t["name"] for t in traces}
        assert trace_names == {"trace-one", "trace-two"}

    def test_traceroot_span_type_attribute(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[make_attr("traceroot.span.type", "LLM")],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["span_kind"] == "LLM"

    def test_openinference_span_kind_attribute(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[make_attr("openinference.span.kind", "AGENT")],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["span_kind"] == "AGENT"

    def test_genai_model_extracts_model_name(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[make_attr("gen_ai.request.model", "gpt-4o")],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["model_name"] == "gpt-4o"

    def test_api_tokens_preferred_over_estimation(self):
        """API-provided token counts should be used over text-based estimation."""
        from unittest.mock import patch

        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("gen_ai.request.model", "gpt-4o"),
                        make_attr("gen_ai.usage.input_tokens", 100),
                        make_attr("gen_ai.usage.output_tokens", 50),
                    ],
                )
            ]
        )
        mock_prices = {"input": 0.0000025, "output": 0.00001}
        with patch("worker.tokens.pricing.get_model_price", return_value=mock_prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert spans[0]["input_tokens"] == 100
        assert spans[0]["output_tokens"] == 50
        assert spans[0]["total_tokens"] == 150
        assert spans[0]["cost"] is not None

    def test_decision_span_tokens_and_cost(self):
        """OpenInference DECISION spans report model and usage under decision.*."""
        from unittest.mock import patch

        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("openinference.span.kind", "DECISION"),
                        make_attr("decision.model_name", "jev-1.13.0"),
                        make_attr("decision.token_count.input", 100),
                        make_attr("decision.token_count.output", 50),
                    ],
                )
            ]
        )
        mock_prices = {"input": 0.0000025, "output": 0.00001}
        with patch("worker.tokens.pricing.get_model_price", return_value=mock_prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert spans[0]["span_kind"] == "DECISION"
        assert spans[0]["model_name"] == "jev-1.13.0"
        assert spans[0]["input_tokens"] == 100
        assert spans[0]["output_tokens"] == 50
        assert spans[0]["total_tokens"] == 150
        assert spans[0]["cost"] == pytest.approx(100 * 0.0000025 + 50 * 0.00001)

    def test_detector_decisions_span_keeps_tokens_and_the_runs_cost(self):
        """The detector's OpenAI Decisions span is costed at the run's cost, not list price.

        Decisions output is free, but gpt-6-luna's row prices output, so the
        worker sends the run's cost as llm.cost.total; the reported tokens,
        output and cache included, are still stored as they are.
        """
        from unittest.mock import patch

        gpt_6_luna = {
            "input": 0.0000001,
            "output": 0.0000005,
            "cacheRead": 0.00000001,
            "cacheWrite": 0.000000125,
        }
        run_cost = (
            300 * gpt_6_luna["input"]
            + 600 * gpt_6_luna["cacheRead"]
            + 100 * gpt_6_luna["cacheWrite"]
        )
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=[
                        make_attr("traceroot.span.type", "DECISION"),
                        make_attr("traceroot.llm.model", "gpt-6-luna"),
                        make_attr("decision.system", "openai"),
                        make_attr("decision.model_name", "gpt-6-luna"),
                        make_attr("gen_ai.usage.input_tokens", 1000),
                        make_attr("gen_ai.usage.output_tokens", 7),
                        make_attr("gen_ai.usage.cache_read.input_tokens", 600),
                        make_attr("gen_ai.usage.cache_creation.input_tokens", 100),
                        make_attr("decision.token_count.input", 1000),
                        make_attr("decision.token_count.output", 7),
                        make_attr("llm.cost.total", run_cost),
                    ],
                )
            ],
            scope_name="traceroot.detector-worker",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=gpt_6_luna):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        span = spans[0]
        assert span["span_kind"] == "DECISION"
        assert span["model_name"] == "gpt-6-luna"
        assert span["input_tokens"] == 1000
        assert span["output_tokens"] == 7
        assert span["usage_details"]["cache_read_tokens"] == 600
        assert span["usage_details"]["cache_write_tokens"] == 100
        assert span["cost"] == pytest.approx(run_cost)

    @pytest.mark.parametrize(
        ("scope_name", "input_attr", "cache_read_attr", "cache_write_attr"),
        [
            # OpenInference Anthropic — the verified dominant path. Cache is under
            # llm.token_count.prompt_details.* and the prompt is GROSS.
            (
                "openinference.instrumentation.anthropic",
                "llm.token_count.prompt",
                "llm.token_count.prompt_details.cache_read",
                "llm.token_count.prompt_details.cache_write",
            ),
            # pydantic-ai native gen_ai.usage.* keys.
            (
                "pydantic-ai",
                "gen_ai.usage.input_tokens",
                "gen_ai.usage.cache_read.input_tokens",
                "gen_ai.usage.cache_creation.input_tokens",
            ),
            # OTel GenAI semantic conventions keys.
            (
                "otel-genai",
                "gen_ai.usage.input_tokens",
                "gen_ai.usage.cache_read.input_tokens",
                "gen_ai.usage.cache_write.input_tokens",
            ),
            # pydantic-ai version variants whose cache key names differ — must
            # still be detected so cache isn't silently missed (then overcharged).
            (
                "pydantic-ai",
                "gen_ai.usage.input_tokens",
                "gen_ai.usage.cache_read_tokens",
                "gen_ai.usage.details.cache_creation_input_tokens",
            ),
            (
                "pydantic-ai",
                "gen_ai.usage.input_tokens",
                "gen_ai.usage.details.cache_read_input_tokens",
                "gen_ai.usage.details.cache_write_tokens",
            ),
            # traceroot SDKs' Claude Agent SDK instrumentation spells cache-write
            # with Anthropic's own "cache_creation" word (python and ts both emit
            # this exact key); both sum input + cache_read + cache_creation into
            # llm.token_count.prompt, so the prompt arrives GROSS.
            (
                "traceroot.claude-agent-sdk",
                "llm.token_count.prompt",
                "llm.token_count.prompt_details.cache_read",
                "llm.token_count.prompt_details.cache_creation",
            ),
            # Vercel AI SDK: gen_ai totals are emitted natively on doGenerate
            # spans, but cache detail exists only under the raw ai.* namespace.
            (
                "ai",
                "gen_ai.usage.input_tokens",
                "ai.usage.cachedInputTokens",
                "ai.usage.inputTokenDetails.cacheWriteTokens",
            ),
            (
                "ai",
                "gen_ai.usage.input_tokens",
                "ai.usage.inputTokenDetails.cacheReadTokens",
                "ai.usage.inputTokenDetails.cacheWriteTokens",
            ),
        ],
    )
    def test_cache_heavy_span_subtracts_before_pricing(
        self, scope_name, input_attr, cache_read_attr, cache_write_attr
    ):
        """Cost must price each token once: gross input is reduced by cache."""
        from unittest.mock import patch

        prices = {
            "input": 0.000003,
            "output": 0.000015,
            "cacheRead": 0.0000003,
            "cacheWrite": 0.00000375,
        }
        # gross input = 1000, of which 900 cache-read + 50 cache-write => 50 uncached
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=[
                        make_attr("gen_ai.request.model", "claude-3-5-sonnet"),
                        make_attr(input_attr, 1000),
                        make_attr("llm.token_count.completion", 0)
                        if input_attr.startswith("llm.")
                        else make_attr("gen_ai.usage.output_tokens", 0),
                        make_attr(cache_read_attr, 900),
                        make_attr(cache_write_attr, 50),
                    ],
                )
            ],
            scope_name=scope_name,
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        expected = (
            50 * prices["input"]
            + 0 * prices["output"]
            + 900 * prices["cacheRead"]
            + 50 * prices["cacheWrite"]
        )
        assert spans[0]["cost"] == pytest.approx(expected)
        # Stored input_tokens stays GROSS (display continuity; PR B revisits).
        assert spans[0]["input_tokens"] == 1000

    def test_vercel_do_generate_cache_details_persist_to_usage_details(self):
        """Vercel AI SDK doGenerate spans emit gen_ai.* totals but expose the
        cache and reasoning split only under the raw ai.usage.* namespace; the
        split must land in usage_details rather than zero out."""
        from unittest.mock import patch

        prices = {
            "input": 0.000003,
            "output": 0.000015,
            "cacheRead": 0.0000003,
            "cacheWrite": 0.00000375,
        }
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    name="ai.generateText.doGenerate",
                    attributes=[
                        make_attr("gen_ai.request.model", "claude-sonnet-4-5"),
                        make_attr("gen_ai.usage.input_tokens", 28466),
                        make_attr("gen_ai.usage.output_tokens", 120),
                        make_attr("ai.usage.cachedInputTokens", 22041),
                        make_attr("ai.usage.inputTokenDetails.cacheReadTokens", 22041),
                        make_attr("ai.usage.inputTokenDetails.cacheWriteTokens", 6422),
                        make_attr("ai.usage.inputTokenDetails.noCacheTokens", 3),
                        make_attr("ai.usage.outputTokenDetails.reasoningTokens", 64),
                    ],
                )
            ],
            scope_name="ai",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert spans[0]["usage_details"]["cache_read_tokens"] == 22041
        assert spans[0]["usage_details"]["cache_write_tokens"] == 6422
        assert spans[0]["usage_details"]["reasoning_tokens"] == 64
        # Gross input reconciles with the breakdown: 3 + 22041 + 6422.
        assert spans[0]["input_tokens"] == 28466
        assert spans[0]["output_tokens"] == 120
        # Cache-discounted cost, not the whole input at the uncached rate.
        expected = (
            3 * prices["input"]
            + 120 * prices["output"]
            + 22041 * prices["cacheRead"]
            + 6422 * prices["cacheWrite"]
        )
        assert spans[0]["cost"] == pytest.approx(expected)

    def test_vercel_agent_wrapper_raw_totals_not_double_counted(self):
        """The ai.generateText AGENT wrapper carries ai.usage.* GROSS totals that
        restate the SUM of its LLM doGenerate children (the SDK aggregates them
        onto the wrapper). The wrapper must NOT be priced from those totals, or
        the trace is charged twice. Only the LLM children — which carry the
        normalized llm.*/gen_ai.* keys — count.

        Span shapes are taken verbatim from a live ai@6 +
        @arizeai/openinference-vercel run: wrapper in/out = 203/178 = sum of the
        two children (67/46 + 136/132)."""
        from unittest.mock import patch

        prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0, "cacheWrite": 0.0}

        def llm_child(span_id_hex, prompt, completion):
            return make_span(
                "aa" * 16,
                span_id_hex,
                name="ai.generateText.doGenerate",
                parent_span_id_hex="bb" * 8,
                attributes=[
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", "gpt-4o-mini"),
                    make_attr("llm.token_count.prompt", prompt),
                    make_attr("llm.token_count.completion", completion),
                    # Vercel stamps its raw totals on the LLM span too; the
                    # normalized keys above take priority, so these are redundant.
                    make_attr("ai.usage.inputTokens", prompt),
                    make_attr("ai.usage.outputTokens", completion),
                ],
            )

        payload = make_otel_payload(
            [
                # AGENT wrapper: openinference.span.kind=AGENT (set by the vercel
                # processor by function name) and ONLY raw ai.usage.* aggregates.
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    name="ai.generateText",
                    attributes=[
                        make_attr("openinference.span.kind", "AGENT"),
                        make_attr("llm.model_name", "gpt-4o-mini"),
                        make_attr("ai.usage.inputTokens", 203),
                        make_attr("ai.usage.outputTokens", 178),
                    ],
                ),
                llm_child("cc" * 8, 67, 46),
                llm_child("dd" * 8, 136, 132),
            ],
            scope_name="ai",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        by_id = {s["span_id"]: s for s in spans}
        wrapper = next(s for s in spans if s["name"] == "ai.generateText")
        children = [s for s in spans if s["name"] == "ai.generateText.doGenerate"]

        # Wrapper contributes nothing — its ai.usage.* aggregate is ignored.
        assert (wrapper.get("input_tokens") or 0) == 0
        assert (wrapper.get("output_tokens") or 0) == 0
        assert (wrapper.get("cost") or 0) == 0
        # Each LLM child is priced from its own (normalized) counts.
        assert sorted(c["input_tokens"] for c in children) == [67, 136]
        # Trace totals equal the children alone (203 in / 178 out), not 2x.
        assert sum((s.get("input_tokens") or 0) for s in spans) == 203
        assert sum((s.get("output_tokens") or 0) for s in spans) == 178
        assert by_id  # spans were keyed by id without collision

    def test_vercel_do_generate_raw_totals_used_when_normalized_absent(self):
        """On an LLM doGenerate span that exposes ONLY the raw ai.usage.* totals
        (no normalized llm.*/gen_ai.* keys), those totals are still adopted —
        the LLM-kind gate keeps the fallback alive where it is the sole source."""
        from unittest.mock import patch

        prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0, "cacheWrite": 0.0}
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    name="ai.generateText.doGenerate",
                    attributes=[
                        make_attr("openinference.span.kind", "LLM"),
                        make_attr("llm.model_name", "claude-sonnet-4-5"),
                        make_attr("ai.usage.inputTokens", 28466),
                        make_attr("ai.usage.outputTokens", 120),
                        make_attr("ai.usage.cachedInputTokens", 22041),
                        make_attr("ai.usage.inputTokenDetails.cacheWriteTokens", 6422),
                    ],
                )
            ],
            scope_name="ai",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert spans[0]["input_tokens"] == 28466
        assert spans[0]["output_tokens"] == 120
        assert spans[0]["usage_details"]["cache_read_tokens"] == 22041
        assert spans[0]["usage_details"]["cache_write_tokens"] == 6422

    def test_vercel_gross_totals_dropped_on_non_llm_span(self):
        """A non-LLM span (AGENT or CHAIN→SPAN) that carries ONLY the Vercel raw
        ai.usage.* gross totals must contribute nothing. The gross-total keys are
        consulted on LLM spans only, so api_input/output stay None → the
        API-count branch is skipped, and the estimation branch is LLM-only too."""
        from unittest.mock import patch

        prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0, "cacheWrite": 0.0}
        for oi_kind in ("AGENT", "CHAIN"):
            payload = make_otel_payload(
                [
                    make_span(
                        "aa" * 16,
                        "bb" * 8,
                        name="ai.someWrapper",
                        attributes=[
                            make_attr("openinference.span.kind", oi_kind),
                            make_attr("llm.model_name", "gpt-4o-mini"),
                            make_attr("ai.usage.inputTokens", 1234),
                            make_attr("ai.usage.outputTokens", 567),
                            make_attr("ai.usage.promptTokens", 1234),
                            make_attr("ai.usage.completionTokens", 567),
                        ],
                    )
                ],
                scope_name="ai",
            )
            with patch("worker.tokens.pricing.get_model_price", return_value=prices):
                _, spans = transform_otel_to_clickhouse(payload, "proj-1")
            s = spans[0]
            assert (s.get("input_tokens") or 0) == 0, f"oi_kind={oi_kind}"
            assert (s.get("output_tokens") or 0) == 0, f"oi_kind={oi_kind}"
            assert (s.get("cost") or 0) == 0, f"oi_kind={oi_kind}"

    def test_vercel_generate_object_legacy_spellings_priced_on_llm_child_only(self):
        """generateObject emits only the legacy ai.usage.promptTokens /
        completionTokens spellings. The AGENT wrapper (ai.generateObject) and its
        LLM child (ai.generateObject.doGenerate) both carry them, but only the
        LLM child may be priced — the wrapper would double-count."""
        from unittest.mock import patch

        prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0, "cacheWrite": 0.0}
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    name="ai.generateObject",
                    attributes=[
                        make_attr("openinference.span.kind", "AGENT"),
                        make_attr("llm.model_name", "gpt-4o"),
                        make_attr("ai.usage.promptTokens", 500),
                        make_attr("ai.usage.completionTokens", 80),
                    ],
                ),
                make_span(
                    "aa" * 16,
                    "cc" * 8,
                    name="ai.generateObject.doGenerate",
                    parent_span_id_hex="bb" * 8,
                    attributes=[
                        make_attr("openinference.span.kind", "LLM"),
                        make_attr("llm.model_name", "gpt-4o"),
                        make_attr("ai.usage.promptTokens", 500),
                        make_attr("ai.usage.completionTokens", 80),
                    ],
                ),
            ],
            scope_name="ai",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        wrapper = next(s for s in spans if s["name"] == "ai.generateObject")
        child = next(s for s in spans if s["name"] == "ai.generateObject.doGenerate")
        # Legacy spellings adopted on the LLM child.
        assert child["input_tokens"] == 500
        assert child["output_tokens"] == 80
        # AGENT wrapper not priced from the same totals.
        assert (wrapper.get("input_tokens") or 0) == 0
        assert sum((s.get("input_tokens") or 0) for s in spans) == 500

    def test_malformed_high_priority_token_attr_falls_through_to_valid_key(self):
        """A present-but-malformed high-priority token attr must not suppress a
        valid lower-priority fallback (else usage is undercounted and cost wrong)."""
        from unittest.mock import patch

        prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0, "cacheWrite": 0.0}
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=[
                        make_attr("gen_ai.request.model", "claude-3-5-sonnet"),
                        # high-priority key present but malformed (empty string)...
                        make_attr("llm.token_count.prompt", ""),
                        # ...valid count only on a lower-priority fallback key.
                        make_attr("gen_ai.usage.input_tokens", 1000),
                        make_attr("gen_ai.usage.output_tokens", 200),
                    ],
                )
            ],
            scope_name="openinference.instrumentation.anthropic",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        # The fallback's 1000 (not 0) must be used.
        assert spans[0]["input_tokens"] == 1000
        assert spans[0]["cost"] == pytest.approx(1000 * prices["input"] + 200 * prices["output"])

    def test_cache_heavy_costs_less_than_uncached_equivalent(self):
        """Monotonicity: caching must DISCOUNT, never surcharge."""
        from unittest.mock import patch

        prices = {
            "input": 0.000003,
            "output": 0.000015,
            "cacheRead": 0.0000003,
            "cacheWrite": 0.00000375,
        }

        def cost_for(attrs):
            payload = make_otel_payload(
                [make_span("aa" * 16, "bb" * 8, attributes=attrs)],
                scope_name="openinference.instrumentation.anthropic",
            )
            with patch("worker.tokens.pricing.get_model_price", return_value=prices):
                _, spans = transform_otel_to_clickhouse(payload, "proj-1")
            return spans[0]["cost"]

        base = [
            make_attr("gen_ai.request.model", "claude-3-5-sonnet"),
            make_attr("llm.token_count.prompt", 1000),
            make_attr("llm.token_count.completion", 0),
        ]
        cached = base + [
            make_attr("llm.token_count.prompt_details.cache_read", 950),
        ]
        assert cost_for(cached) < cost_for(base)

    def test_cache_write_1h_portion_is_extracted_and_priced(self):
        """When an emitter reports the 1-hour write portion, it is priced at its own
        rate (1h = 2x input), the remainder at cacheWrite, and the breakdown persists."""
        from unittest.mock import patch

        prices = {
            "input": 0.000005,
            "output": 0.000025,
            "cacheRead": 0.0000005,
            "cacheWrite": 0.00000625,  # 5-minute / default rate
            "cacheWrite1h": 0.00001,  # 1h rate (2x input)
        }
        # gross input 1000 = 100 uncached + 900 write; of the 900: 600 @1h, 300 remainder.
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=[
                        make_attr("gen_ai.request.model", "claude-opus-4-7"),
                        make_attr("llm.token_count.prompt", 1000),
                        make_attr("llm.token_count.completion", 0),
                        make_attr("llm.token_count.prompt_details.cache_write", 900),
                        make_attr("gen_ai.usage.cache_creation.ephemeral_1h_input_tokens", 600),
                    ],
                )
            ],
            scope_name="openinference.instrumentation.anthropic",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        ud = spans[0]["usage_details"]
        assert ud["cache_write_tokens"] == 900
        assert ud["cache_write_1h_tokens"] == 600
        expected = 100 * prices["input"] + 300 * prices["cacheWrite"] + 600 * prices["cacheWrite1h"]
        assert spans[0]["cost"] == pytest.approx(expected)

    def test_cache_write_1h_survives_the_cache_creation_spelling(self):
        """The 1h sub-bucket is reconciled against the write TOTAL (capped at it),
        so a missed cache_creation-spelled total would zero the write bucket and
        clamp the 1h portion away with it — the pair must land together."""
        from unittest.mock import patch

        prices = {
            "input": 0.000005,
            "output": 0.000025,
            "cacheRead": 0.0000005,
            "cacheWrite": 0.00000625,
            "cacheWrite1h": 0.00001,
        }
        # gross input 1000 = 100 uncached + 900 write; of the 900: 600 @1h, 300 remainder.
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=[
                        make_attr("gen_ai.request.model", "claude-opus-4-7"),
                        make_attr("llm.token_count.prompt", 1000),
                        make_attr("llm.token_count.completion", 0),
                        make_attr("llm.token_count.prompt_details.cache_creation", 900),
                        make_attr("llm.token_count.prompt_details.cache_write_1h", 600),
                    ],
                )
            ],
            scope_name="traceroot.claude-agent-sdk",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        ud = spans[0]["usage_details"]
        assert ud["cache_write_tokens"] == 900
        assert ud["cache_write_1h_tokens"] == 600
        expected = 100 * prices["input"] + 300 * prices["cacheWrite"] + 600 * prices["cacheWrite1h"]
        assert spans[0]["cost"] == pytest.approx(expected)

    @pytest.mark.parametrize(
        ("scope", "input_key", "output_key"),
        [
            (
                "traceroot.claude-agent-sdk",
                "llm.token_count.prompt",
                "llm.token_count.completion",
            ),
            (
                "@traceroot-ai/claude-agent-sdk",
                "llm.token_count.prompt",
                "llm.token_count.completion",
            ),
            (
                "traceroot-mastra",
                "gen_ai.usage.input_tokens",
                "gen_ai.usage.output_tokens",
            ),
        ],
    )
    def test_a_summed_total_stays_on_the_short_card(self, scope, input_key, output_key):
        """These scopes can put the usage of several calls on one span.

        A total past 100K stays on the short card. The same counts from another
        scope are one call and use the long card.
        """
        from unittest.mock import patch

        prices = {
            "input": 0.0000001,
            "output": 0.0000005,
            "long": {
                "threshold": 100_000,
                "prices": {"input": 0.0000005, "output": 0.0000025},
            },
        }
        short = 150_000 * prices["input"] + 2_000 * prices["output"]
        long = (
            150_000 * prices["long"]["prices"]["input"] + 2_000 * prices["long"]["prices"]["output"]
        )

        def cost_for(scope_name: str) -> float:
            payload = make_otel_payload(
                [
                    make_span(
                        "aa" * 16,
                        "bb" * 8,
                        attributes=[
                            make_attr("gen_ai.request.model", "claude-haiku-5-5"),
                            make_attr(input_key, 150_000),
                            make_attr(output_key, 2_000),
                        ],
                    )
                ],
                scope_name=scope_name,
            )
            with patch("worker.tokens.pricing.get_model_price", return_value=prices):
                _, spans = transform_otel_to_clickhouse(payload, "proj-1")
            return spans[0]["cost"]

        assert cost_for(scope) == pytest.approx(short)
        assert cost_for("openinference.instrumentation.anthropic") == pytest.approx(long)

    def test_no_1h_portion_omits_key_and_prices_at_combined_rate(self):
        """Regression guard: a span with no 1-hour portion keeps an identical
        usage_details map (key absent, not zero) and the whole write total prices at
        cacheWrite."""
        from unittest.mock import patch

        prices = {
            "input": 0.000005,
            "output": 0.000025,
            "cacheRead": 0.0000005,
            "cacheWrite": 0.00000625,
            "cacheWrite1h": 0.00001,
        }
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=[
                        make_attr("gen_ai.request.model", "claude-opus-4-7"),
                        make_attr("llm.token_count.prompt", 1000),
                        make_attr("llm.token_count.completion", 0),
                        make_attr("llm.token_count.prompt_details.cache_write", 900),
                    ],
                )
            ],
            scope_name="openinference.instrumentation.anthropic",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        ud = spans[0]["usage_details"]
        assert "cache_write_1h_tokens" not in ud
        expected = 100 * prices["input"] + 900 * prices["cacheWrite"]
        assert spans[0]["cost"] == pytest.approx(expected)

    def test_text_estimation_fallback(self):
        """Falls back to text-based token estimation when no API counts."""
        from unittest.mock import patch

        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("gen_ai.request.model", "gpt-4o"),
                        make_attr("traceroot.span.input", "Hello world"),
                        make_attr("traceroot.span.output", "Hi there"),
                    ],
                )
            ]
        )
        mock_prices = {"input": 0.0000025, "output": 0.00001}
        with patch("worker.tokens.pricing.get_model_price", return_value=mock_prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        # Text estimation should produce some token count
        assert spans[0].get("input_tokens") is not None
        assert spans[0].get("output_tokens") is not None

    def test_openinference_input_output(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("input.value", "oi-input"),
                        make_attr("output.value", "oi-output"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == "oi-input"
        assert spans[0]["output"] == "oi-output"


# ── get_span_kind: GenAI semconv (pydantic-ai) ──────────────────────────


class TestGetSpanKindGenAI:
    def test_gen_ai_operation_name_chat_is_llm(self):
        assert get_span_kind({"gen_ai.operation.name": "chat"}, None) == "LLM"

    def test_gen_ai_operation_name_text_completion_is_llm(self):
        assert get_span_kind({"gen_ai.operation.name": "text_completion"}, None) == "LLM"

    def test_gen_ai_operation_name_embeddings_is_llm(self):
        assert get_span_kind({"gen_ai.operation.name": "embeddings"}, None) == "LLM"

    def test_gen_ai_operation_name_execute_tool_is_tool(self):
        assert get_span_kind({"gen_ai.operation.name": "execute_tool"}, None) == "TOOL"

    def test_gen_ai_operation_name_unknown_falls_through(self):
        assert get_span_kind({"gen_ai.operation.name": "unknown_op"}, None) == "SPAN"

    def test_infer_from_gen_ai_request_model(self):
        assert get_span_kind({"gen_ai.request.model": "gpt-4o-mini"}, None) == "LLM"

    def test_gen_ai_tool_call_arguments_is_tool(self):
        assert get_span_kind({"gen_ai.tool.call.arguments": '{"city": "NYC"}'}, None) == "TOOL"

    def test_gen_ai_tool_call_result_is_tool(self):
        assert get_span_kind({"gen_ai.tool.call.result": "sunny"}, None) == "TOOL"

    def test_openinference_takes_priority_over_gen_ai_operation(self):
        # openinference.span.kind=AGENT should win even when gen_ai.operation.name=chat
        assert (
            get_span_kind(
                {"openinference.span.kind": "AGENT", "gen_ai.operation.name": "chat"}, None
            )
            == "AGENT"
        )

    def test_traceroot_type_takes_priority_over_gen_ai_operation(self):
        assert (
            get_span_kind(
                {"traceroot.span.type": "SPAN", "gen_ai.operation.name": "execute_tool"}, None
            )
            == "SPAN"
        )

    def test_gen_ai_operation_name_invoke_agent_is_agent(self):
        assert get_span_kind({"gen_ai.operation.name": "invoke_agent"}, None) == "AGENT"

    def test_mcp_method_name_tools_call_is_tool(self):
        assert get_span_kind({"mcp.method.name": "tools/call"}, None) == "TOOL"

    def test_mcp_method_name_non_tool_is_span(self):
        for method in ("tools/list", "resources/read", "prompts/get", "initialize", "", None):
            assert get_span_kind({"mcp.method.name": method}, None) == "SPAN"

    def test_traceroot_type_takes_priority_over_mcp_method(self):
        assert (
            get_span_kind({"traceroot.span.type": "SPAN", "mcp.method.name": "tools/call"}, None)
            == "SPAN"
        )

    def test_mcp_tools_call_wins_over_gen_ai_operation_name(self):
        for op in ("chat", "embeddings", "invoke_agent"):
            assert (
                get_span_kind({"mcp.method.name": "tools/call", "gen_ai.operation.name": op}, None)
                == "TOOL"
            )

    def test_invoke_agent_wins_over_model_presence(self):
        # Semconv agent-invocation roots carry gen_ai.request.model too; the
        # operation name must decide the kind before the model fallback flips
        # the span to LLM. Pricing no longer depends on this (the usage gate
        # keys on the operation name), but the stored kind does.
        assert (
            get_span_kind(
                {
                    "gen_ai.operation.name": "invoke_agent",
                    "gen_ai.request.model": "claude-haiku-4-5-20251001",
                },
                None,
            )
            == "AGENT"
        )


class TestLangSmithSpanKind:
    """LangSmith stamps every span with its own langsmith.span.kind. Chains, prompts,
    retrievers, parsers and tools carry gen_ai.system="langchain"; model calls carry
    their provider, for example "openai". A prompt's operation name is "chat" and a
    retriever's is "embeddings", so its own kind must win over those shared
    attributes. Attribute triples below are copied from real LangSmith OTel spans of
    LangGraph runs."""

    def test_chain_is_span(self):
        # LangGraph chains, graph nodes and the RunnableSequence.
        assert (
            get_span_kind(
                {
                    "langsmith.span.kind": "chain",
                    "gen_ai.system": "langchain",
                    "gen_ai.operation.name": "chain",
                },
                None,
            )
            == "SPAN"
        )

    def test_prompt_is_span(self):
        # A ChatPromptTemplate: LangSmith maps run type "prompt" to "chat".
        assert (
            get_span_kind(
                {
                    "langsmith.span.kind": "prompt",
                    "gen_ai.system": "langchain",
                    "gen_ai.operation.name": "chat",
                },
                None,
            )
            == "SPAN"
        )

    def test_retriever_is_span(self):
        # A SimpleRetriever: LangSmith maps run type "retriever" to "embeddings".
        assert (
            get_span_kind(
                {
                    "langsmith.span.kind": "retriever",
                    "gen_ai.system": "langchain",
                    "gen_ai.operation.name": "embeddings",
                },
                None,
            )
            == "SPAN"
        )

    def test_parser_is_span(self):
        # A StrOutputParser: the operation name is the run type itself.
        assert (
            get_span_kind(
                {
                    "langsmith.span.kind": "parser",
                    "gen_ai.system": "langchain",
                    "gen_ai.operation.name": "parser",
                },
                None,
            )
            == "SPAN"
        )

    def test_llm_is_llm(self):
        assert (
            get_span_kind(
                {
                    "langsmith.span.kind": "llm",
                    "gen_ai.system": "openai",
                    "gen_ai.operation.name": "chat",
                },
                None,
            )
            == "LLM"
        )

    def test_embedding_is_llm(self):
        assert (
            get_span_kind(
                {
                    "langsmith.span.kind": "embedding",
                    "gen_ai.system": "langchain",
                    "gen_ai.operation.name": "embeddings",
                },
                None,
            )
            == "LLM"
        )

    def test_tool_is_tool(self):
        # A LangChain tool span (a @traceable tool): gen_ai.system is "langchain".
        assert (
            get_span_kind(
                {
                    "langsmith.span.kind": "tool",
                    "gen_ai.system": "langchain",
                    "gen_ai.operation.name": "execute_tool",
                },
                None,
            )
            == "TOOL"
        )

    def test_traceroot_type_wins_over_langsmith_kind(self):
        assert (
            get_span_kind({"traceroot.span.type": "SPAN", "langsmith.span.kind": "llm"}, None)
            == "SPAN"
        )
        assert (
            get_span_kind({"traceroot.span.type": "LLM", "langsmith.span.kind": "chain"}, None)
            == "LLM"
        )

    def test_openinference_kind_wins_over_langsmith_kind(self):
        assert (
            get_span_kind({"openinference.span.kind": "AGENT", "langsmith.span.kind": "llm"}, None)
            == "AGENT"
        )
        assert (
            get_span_kind({"openinference.span.kind": "LLM", "langsmith.span.kind": "chain"}, None)
            == "LLM"
        )

    def test_unknown_langsmith_kind_falls_through(self):
        assert (
            get_span_kind(
                {
                    "langsmith.span.kind": "mystery",
                    "gen_ai.system": "openai",
                    "gen_ai.operation.name": "chat",
                },
                None,
            )
            == "LLM"
        )
        assert (
            get_span_kind({"langsmith.span.kind": "mystery", "gen_ai.system": "langchain"}, None)
            == "LLM"
        )
        assert get_span_kind({"langsmith.span.kind": "mystery"}, None) == "SPAN"

    def test_non_string_langsmith_kind_changes_nothing(self):
        for value in (42, 1.5, True, ["llm"], {"kind": "llm"}, None):
            assert (
                get_span_kind({"langsmith.span.kind": value, "gen_ai.system": "langchain"}, None)
                == "LLM"
            )
            assert get_span_kind({"langsmith.span.kind": value}, None) == "SPAN"


# ── Vercel AI SDK semconv emitter (tracer scope "gen_ai") ──────────────


def _semconv_agent_trace_spans(*, with_openinference_kinds: bool):
    """Span shapes modeled on an ai@7 semconv-telemetry trace.

    The operation root restates its LLM child's usage as an aggregate; the
    step span carries no usage or model at all.

    Args:
        with_openinference_kinds (bool): Include openinference.span.kind attrs
            (present when the openinference-vercel processor ran); omit them to
            model a raw @ai-sdk/otel export.

    Returns:
        list: OTLP span dicts for make_otel_payload.
    """
    model = "claude-haiku-4-5-20251001"

    def oi(kind):
        return [make_attr("openinference.span.kind", kind)] if with_openinference_kinds else []

    root = make_span(
        "aa" * 16,
        "bb" * 8,
        name="example-agent.root",
        attributes=oi("AGENT")
        + [
            make_attr("gen_ai.operation.name", "invoke_agent"),
            make_attr("gen_ai.agent.name", "example-agent.root"),
            make_attr("gen_ai.request.model", model),
            make_attr("gen_ai.usage.input_tokens", 10),
            make_attr("gen_ai.usage.output_tokens", 16),
            make_attr("ai.usage.inputTokenDetails.noCacheTokens", 10),
        ],
    )
    step = make_span(
        "aa" * 16,
        "cc" * 8,
        name="step 1",
        parent_span_id_hex="bb" * 8,
        attributes=oi("LLM") + [make_attr("gen_ai.operation.name", "agent_step")],
    )
    chat = make_span(
        "aa" * 16,
        "dd" * 8,
        name=f"chat {model}",
        parent_span_id_hex="cc" * 8,
        attributes=oi("LLM")
        + [
            make_attr("gen_ai.operation.name", "chat"),
            make_attr("gen_ai.request.model", model),
            make_attr("gen_ai.usage.input_tokens", 10),
            make_attr("gen_ai.usage.output_tokens", 16),
            make_attr("ai.usage.inputTokenDetails.noCacheTokens", 10),
        ],
    )
    return [root, step, chat]


class TestAggregateUsageSpans:
    """Agent-invocation and step spans stamp aggregate gen_ai.usage.* totals
    restating the SUM of their model-call descendants. They are identified by
    their semconv operation name — not by tracer scope, which the emitting
    application chooses, nor by span kind, which they do not consistently
    carry — and neither their reported counts nor their text may be priced."""

    PRICES: ClassVar[dict[str, float]] = {
        "input": 0.000003,
        "output": 0.000015,
        "cacheRead": 0.0,
        "cacheWrite": 0.0,
    }

    def _transform(self, spans, scope_name="gen_ai"):
        from unittest.mock import patch

        payload = make_otel_payload(spans, scope_name=scope_name)
        with patch("worker.tokens.pricing.get_model_price", return_value=self.PRICES):
            return transform_otel_to_clickhouse(payload, "proj-1")

    def _assert_only_chat_priced(self, spans):
        by_name = {s["name"]: s for s in spans}
        root = by_name["example-agent.root"]
        chat = by_name["chat claude-haiku-4-5-20251001"]
        step = by_name["step 1"]

        # Root contributes nothing — its aggregate restates the chat span.
        assert (root.get("input_tokens") or 0) == 0
        assert (root.get("output_tokens") or 0) == 0
        assert (root.get("cost") or 0) == 0
        # The model name itself is still kept for display.
        assert root["model_name"] == "claude-haiku-4-5-20251001"

        # The chat span is priced from its own counts.
        assert chat["input_tokens"] == 10
        assert chat["output_tokens"] == 16
        assert chat["total_tokens"] == 26
        assert chat["cost"] == pytest.approx(10 * 0.000003 + 16 * 0.000015)

        # The step span has no model and stores nothing.
        assert (step.get("input_tokens") or 0) == 0

        # Trace-wide sums equal the single real call, not 2x.
        assert sum((s.get("input_tokens") or 0) for s in spans) == 10
        assert sum((s.get("output_tokens") or 0) for s in spans) == 16

    def test_semconv_agent_root_aggregate_not_double_counted(self):
        _, spans = self._transform(_semconv_agent_trace_spans(with_openinference_kinds=True))
        self._assert_only_chat_priced(spans)

    def test_semconv_shape_without_openinference_kinds(self):
        """A raw @ai-sdk/otel export has no openinference.span.kind attrs, so the
        root would otherwise infer LLM from its model attribute. Its usage is
        skipped on the operation name either way; this pins the classification,
        which the trace tree and span-kind filters also depend on."""
        _, spans = self._transform(_semconv_agent_trace_spans(with_openinference_kinds=False))
        by_name = {s["name"]: s for s in spans}
        assert by_name["example-agent.root"]["span_kind"] == "AGENT"
        self._assert_only_chat_priced(spans)

    def test_other_scopes_still_price_agent_spans(self):
        """Only aggregate operations are skipped. An AGENT span carrying no
        aggregate operation name is an emitter reporting usage at the wrapper
        level, which stays authoritative and priced."""
        span = make_span(
            "aa" * 16,
            "bb" * 8,
            name="agent run",
            attributes=[
                make_attr("openinference.span.kind", "AGENT"),
                make_attr("gen_ai.request.model", "gpt-4o-mini"),
                make_attr("gen_ai.usage.input_tokens", 100),
                make_attr("gen_ai.usage.output_tokens", 50),
            ],
        )
        _, spans = self._transform([span], scope_name="openinference.instrumentation.openai_agents")
        assert spans[0]["input_tokens"] == 100
        assert spans[0]["output_tokens"] == 50
        assert spans[0]["cost"] == pytest.approx(100 * 0.000003 + 50 * 0.000015)

    def test_agent_step_aggregate_is_not_priced(self):
        """A step span aggregates the model calls made inside it, and the
        emitter marks it LLM — so the span-kind half of the check cannot catch
        it. The semconv operation name is what identifies the aggregate."""
        span = make_span(
            "aa" * 16,
            "bb" * 8,
            name="step 1",
            attributes=[
                make_attr("openinference.span.kind", "LLM"),
                make_attr("gen_ai.operation.name", "agent_step"),
                make_attr("gen_ai.request.model", "claude-haiku-4-5-20251001"),
                make_attr("gen_ai.usage.input_tokens", 10),
                make_attr("gen_ai.usage.output_tokens", 16),
            ],
        )
        _, spans = self._transform([span])
        assert spans[0]["span_kind"] == "LLM"
        assert (spans[0].get("input_tokens") or 0) == 0
        assert (spans[0].get("cost") or 0) == 0
        # The model name is still kept for display, as on the operation root.
        assert spans[0]["model_name"] == "claude-haiku-4-5-20251001"

    def test_aggregate_span_text_is_not_estimated_into_tokens(self):
        """Refusing the aggregate's reported counts must not hand the span to the
        estimation fallback instead. These spans are LLM-kind and carry the whole
        conversation, so estimating them invents counts that are wrong twice over:
        fabricated, and duplicating the children whose text they restate."""
        span = make_span(
            "aa" * 16,
            "bb" * 8,
            name="step 1",
            attributes=[
                make_attr("openinference.span.kind", "LLM"),
                make_attr("gen_ai.operation.name", "agent_step"),
                make_attr("gen_ai.request.model", "claude-haiku-4-5-20251001"),
                make_attr("gen_ai.usage.input_tokens", 10),
                make_attr("gen_ai.usage.output_tokens", 16),
                make_attr("gen_ai.input.messages", "some prompt text " * 40),
                make_attr("gen_ai.output.messages", "a fairly long response " * 20),
            ],
        )
        _, spans = self._transform([span])
        assert spans[0].get("input_tokens") is None
        assert spans[0].get("output_tokens") is None
        assert spans[0].get("total_tokens") is None
        assert spans[0].get("cost") is None

    def test_invoke_agent_aggregate_skipped_even_when_labelled_llm(self):
        """Pricing must not hinge on classification winning the race: an
        operation root that a processor labelled LLM, under a scope other than
        "gen_ai", still restates its children and must not be adopted."""
        span = make_span(
            "aa" * 16,
            "bb" * 8,
            name="agent run",
            attributes=[
                make_attr("openinference.span.kind", "LLM"),
                make_attr("gen_ai.operation.name", "invoke_agent"),
                make_attr("gen_ai.request.model", "gpt-4o-mini"),
                make_attr("gen_ai.usage.input_tokens", 100),
                make_attr("gen_ai.usage.output_tokens", 50),
            ],
        )
        _, spans = self._transform([span], scope_name="some-other-emitter")
        assert (spans[0].get("input_tokens") or 0) == 0
        assert (spans[0].get("cost") or 0) == 0

    def test_semconv_wrapper_without_an_operation_name_is_still_skipped(self):
        """Fallback for an emitter version that stops setting the operation name.
        A non-LLM span on the semconv scope carrying a model and aggregate counts
        is a wrapper whatever it calls itself, and resuming double-pricing here
        would be silent — nothing downstream reconciles a trace against its spans."""
        span = make_span(
            "aa" * 16,
            "bb" * 8,
            name="some wrapper",
            attributes=[
                make_attr("openinference.span.kind", "AGENT"),
                make_attr("gen_ai.request.model", "claude-haiku-4-5-20251001"),
                make_attr("gen_ai.usage.input_tokens", 10),
                make_attr("gen_ai.usage.output_tokens", 16),
            ],
        )
        _, spans = self._transform([span])
        assert spans[0].get("input_tokens") is None
        assert spans[0].get("cost") is None
        assert spans[0]["model_name"] == "claude-haiku-4-5-20251001"


# ── GenAI semconv input/output fallback ────────────────────────────────


class TestGenAIInputOutputFallback:
    def test_gen_ai_input_messages_used_as_input(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("gen_ai.input.messages", '[{"role":"user","content":"hi"}]')
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == '[{"role":"user","content":"hi"}]'

    def test_gen_ai_output_messages_used_as_output(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr(
                            "gen_ai.output.messages", '[{"role":"assistant","content":"hello"}]'
                        )
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["output"] == '[{"role":"assistant","content":"hello"}]'

    def test_gen_ai_tool_call_arguments_used_as_input(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[make_attr("gen_ai.tool.call.arguments", '{"city":"NYC"}')],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == '{"city":"NYC"}'

    def test_gen_ai_tool_call_result_used_as_output(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[make_attr("gen_ai.tool.call.result", "sunny, 72F")],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["output"] == "sunny, 72F"

    def test_traceroot_input_takes_priority_over_gen_ai(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("traceroot.span.input", "explicit-input"),
                        make_attr("gen_ai.input.messages", "should-be-ignored"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == "explicit-input"

    def test_openinference_input_takes_priority_over_gen_ai(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("input.value", "oi-input"),
                        make_attr("gen_ai.input.messages", "should-be-ignored"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == "oi-input"

    def test_tool_parameters_takes_priority_over_gen_ai_input_messages(self):
        # tool.parameters is OpenInference tier 2; gen_ai.input.messages is GenAI tier 3.
        # They're mutually exclusive in real traces but this guards the ordering.
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("tool.parameters", '{"city":"NYC"}'),
                        make_attr("gen_ai.input.messages", "should-be-ignored"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == '{"city":"NYC"}'

    def test_openinference_tool_parameters_used_as_input(self):
        # OpenInference maps pydantic-ai tool_arguments → tool.parameters
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[make_attr("tool.parameters", '{"symbol":"AAPL"}')],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == '{"symbol":"AAPL"}'

    def test_openinference_tool_response_used_as_output(self):
        # Raw pydantic-ai tool_response before OpenInference maps it to output.value
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[make_attr("tool_response", '{"price":178.5}')],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["output"] == '{"price":178.5}'

    def test_tool_name_overrides_generic_span_name(self):
        # pydantic-ai emits "running tool"; gen_ai.tool.name should win
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    name="running tool",
                    attributes=[
                        make_attr("gen_ai.operation.name", "execute_tool"),
                        make_attr("gen_ai.tool.name", "get_stock_price"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["name"] == "get_stock_price"

    def test_mcp_tools_call_classified_as_tool_with_name(self):
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    name="tools/call get_weather",
                    attributes=[
                        make_attr("mcp.method.name", "tools/call"),
                        make_attr("gen_ai.tool.name", "get_weather"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["span_kind"] == "TOOL"
        assert spans[0]["name"] == "get_weather"

    def test_non_tool_span_name_not_overridden(self):
        # tool.name present but span is LLM kind — name should not change
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    name="chat gpt-4o-mini",
                    attributes=[
                        make_attr("gen_ai.operation.name", "chat"),
                        make_attr("tool.name", "should-be-ignored"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["name"] == "chat gpt-4o-mini"


class TestLangSmithInputOutput:
    """LangSmith sends every run's input in gen_ai.prompt and its output in
    gen_ai.completion. Values below are copied from real LangSmith OTel spans: a
    LangChain tool span (record_answer) and a failed ChatOpenAI call."""

    def _transform(self, attributes):
        payload = make_otel_payload([make_span("aa" * 16, "bb" * 8, attributes=attributes)])
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        return spans[0]

    def test_gen_ai_prompt_stored_as_input(self):
        span = self._transform([make_attr("gen_ai.prompt", '{"answer":"final answer"}')])
        assert span["input"] == '{"answer":"final answer"}'

    def test_gen_ai_completion_stored_as_output(self):
        span = self._transform(
            [make_attr("gen_ai.completion", '{"output":"recorded: final answer"}')]
        )
        assert span["output"] == '{"output":"recorded: final answer"}'

    def test_gen_ai_input_messages_wins_over_gen_ai_prompt(self):
        span = self._transform(
            [
                make_attr("gen_ai.input.messages", '[{"role":"user","content":"hi"}]'),
                make_attr("gen_ai.prompt", '{"answer":"final answer"}'),
            ]
        )
        assert span["input"] == '[{"role":"user","content":"hi"}]'

    def test_gen_ai_output_messages_wins_over_gen_ai_completion(self):
        span = self._transform(
            [
                make_attr("gen_ai.output.messages", '[{"role":"assistant","content":"hello"}]'),
                make_attr("gen_ai.completion", '{"output":"recorded: final answer"}'),
            ]
        )
        assert span["output"] == '[{"role":"assistant","content":"hello"}]'

    # Real attribute values copied from the LangSmith OTel spans of LangGraph runs.
    E_PROMPT = """{"messages":[[{"lc":1,"type":"constructor","id":["langchain","schema","messages","SystemMessage"],"kwargs":{"content":"Answer briefly. Context: It is sunny in NYC.","type":"system","id":"lc_42644f23-7d22-489f-96e6-f815a7cdbe5e"}},{"lc":1,"type":"constructor","id":["langchain","schema","messages","HumanMessage"],"kwargs":{"content":"What is the weather in NYC?","type":"human","id":"lc_75ef4f7d-7759-46c9-9860-ac580903ba07"}}]]}"""
    E_COMPLETION = """{"generations":[[{"text":"final answer","generation_info":{"finish_reason":"stop","logprobs":null,"normalized_finish_reason":"stop"},"type":"ChatGeneration","message":{"lc":1,"type":"constructor","id":["langchain","schema","messages","AIMessage"],"kwargs":{"content":"final answer","additional_kwargs":{"refusal":null},"response_metadata":{"token_usage":{"completion_tokens":100,"prompt_tokens":1000,"total_tokens":1100,"completion_tokens_details":{"accepted_prediction_tokens":null,"audio_tokens":null,"reasoning_tokens":40,"rejected_prediction_tokens":null,"text_tokens":null},"prompt_tokens_details":{"audio_tokens":null,"cache_write_tokens":null,"cached_tokens":400,"image_tokens":null,"text_tokens":null}},"model_provider":"openai","model_name":"gpt-4o-mini","system_fingerprint":null,"id":"chatcmpl-fake","finish_reason":"stop","logprobs":null,"normalized_finish_reason":"stop"},"type":"ai","id":"lc_run--01a2c339-9f9a-714a-871b-38387dc0d00f-0","usage_metadata":{"input_tokens":1000,"output_tokens":100,"total_tokens":1100,"input_token_details":{"cache_read":400},"output_token_details":{"reasoning":40}},"tool_calls":[],"invalid_tool_calls":[]}}}]],"llm_output":{"token_usage":{"completion_tokens":100,"prompt_tokens":1000,"total_tokens":1100,"completion_tokens_details":{"accepted_prediction_tokens":null,"audio_tokens":null,"reasoning_tokens":40,"rejected_prediction_tokens":null,"text_tokens":null},"prompt_tokens_details":{"audio_tokens":null,"cache_write_tokens":null,"cached_tokens":400,"image_tokens":null,"text_tokens":null}},"model_provider":"openai","model_name":"gpt-4o-mini","system_fingerprint":null,"id":"chatcmpl-fake"},"run":null,"type":"LLMResult"}"""
    F_PROMPT = """{"messages":[[{"lc":1,"type":"constructor","id":["langchain","schema","messages","HumanMessage"],"kwargs":{"content":"What is the weather in NYC?","type":"human","id":"lc_4b0429f5-5433-41c0-b7e3-7486b10545ae"}}]]}"""
    F_COMPLETION = """{"generations":[[{"text":"","generation_info":null,"type":"ChatGeneration","message":{"lc":1,"type":"constructor","id":["langchain","schema","messages","AIMessage"],"kwargs":{"content":"","response_metadata":{"body":{"error":{"message":"fake server error","type":"server_error","code":500}},"headers":{"server":"BaseHTTP/0.6 Python/3.13.18","date":"Tue, 29 Dec 2026 19:14:44 GMT","content-type":"application/json","content-length":"80"},"status_code":500,"request_id":null},"type":"ai","id":"lc_6a262b6b-e089-476c-9ef2-3c5ef6b1d9a2","tool_calls":[],"invalid_tool_calls":[]}}}]],"llm_output":null,"run":null,"type":"LLMResult"}"""

    def test_failed_llm_call_keeps_io_and_gets_no_estimated_tokens(self):
        # A ChatOpenAI call answered with HTTP 500: LangSmith records the model,
        # the prompt, and a completion holding the error response, and no usage.
        # Estimation must not price LangChain's JSON.
        from unittest.mock import patch

        span = make_span(
            "aa" * 16,
            "bb" * 8,
            name="ChatOpenAI",
            status_code=2,
            attributes=[
                make_attr("langsmith.span.kind", "llm"),
                make_attr("gen_ai.system", "openai"),
                make_attr("gen_ai.operation.name", "chat"),
                make_attr("gen_ai.request.model", "gpt-4o-mini"),
                make_attr("gen_ai.prompt", self.F_PROMPT),
                make_attr("gen_ai.completion", self.F_COMPLETION),
            ],
        )
        payload = make_otel_payload([span], scope_name="langsmith")
        prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0, "cacheWrite": 0.0}
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["span_kind"] == "LLM"
        assert spans[0]["input"] == self.F_PROMPT
        assert spans[0]["output"] == self.F_COMPLETION
        assert spans[0].get("input_tokens") is None
        assert spans[0].get("output_tokens") is None
        assert spans[0].get("total_tokens") is None
        assert spans[0].get("cost") is None

    def test_successful_langsmith_llm_span_without_usage_gets_no_estimated_tokens(self):
        # A successful ChatOpenAI span minus its gen_ai.usage.* attributes: a
        # LangSmith span with input and output but no reported usage.
        from unittest.mock import patch

        span = make_span(
            "aa" * 16,
            "bb" * 8,
            name="ChatOpenAI",
            attributes=[
                make_attr("langsmith.span.kind", "llm"),
                make_attr("gen_ai.system", "openai"),
                make_attr("gen_ai.operation.name", "chat"),
                make_attr("gen_ai.request.model", "gpt-4o-mini"),
                make_attr("gen_ai.prompt", self.E_PROMPT),
                make_attr("gen_ai.completion", self.E_COMPLETION),
            ],
        )
        payload = make_otel_payload([span], scope_name="langsmith")
        prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0, "cacheWrite": 0.0}
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["span_kind"] == "LLM"
        assert spans[0]["input"] == self.E_PROMPT
        assert spans[0]["output"] == self.E_COMPLETION
        assert spans[0].get("input_tokens") is None
        assert spans[0].get("output_tokens") is None
        assert spans[0].get("total_tokens") is None
        assert spans[0].get("cost") is None

    def test_same_span_under_other_scope_is_still_estimated(self):
        # The skip is scoped to LangSmith's tracer ("langsmith"); the same
        # span from any other scope keeps text-based estimation.
        from unittest.mock import patch

        span = make_span(
            "aa" * 16,
            "bb" * 8,
            name="ChatOpenAI",
            attributes=[
                make_attr("langsmith.span.kind", "llm"),
                make_attr("gen_ai.system", "openai"),
                make_attr("gen_ai.operation.name", "chat"),
                make_attr("gen_ai.request.model", "gpt-4o-mini"),
                make_attr("gen_ai.prompt", self.E_PROMPT),
                make_attr("gen_ai.completion", self.E_COMPLETION),
            ],
        )
        payload = make_otel_payload([span], scope_name="other")
        prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0, "cacheWrite": 0.0}
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["span_kind"] == "LLM"
        assert spans[0].get("input_tokens")
        assert spans[0].get("output_tokens")
        assert spans[0].get("total_tokens") == (
            spans[0]["input_tokens"] + spans[0]["output_tokens"]
        )
        assert spans[0].get("cost")


# ── Falsy-but-present precedence ────────────────────────────────────────


class TestFalsyPrecedence:
    def test_falsy_traceroot_input_wins_over_input_value(self):
        """traceroot.span.input="" must not fall through to input.value."""
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("traceroot.span.input", ""),
                        make_attr("input.value", "fallback"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == ""

    def test_falsy_input_value_wins_over_gen_ai_input(self):
        """input.value="" must not fall through to gen_ai.input.messages."""
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("input.value", ""),
                        make_attr("gen_ai.input.messages", "fallback"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["input"] == ""

    def test_falsy_traceroot_output_wins_over_output_value(self):
        """traceroot.span.output="" must not fall through to output.value."""
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("traceroot.span.output", ""),
                        make_attr("output.value", "fallback"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["output"] == ""

    def test_falsy_output_value_wins_over_gen_ai_output(self):
        """output.value="" must not fall through to gen_ai.output.messages."""
        trace_hex = "aa" * 16
        span_hex = "bb" * 8
        payload = make_otel_payload(
            [
                make_span(
                    trace_hex,
                    span_hex,
                    attributes=[
                        make_attr("output.value", ""),
                        make_attr("gen_ai.output.messages", "fallback"),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["output"] == ""


# ── Cache token metadata preservation ───────────────────────────────────


class TestCacheTokenMetadata:
    """gen_ai.usage.details.cache_* are a fallback alias for the cache buckets.
    Since #958 they are promoted into the usage_details map (cache_read_tokens /
    cache_write_tokens), NOT rescued into metadata. These tests pin that the
    fallback keys land in the columns and stay out of metadata."""

    @staticmethod
    def _llm_attrs(*extra):
        # The cache columns are only populated on a priced LLM span (model +
        # API token counts), so include those alongside the cache detail keys.
        return [
            make_attr("gen_ai.request.model", "claude-3-5-sonnet-20241022"),
            make_attr("gen_ai.usage.input_tokens", 1000),
            make_attr("gen_ai.usage.output_tokens", 200),
            *extra,
        ]

    def test_cache_read_tokens_promoted_to_usage_details(self):
        import json

        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=self._llm_attrs(
                        make_attr("gen_ai.usage.details.cache_read_tokens", 128)
                    ),
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["usage_details"]["cache_read_tokens"] == 128
        # Not duplicated into metadata.
        metadata = json.loads(spans[0]["metadata"]) if spans[0].get("metadata") else {}
        assert "gen_ai.usage.details.cache_read_tokens" not in metadata

    def test_cache_write_tokens_promoted_to_usage_details(self):
        import json

        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=self._llm_attrs(
                        make_attr("gen_ai.usage.details.cache_write_tokens", 64)
                    ),
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["usage_details"]["cache_write_tokens"] == 64
        metadata = json.loads(spans[0]["metadata"]) if spans[0].get("metadata") else {}
        assert "gen_ai.usage.details.cache_write_tokens" not in metadata

    def test_both_cache_tokens_promoted_as_integers(self):
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=self._llm_attrs(
                        make_attr("gen_ai.usage.details.cache_read_tokens", 128),
                        make_attr("gen_ai.usage.details.cache_write_tokens", 64),
                    ),
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["usage_details"]["cache_read_tokens"] == 128
        assert spans[0]["usage_details"]["cache_write_tokens"] == 64
        assert isinstance(spans[0]["usage_details"]["cache_read_tokens"], int)
        assert isinstance(spans[0]["usage_details"]["cache_write_tokens"], int)

    def test_cache_write_1h_portion_promoted_to_usage_details(self):
        # The optional 1-hour write portion lands in the usage_details map when present.
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=self._llm_attrs(
                        make_attr("llm.token_count.prompt_details.cache_write", 500),
                        make_attr("gen_ai.usage.cache_creation.ephemeral_1h_input_tokens", 300),
                    ),
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        ud = spans[0]["usage_details"]
        assert ud["cache_write_tokens"] == 500
        assert ud["cache_write_1h_tokens"] == 300

    def test_absent_1h_portion_keeps_usage_details_keys_unchanged(self):
        # No 1-hour portion reported -> no extra key is added, so the stored map
        # is identical to a pre-split span's.
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=self._llm_attrs(
                        make_attr("llm.token_count.prompt_details.cache_write", 500),
                    ),
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        ud = spans[0]["usage_details"]
        assert "cache_write_1h_tokens" not in ud
        assert set(ud) == {"cache_read_tokens", "cache_write_tokens", "reasoning_tokens"}


MANUAL_USAGE_PRICES = {
    "input": 0.000003,
    "output": 0.000015,
    "cacheRead": 0.0000003,
    "cacheWrite": 0.00000375,
}


class TestManualUsageAttribute:
    """The SDKs' update-span API serializes usage as JSON into traceroot.llm.usage
    — the documented token source for self-instrumented spans (custom clients,
    gateways, proxies), where no instrumentor maps the provider response. These
    tests pin that the dict feeds the same bucket/pricing pipeline as instrumentor
    attributes, loses input and output to them, and degrades safely when malformed.
    When its cache counts can fill in: test_otel_transform_manual_cache.py."""

    @staticmethod
    def _manual_span(usage, *extra):
        import json

        return make_span(
            "aa" * 16,
            "bb" * 8,
            name="custom_llm_call",
            attributes=[
                make_attr("traceroot.llm.model", "claude-3-5-sonnet"),
                make_attr(
                    "traceroot.llm.usage",
                    json.dumps(usage) if not isinstance(usage, str) else usage,
                ),
                *extra,
            ],
        )

    def test_manual_1h_cache_write_portion_is_priced_at_its_own_rate(self):
        """The 1-hour portion is a sub-partition of the cache-write total, priced at
        its own higher rate. Nothing else in this class reports it, so without this
        the key could be dropped from the recognized set and only the cost would
        move — silently, and in the direction that undercharges."""
        from unittest.mock import patch

        prices = {**MANUAL_USAGE_PRICES, "cacheWrite1h": 0.000006}
        payload = make_otel_payload(
            [
                self._manual_span(
                    {
                        "input_tokens": 1000,
                        "output_tokens": 10,
                        "cache_write_tokens": 800,
                        "cache_write_1h_tokens": 300,
                    }
                )
            ],
            scope_name="traceroot",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=prices):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        span = spans[0]
        assert span["usage_details"]["cache_write_1h_tokens"] == 300
        assert span["usage_details"]["cache_write_tokens"] == 800
        # 200 uncached (1000 gross - 800 written) + the write total split into its
        # 1-hour portion and the remainder, each at its own rate.
        expected = (
            200 * prices["input"]
            + 300 * prices["cacheWrite1h"]
            + 500 * prices["cacheWrite"]
            + 10 * prices["output"]
        )
        assert span["cost"] == pytest.approx(expected)

    def test_manual_usage_feeds_tokens_cache_and_cost(self):
        from unittest.mock import patch

        # Gross input: 1000 = 50 uncached + 900 cache-read + 50 cache-write.
        payload = make_otel_payload(
            [
                self._manual_span(
                    {
                        "input_tokens": 1000,
                        "output_tokens": 200,
                        "cache_read_tokens": 900,
                        "cache_write_tokens": 50,
                        "reasoning_tokens": 150,
                    },
                    # Input text present: if estimation ran instead of the manual
                    # dict, the token counts would come from tiktoken, not 1000/200.
                    make_attr("traceroot.span.input", "some prompt text " * 50),
                )
            ],
            scope_name="traceroot",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        span = spans[0]
        assert span["input_tokens"] == 1000
        assert span["output_tokens"] == 200
        assert span["usage_details"]["cache_read_tokens"] == 900
        assert span["usage_details"]["cache_write_tokens"] == 50
        assert span["usage_details"]["reasoning_tokens"] == 150
        expected = (
            50 * MANUAL_USAGE_PRICES["input"]
            + 900 * MANUAL_USAGE_PRICES["cacheRead"]
            + 50 * MANUAL_USAGE_PRICES["cacheWrite"]
            + 200 * MANUAL_USAGE_PRICES["output"]
        )
        assert span["cost"] == pytest.approx(expected)

    @pytest.mark.parametrize(
        ("reported", "expected"),
        [
            (0.0123, 0.0123),
            (0, 0.0),
            # Unusable values fall back to the list price (None).
            ("abc", None),
            ("0.5", None),
            (-1, None),
            (True, None),
            (float("nan"), None),
        ],
    )
    def test_reported_cost_replaces_list_price(self, reported, expected):
        from unittest.mock import patch

        payload = make_otel_payload(
            [
                self._manual_span(
                    {"input_tokens": 1000, "output_tokens": 200},
                    make_attr("llm.cost.total", reported),
                )
            ],
            scope_name="traceroot",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        span = spans[0]
        if expected is None:
            expected = 1000 * MANUAL_USAGE_PRICES["input"] + 200 * MANUAL_USAGE_PRICES["output"]
        assert span["cost"] == pytest.approx(expected)
        assert span["input_tokens"] == 1000
        assert span["output_tokens"] == 200

    @pytest.mark.parametrize(
        "case",
        [
            "no-model",
            "tool-span",
            "agent-span",
            "wrapper",
            "wrapper-no-model",
            "gen-ai-tool",
            "gen-ai-no-operation",
        ],
    )
    def test_reported_cost_scope(self, case):
        from unittest.mock import patch

        usage = {"input_tokens": 1000, "output_tokens": 200}
        cost_attr = make_attr("llm.cost.total", 0.0123)
        scope = "gen_ai" if case.startswith("gen-ai") else "traceroot"
        if case == "agent-span":
            span = self._manual_span(
                usage, make_attr("openinference.span.kind", "AGENT"), cost_attr
            )
            expected = 0.0123
        elif case == "wrapper":
            span = self._manual_span(
                usage, make_attr("gen_ai.operation.name", "invoke_agent"), cost_attr
            )
            expected = None
        elif case == "wrapper-no-model":
            span = make_span(
                "aa" * 16,
                "bb" * 8,
                attributes=[make_attr("gen_ai.operation.name", "invoke_agent"), cost_attr],
            )
            expected = None
        elif case == "gen-ai-tool":
            span = make_span(
                "aa" * 16,
                "bb" * 8,
                attributes=[make_attr("gen_ai.operation.name", "execute_tool"), cost_attr],
            )
            expected = 0.0123
        elif case == "gen-ai-no-operation":
            span = make_span("aa" * 16, "bb" * 8, attributes=[cost_attr])
            expected = None
        else:
            kind = "llm" if case == "no-model" else "tool"
            span = make_span(
                "aa" * 16,
                "bb" * 8,
                attributes=[make_attr("traceroot.span.type", kind), cost_attr],
            )
            expected = 0.0123
        payload = make_otel_payload([span], scope_name=scope)
        with patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        assert spans[0].get("cost") == pytest.approx(expected)

    def test_manual_net_input_floors_uncached_and_prices_cache_in_full(self):
        from unittest.mock import patch

        # Anthropic-style NET report: input_tokens excludes cache. The uncached
        # bucket floors to zero and the gross input reconstructs from the buckets.
        payload = make_otel_payload(
            [
                self._manual_span(
                    {
                        "input_tokens": 2,
                        "output_tokens": 204,
                        "cache_read_tokens": 900,
                        "cache_write_tokens": 50,
                    }
                )
            ],
            scope_name="traceroot",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        span = spans[0]
        assert span["input_tokens"] == 950  # 0 uncached + 900 + 50
        expected = (
            900 * MANUAL_USAGE_PRICES["cacheRead"]
            + 50 * MANUAL_USAGE_PRICES["cacheWrite"]
            + 204 * MANUAL_USAGE_PRICES["output"]
        )
        assert span["cost"] == pytest.approx(expected)

    def test_instrumentor_attributes_win_whole_dict(self):
        from unittest.mock import patch

        # A span carrying both instrumentor totals and a conflicting manual dict
        # must be priced from the instrumentor values only — including the cache
        # fields: totals that disagree mean the dict describes another call.
        payload = make_otel_payload(
            [
                self._manual_span(
                    {"input_tokens": 9999, "output_tokens": 9999, "cache_read_tokens": 9999},
                    make_attr("gen_ai.usage.input_tokens", 100),
                    make_attr("gen_ai.usage.output_tokens", 50),
                )
            ],
            scope_name="traceroot",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        span = spans[0]
        assert span["input_tokens"] == 100
        assert span["output_tokens"] == 50
        assert span["usage_details"]["cache_read_tokens"] == 0

    def test_lone_instrumentor_total_also_suppresses_manual_dict(self):
        from unittest.mock import patch

        # Even a single instrumentor total (only output here) means the span IS
        # instrumented, so the manual dict must not fill the missing input. With
        # no input attribute, its cache fields are not added either.
        payload = make_otel_payload(
            [
                self._manual_span(
                    {"input_tokens": 9999, "cache_read_tokens": 9999},
                    make_attr("gen_ai.usage.output_tokens", 50),
                )
            ],
            scope_name="traceroot",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        span = spans[0]
        assert span["input_tokens"] == 0
        assert span["output_tokens"] == 50
        assert span["usage_details"]["cache_read_tokens"] == 0

    def test_malformed_usage_falls_back_to_estimation(self):
        from unittest.mock import patch

        payload = make_otel_payload(
            [
                self._manual_span(
                    "not valid json {",
                    make_attr("traceroot.span.input", "some prompt text " * 50),
                    make_attr("traceroot.span.output", "a response"),
                )
            ],
            scope_name="traceroot",
        )
        with patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        span = spans[0]
        # Estimation ran (text-derived counts), and no usage_details map is set
        # on the estimation path — identical to before this change.
        assert span["input_tokens"] > 0
        assert "usage_details" not in span

    def test_invalid_fields_dropped_and_negatives_clamped(self):
        from worker.otel_transform import parse_manual_usage

        assert parse_manual_usage(
            '{"input_tokens": "abc", "output_tokens": -5, "cache_read_tokens": 900, '
            '"unknown_key": 7, "reasoning_tokens": true}'
        ) == {"output_tokens": 0, "cache_read_tokens": 900}
        # json.loads accepts literal Infinity/NaN; int(inf) raises OverflowError
        # (not ValueError), so non-finite fields must drop rather than crash.
        assert parse_manual_usage(
            '{"input_tokens": Infinity, "output_tokens": NaN, "cache_read_tokens": 5}'
        ) == {"cache_read_tokens": 5}
        # The token columns are Int64 and sums of fields are stored, so absurd
        # magnitudes must drop — an unbounded int would reject the insert batch.
        assert parse_manual_usage(
            '{"input_tokens": 99999999999999999999999999, "output_tokens": 7}'
        ) == {"output_tokens": 7}
        assert parse_manual_usage(None) == {}
        assert parse_manual_usage("[1, 2]") == {}
        # Deeply-nested JSON raises RecursionError inside json.loads; it must
        # degrade to "no usage", not crash the ingest task.
        assert parse_manual_usage("[" * 200_000 + "]" * 200_000) == {}

    def test_unrecognized_usage_fields_are_reported(self, caplog):
        """A provider token type we do not model yet (audio, image, a new cache
        variant) is never examined by the parser, so without a warning it vanishes
        with no signal anywhere. The recognized fields must still parse."""
        import logging

        from worker.otel_transform import parse_manual_usage

        with caplog.at_level(logging.WARNING):
            usage = parse_manual_usage('{"input_tokens": 10, "audio_tokens": 7, "image_tokens": 3}')
        assert usage == {"input_tokens": 10}
        warning = "\n".join(r.getMessage() for r in caplog.records)
        assert "audio_tokens" in warning
        assert "image_tokens" in warning

    @staticmethod
    def _transform_with_instrumentor_counts(usage, caplog, *extra_span_attrs):
        import logging
        from unittest.mock import patch

        payload = make_otel_payload(
            [
                TestManualUsageAttribute._manual_span(
                    usage,
                    make_attr("llm.token_count.prompt", 1000),
                    make_attr("llm.token_count.completion", 50),
                    *extra_span_attrs,
                )
            ],
            scope_name="traceroot",
        )
        with (
            caplog.at_level(logging.WARNING),
            patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES),
        ):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        manual = [r.getMessage() for r in caplog.records if "were not used" in r.getMessage()]
        return spans[0], manual

    def test_manual_fields_ignored_by_instrumentor_counts_are_reported(self, caplog):
        """Without a declared input convention, instrumentor counts win, so cache
        counts in the manual blob are dropped. That discard must be diagnosable
        from the logs."""
        span, manual = self._transform_with_instrumentor_counts(
            {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900}, caplog
        )
        assert len(manual) == 1
        assert "['cache_read_tokens']" in manual[0]
        assert span["usage_details"]["cache_read_tokens"] == 0

    def test_the_ignored_fields_warning_names_the_span(self, caplog):
        """The warning exists so a dropped count can be traced to the span a user is
        looking at, which takes the span's IDs."""
        span, manual = self._transform_with_instrumentor_counts(
            {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900}, caplog
        )
        assert len(manual) == 1
        assert span["trace_id"] in manual[0]
        assert span["span_id"] in manual[0]

    def test_a_manual_count_beside_an_instrumentor_zero_is_reported(self, caplog):
        """An instrumentor that always writes its cache counts reports 0 on an uncached
        call. A manual count next to that 0 is dropped all the same."""
        span, manual = self._transform_with_instrumentor_counts(
            {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900},
            caplog,
            make_attr("llm.token_count.prompt_details.cache_read", 0),
        )
        assert len(manual) == 1
        assert "cache_read_tokens" in manual[0]
        assert span["usage_details"]["cache_read_tokens"] == 0

    def test_a_manual_count_the_instrumentor_contradicts_is_reported(self, caplog):
        """The instrumentor's count is the one priced, so a manual count that differs
        from it is dropped as surely as one the instrumentor left out."""
        span, manual = self._transform_with_instrumentor_counts(
            {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900},
            caplog,
            make_attr("llm.token_count.prompt_details.cache_read", 500),
        )
        assert len(manual) == 1
        assert "cache_read_tokens" in manual[0]
        assert span["usage_details"]["cache_read_tokens"] == 500

    def test_a_manual_count_the_instrumentor_also_reports_logs_nothing(self, caplog):
        """A manual count equal to the instrumentor's loses nothing, so there is
        nothing to report."""
        span, manual = self._transform_with_instrumentor_counts(
            {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900},
            caplog,
            make_attr("llm.token_count.prompt_details.cache_read", 900),
        )
        assert manual == []
        assert span["usage_details"]["cache_read_tokens"] == 900

    @staticmethod
    def _manual_usage_warnings(caplog):
        import logging

        return [
            r.getMessage()
            for r in caplog.records
            if r.levelno >= logging.WARNING and "anual usage" in r.getMessage()
        ]

    def test_typescript_shaped_blob_with_instrumentor_counts_logs_nothing(self, caplog):
        """The TypeScript SDK writes a camelCase blob on spans that report usage,
        next to the OpenInference counts it also stamps; that must not warn on
        every such span, neither with the not-used warning nor with the
        unrecognized-fields one."""
        _, manual = self._transform_with_instrumentor_counts(
            {"input": 1000, "output": 50, "cacheRead": 900, "total": 1050}, caplog
        )
        assert manual == []
        assert self._manual_usage_warnings(caplog) == []

    def test_aggregate_wrapper_with_instrumentor_counts_logs_nothing(self, caplog):
        """A wrapper restating its children's usage is never priced from its own
        blob, so a cache count in it is not a dropped field worth reporting."""
        _, manual = self._transform_with_instrumentor_counts(
            {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900},
            caplog,
            make_attr("gen_ai.operation.name", "invoke_agent"),
        )
        assert manual == []
        assert self._manual_usage_warnings(caplog) == []

    def test_totals_only_blob_with_instrumentor_counts_logs_nothing(self, caplog):
        _, manual = self._transform_with_instrumentor_counts(
            {"input_tokens": 1000, "output_tokens": 50}, caplog
        )
        assert manual == []

    def test_fully_recognized_usage_logs_no_warning(self, caplog):
        import logging

        from worker.otel_transform import parse_manual_usage

        with caplog.at_level(logging.WARNING):
            parse_manual_usage('{"input_tokens": 10, "output_tokens": 5}')
        assert not caplog.records

    def test_usage_without_priceable_totals_is_reported(self, caplog):
        """A dict of only cache or reasoning counts parses cleanly but cannot be
        priced, so the adoption guard drops it. Say so, naming the span and its
        trace, rather than repeating the silent discard the field-level warnings
        exist to prevent."""
        import logging
        from unittest.mock import patch

        payload = make_otel_payload(
            [self._manual_span({"cache_read_tokens": 900, "reasoning_tokens": 10})],
            scope_name="traceroot",
        )
        with (
            caplog.at_level(logging.WARNING),
            patch("worker.tokens.pricing.get_model_price", return_value=MANUAL_USAGE_PRICES),
        ):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        (warning,) = [r.getMessage() for r in caplog.records if "no_input_count" in r.getMessage()]
        assert "cache_read_tokens" in warning
        assert spans[0]["trace_id"] in warning
        assert spans[0]["span_id"] in warning

    def test_model_parameters_and_prompt_flow_to_metadata(self):
        import json

        payload = make_otel_payload(
            [
                self._manual_span(
                    {"input_tokens": 10, "output_tokens": 5},
                    make_attr("traceroot.llm.model_parameters", '{"temperature": 0.2}'),
                    make_attr("traceroot.llm.prompt", '[{"role": "user"}]'),
                )
            ],
            scope_name="traceroot",
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")

        metadata = json.loads(spans[0]["metadata"])
        assert metadata["traceroot.llm.model_parameters"] == '{"temperature": 0.2}'
        assert metadata["traceroot.llm.prompt"] == '[{"role": "user"}]'
        # Extracted keys stay out of metadata.
        assert "traceroot.llm.model" not in metadata
        assert "traceroot.llm.usage" not in metadata


class TestEnvironmentAttributeTypeGuard:
    """`traceroot.environment` feeds a Nullable(String) ClickHouse column. A
    mis-typed SDK attribute (int/list/etc.) must degrade to "not set" rather
    than reaching the insert layer, where a non-string value would fail
    serialization and drop the entire batch."""

    def test_string_environment_is_kept_on_span_and_root_trace(self):
        payload = make_otel_payload(
            [
                make_span(
                    "aa" * 16,
                    "bb" * 8,
                    attributes=[make_attr("traceroot.environment", "production")],
                )
            ]
        )
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert spans[0]["environment"] == "production"
        assert traces[0]["environment"] == "production"

    def test_int_environment_is_dropped_on_span(self):
        payload = make_otel_payload(
            [make_span("aa" * 16, "bb" * 8, attributes=[make_attr("traceroot.environment", 5)])]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert "environment" not in spans[0]

    def test_int_environment_is_dropped_on_root_trace(self):
        payload = make_otel_payload(
            [make_span("aa" * 16, "bb" * 8, attributes=[make_attr("traceroot.environment", 5)])]
        )
        traces, _ = transform_otel_to_clickhouse(payload, "proj-1")
        assert "environment" not in traces[0]

    def test_list_environment_is_dropped_on_span_and_root_trace(self):
        list_attr = {
            "key": "traceroot.environment",
            "value": {"arrayValue": {"values": [{"stringValue": "production"}]}},
        }
        payload = make_otel_payload([make_span("aa" * 16, "bb" * 8, attributes=[list_attr])])
        traces, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert "environment" not in spans[0]
        assert "environment" not in traces[0]

    def test_bool_environment_is_dropped_on_span(self):
        payload = make_otel_payload(
            [make_span("aa" * 16, "bb" * 8, attributes=[make_attr("traceroot.environment", True)])]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert "environment" not in spans[0]


class TestPiExtensionCacheWrite:
    """traceroot-pi-extension (src/handlers/llm.ts:131-136) reports the write bucket
    as ``gen_ai.usage.cache_write_input_tokens`` and the read bucket as
    ``gen_ai.usage.cache_read_input_tokens``. Before the write spelling was
    accepted, every Pi span stored cache_write_tokens=0 while reads landed.

    Numbers are taken verbatim from a captured local Pi run on gpt-5.6-luna
    (OpenAI GPT-5.6 writes the new suffix on every call and reads the prior
    prefix on the next). Pi reports input NET of cache, so the tiny uncached
    remainder floors to 0 under the buckets rule; that is documented behaviour,
    not what these tests pin.
    """

    SCOPE = "@traceroot-ai/pi-extension"
    PRICES: ClassVar[dict[str, float]] = {
        "input": 0.00000125,
        "output": 0.00001,
        "cacheRead": 0.000000125,
        "cacheWrite": 0.0000015625,
    }

    def _pi_span(self, *, input_tokens, output_tokens, cache_read, cache_write):
        attrs = [
            make_attr("openinference.span.kind", "LLM"),
            make_attr("gen_ai.system", "openai"),
            make_attr("gen_ai.request.model", "gpt-5.6-luna"),
            make_attr("gen_ai.usage.input_tokens", input_tokens),
            make_attr("gen_ai.usage.output_tokens", output_tokens),
            make_attr("gen_ai.usage.cache_read_input_tokens", cache_read),
            make_attr("gen_ai.usage.cache_write_input_tokens", cache_write),
        ]
        return make_span("aa" * 16, "bb" * 8, name="openai/gpt-5.6-luna", attributes=attrs)

    def _transform(self, span):
        from unittest.mock import patch

        payload = make_otel_payload([span], scope_name=self.SCOPE)
        with patch("worker.tokens.pricing.get_model_price", return_value=self.PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        return spans[0]

    def test_first_call_write_is_stored_not_zeroed(self):
        # Call 1 of the capture: nothing to read yet, the whole prefix is written.
        s = self._transform(
            self._pi_span(input_tokens=3, output_tokens=224, cache_read=0, cache_write=3326)
        )
        assert s["usage_details"]["cache_read_tokens"] == 0
        assert s["usage_details"]["cache_write_tokens"] == 3326
        assert s["input_tokens"] == 3326  # gross = uncached(0, floored) + read + write
        assert s["output_tokens"] == 224
        expected = 3326 * self.PRICES["cacheWrite"] + 224 * self.PRICES["output"]
        assert s["cost"] == pytest.approx(expected)

    def test_steady_state_read_and_write_both_stored(self):
        # Call 3 of the capture. Its read (3581) is call 2's whole prompt and its
        # write (834) is call 3's new suffix; call 4 then read 4415 = 3581 + 834.
        s = self._transform(
            self._pi_span(input_tokens=3, output_tokens=27, cache_read=3581, cache_write=834)
        )
        assert s["usage_details"]["cache_read_tokens"] == 3581
        assert s["usage_details"]["cache_write_tokens"] == 834
        assert s["input_tokens"] == 4415
        expected = (
            3581 * self.PRICES["cacheRead"]
            + 834 * self.PRICES["cacheWrite"]
            + 27 * self.PRICES["output"]
        )
        assert s["cost"] == pytest.approx(expected)

    def test_explicit_zero_write_is_stored_as_zero(self):
        s = self._transform(
            self._pi_span(input_tokens=3, output_tokens=20, cache_read=7952, cache_write=0)
        )
        assert s["usage_details"]["cache_write_tokens"] == 0
        assert s["usage_details"]["cache_read_tokens"] == 7952

    def test_malformed_write_value_does_not_crash_or_shadow_read(self):
        s = self._transform(
            self._pi_span(input_tokens=3, output_tokens=20, cache_read=7952, cache_write="n/a")
        )
        assert s["usage_details"]["cache_write_tokens"] == 0
        assert s["usage_details"]["cache_read_tokens"] == 7952

    def test_cache_creation_spelling_still_wins_when_both_present(self):
        # Documents priority: the semconv/pi.js "cache_creation" spelling is listed
        # before the extension's "cache_write" spelling. No emitter sends both today.
        span = self._pi_span(input_tokens=3, output_tokens=20, cache_read=0, cache_write=999)
        span["attributes"].append(make_attr("gen_ai.usage.cache_creation_input_tokens", 555))
        s = self._transform(span)
        assert s["usage_details"]["cache_write_tokens"] == 555


class TestErrorType:
    """error_type is a bounded group key derived at ingest from the exception event."""

    TRACE = "aa" * 16
    SPAN = "bb" * 8

    def _transform(self, span: dict) -> dict:
        _, spans = transform_otel_to_clickhouse(make_otel_payload([span]), "proj-1")
        return spans[0]

    def test_error_span_with_exception_event_stores_type(self):
        span = make_span(self.TRACE, self.SPAN, status_code=2)
        span["events"] = [make_exception_event("TimeoutError")]
        assert self._transform(span)["error_type"] == "TimeoutError"

    def test_error_span_without_event_is_unknown(self):
        span = make_span(self.TRACE, self.SPAN, status_code=2)
        assert self._transform(span)["error_type"] == "unknown"

    def test_error_span_with_event_lacking_type_is_unknown(self):
        # The last exception event decides; an earlier typed one does not stand in.
        span = make_span(self.TRACE, self.SPAN, status_code=2)
        span["events"] = [
            make_exception_event("RetryableError", time_nanos=1),
            make_exception_event(exception_type=None, time_nanos=2),
        ]
        assert self._transform(span)["error_type"] == "unknown"

    def test_ok_span_ignores_exception_event(self):
        # A caught-and-recovered exception is not an error.
        span = make_span(self.TRACE, self.SPAN, status_code=0)
        span["events"] = [make_exception_event("ValueError")]
        s = self._transform(span)
        assert s["status"] == "OK"
        assert s["error_type"] == ""

    def test_latest_exception_event_wins(self):
        span = make_span(self.TRACE, self.SPAN, status_code=2)
        span["events"] = [
            make_exception_event("RetryableError", time_nanos=1),
            make_exception_event("TimeoutError", time_nanos=2),
        ]
        assert self._transform(span)["error_type"] == "TimeoutError"

    def test_oversized_type_is_truncated(self):
        span = make_span(self.TRACE, self.SPAN, status_code=2)
        span["events"] = [make_exception_event("E" * 1500)]
        assert self._transform(span)["error_type"] == "E" * 1024

    def test_non_exception_events_are_skipped(self):
        span = make_span(self.TRACE, self.SPAN, status_code=2)
        span["events"] = [
            make_exception_event("TimeoutError"),
            {"name": "log", "attributes": [make_attr("exception.type", "Decoy")]},
        ]
        assert self._transform(span)["error_type"] == "TimeoutError"

    def test_string_status_code_format(self):
        span = make_span(self.TRACE, self.SPAN)
        span["status"] = {"code": "STATUS_CODE_ERROR", "message": "something failed"}
        span["events"] = [make_exception_event("KeyError")]
        assert self._transform(span)["error_type"] == "KeyError"

    def test_ok_span_always_carries_the_field(self):
        span = make_span(self.TRACE, self.SPAN)
        assert self._transform(span)["error_type"] == ""
