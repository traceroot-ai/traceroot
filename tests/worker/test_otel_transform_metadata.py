"""Tests for metadata extraction in otel_transform."""

import base64
import json

import pytest

from shared.span_attributes import (
    CAPTURE_BUDGET_EXCEEDED,
    SPAN_IDS_PATH,
    SPAN_PATH,
    SPAN_STARTS_PATH,
    SPAN_TREE_ATTRIBUTES,
    TRUNCATED,
)
from worker.otel_transform import _is_known_attribute, transform_otel_to_clickhouse


def _make_trace_id() -> str:
    """Return a base64-encoded 16-byte trace ID."""
    return base64.b64encode(b"\x01" * 16).decode()


def _make_span_id(byte: int = 0x02) -> str:
    """Return a base64-encoded 8-byte span ID."""
    return base64.b64encode(bytes([byte] * 8)).decode()


def _attr(key: str, value) -> dict:
    """Build an OTEL attribute entry."""
    if isinstance(value, str):
        return {"key": key, "value": {"stringValue": value}}
    if isinstance(value, bool):
        return {"key": key, "value": {"boolValue": value}}
    if isinstance(value, int):
        return {"key": key, "value": {"intValue": str(value)}}
    if isinstance(value, float):
        return {"key": key, "value": {"doubleValue": value}}
    # Fall back to stringValue for dicts serialised as JSON
    return {
        "key": key,
        "value": {"stringValue": json.dumps(value) if not isinstance(value, str) else value},
    }


def _otel_payload(span_attributes: list[dict], *, parent_span_id: str | None = None) -> dict:
    """Build a minimal OTEL payload with one resource span containing one span."""
    span = {
        "traceId": _make_trace_id(),
        "spanId": _make_span_id(),
        "name": "test-span",
        "kind": "SPAN_KIND_INTERNAL",
        "startTimeUnixNano": "1700000000000000000",
        "endTimeUnixNano": "1700000001000000000",
        "attributes": span_attributes,
        "status": {},
    }
    if parent_span_id is not None:
        span["parentSpanId"] = parent_span_id
    return {
        "resourceSpans": [
            {
                "resource": {"attributes": []},
                "scopeSpans": [{"scope": {"name": "test"}, "spans": [span]}],
            }
        ]
    }


# ── Tests ──────────────────────────────────────────────────────────


def test_explicit_metadata_extracted():
    """traceroot.span.metadata attribute is captured as span metadata."""
    meta = {"custom_key": "custom_value", "run_id": 42}
    payload = _otel_payload([_attr("traceroot.span.metadata", json.dumps(meta))])

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert len(spans) == 1
    assert "metadata" in spans[0]
    assert json.loads(spans[0]["metadata"]) == meta


def test_extra_attributes_become_metadata():
    """Custom attributes not in the known set appear as metadata."""
    payload = _otel_payload(
        [
            _attr("my.custom.attr", "hello"),
            _attr("another.thing", "world"),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert len(spans) == 1
    meta = json.loads(spans[0]["metadata"])
    assert meta["my.custom.attr"] == "hello"
    assert meta["another.thing"] == "world"


def test_known_attributes_excluded_from_metadata():
    """Known attributes (traceroot.span.input, gen_ai.*, etc.) do NOT leak into metadata."""
    payload = _otel_payload(
        [
            _attr("traceroot.span.input", "some input"),
            _attr("gen_ai.system", "openai"),
            _attr("llm.model_name", "gpt-4"),
            _attr("input.value", "hi"),
            _attr("openinference.span.kind", "LLM"),
            _attr("session.id", "s-1"),
            _attr("user.id", "u-1"),
            _attr("llm.input_messages.0.message.role", "user"),
            _attr("llm.input_messages.0.message.content", "hello"),
            _attr("llm.output_messages.0.message.role", "assistant"),
            _attr("llm.output_messages.0.message.content", "hi there"),
            # One unknown attribute so we can verify metadata dict exists but excludes known keys
            _attr("my.custom.flag", "yes"),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    meta = json.loads(spans[0]["metadata"])
    assert "my.custom.flag" in meta
    # None of the known keys should be present
    for key in (
        "traceroot.span.input",
        "gen_ai.system",
        "llm.model_name",
        "input.value",
        "openinference.span.kind",
        "session.id",
        "user.id",
        "llm.input_messages.0.message.role",
        "llm.input_messages.0.message.content",
        "llm.output_messages.0.message.role",
        "llm.output_messages.0.message.content",
    ):
        assert key not in meta, f"{key} should not appear in metadata"


def test_trace_metadata_extracted():
    """traceroot.trace.metadata on root span populates the trace record."""
    trace_meta = {"experiment": "v2", "dataset": "eval-100"}
    payload = _otel_payload(
        [
            _attr("traceroot.trace.metadata", json.dumps(trace_meta)),
        ]
    )

    traces, _spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert len(traces) == 1
    assert "metadata" in traces[0]
    assert json.loads(traces[0]["metadata"]) == trace_meta


def test_no_metadata_when_no_extra_attributes():
    """When only known attributes exist, metadata is not set on the span."""
    payload = _otel_payload(
        [
            _attr("traceroot.span.input", "hello"),
            _attr("traceroot.span.output", "world"),
            _attr("traceroot.span.type", "LLM"),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert len(spans) == 1
    assert "metadata" not in spans[0]


@pytest.mark.parametrize(
    ("cache_read_key", "cache_write_key", "reasoning_key"),
    [
        (
            "gen_ai.usage.cache_read_input_tokens",
            "gen_ai.usage.cache_creation_input_tokens",
            "gen_ai.usage.reasoning_tokens",
        ),
        # OTel GenAI semantic conventions names.
        (
            "gen_ai.usage.cache_read.input_tokens",
            "gen_ai.usage.cache_write.input_tokens",
            "gen_ai.usage.reasoning.output_tokens",
        ),
        # pydantic-ai names for Gemini, then Claude.
        (
            "gen_ai.usage.details.cache_read_tokens",
            "gen_ai.usage.details.cache_write_tokens",
            "gen_ai.usage.details.thoughts_tokens",
        ),
        (
            "gen_ai.usage.details.cache_read_input_tokens",
            "gen_ai.usage.details.cache_creation_input_tokens",
            "gen_ai.usage.details.thinking_tokens",
        ),
    ],
)
def test_cache_and_reasoning_tokens_persisted_in_usage_details(
    cache_read_key, cache_write_key, reasoning_key
):
    """Cache + reasoning token counts land in the usage_details map, not metadata."""
    payload = _otel_payload(
        [
            _attr("llm.model_name", "claude-3-5-sonnet-20241022"),
            _attr("gen_ai.usage.input_tokens", 1000),
            _attr("gen_ai.usage.output_tokens", 200),
            _attr(cache_read_key, 800),
            _attr(cache_write_key, 50),
            _attr(reasoning_key, 120),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert len(spans) == 1
    span = spans[0]
    # Gross token columns are unchanged (display continuity).
    assert span["input_tokens"] == 1000
    assert span["output_tokens"] == 200
    # New usage_details breakdown map.
    assert span["usage_details"]["cache_read_tokens"] == 800
    assert span["usage_details"]["cache_write_tokens"] == 50
    assert span["usage_details"]["reasoning_tokens"] == 120
    # The breakdown must NOT be duplicated into metadata.
    meta = json.loads(span["metadata"]) if span.get("metadata") else {}
    assert not {cache_read_key, cache_write_key, reasoning_key} & meta.keys()


def test_openinference_reasoning_key_persisted():
    """The first-priority OpenInference reasoning key populates reasoning_tokens."""
    payload = _otel_payload(
        [
            _attr("llm.model_name", "o1-2024-12-17"),
            _attr("gen_ai.usage.input_tokens", 500),
            _attr("gen_ai.usage.output_tokens", 300),
            # OpenInference completion-details key (leads the reasoning alias list).
            _attr("llm.token_count.completion_details.reasoning", 220),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert spans[0]["usage_details"]["reasoning_tokens"] == 220


@pytest.mark.parametrize(
    "malformed",
    ["", "n/a", True, -5, 10**9 + 1],
    ids=["empty", "non_numeric", "bool", "negative", "over_bound"],
)
def test_malformed_reasoning_key_does_not_suppress_valid_fallback(malformed):
    """A malformed high-priority reasoning attr must not hide a valid lower-priority
    one, the same as for every other token field, nor be stored as a count itself."""
    payload = _otel_payload(
        [
            _attr("llm.model_name", "o1-2024-12-17"),
            _attr("gen_ai.usage.input_tokens", 500),
            _attr("gen_ai.usage.output_tokens", 300),
            _attr("llm.token_count.completion_details.reasoning", malformed),
            _attr("gen_ai.usage.reasoning_tokens", 120),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert spans[0]["usage_details"]["reasoning_tokens"] == 120


def test_bool_reasoning_attr_alone_is_not_counted():
    """A bool is not a token count: ``True`` must not be stored as 1 reasoning token."""
    payload = _otel_payload(
        [
            _attr("llm.model_name", "o1-2024-12-17"),
            _attr("gen_ai.usage.input_tokens", 500),
            _attr("gen_ai.usage.output_tokens", 300),
            _attr("llm.token_count.completion_details.reasoning", True),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert spans[0]["usage_details"]["reasoning_tokens"] == 0


@pytest.mark.parametrize(
    "reasoning_key",
    [
        "gen_ai.usage.reasoning_tokens",
        "gen_ai.usage.details.thoughts_tokens",
        "gen_ai.usage.details.thinking_tokens",
    ],
)
def test_reasoning_tokens_do_not_change_cost(monkeypatch, reasoning_key):
    """Reasoning is a subset of output, already priced at the output rate, so it
    must be display-only — the cost must be identical with and without it."""
    monkeypatch.setattr(
        "worker.tokens.pricing.get_model_price",
        lambda model: {"input": 0.000003, "output": 0.000015},
    )
    base_attrs = [
        _attr("llm.model_name", "claude-3-5-sonnet-20241022"),
        _attr("gen_ai.usage.input_tokens", 1000),
        _attr("gen_ai.usage.output_tokens", 200),
        _attr("gen_ai.usage.cache_read_input_tokens", 800),
        _attr("gen_ai.usage.cache_creation_input_tokens", 50),
    ]

    _t1, spans_without = transform_otel_to_clickhouse(
        _otel_payload(base_attrs), project_id="proj-1"
    )
    _t2, spans_with = transform_otel_to_clickhouse(
        _otel_payload(base_attrs + [_attr(reasoning_key, 120)]),
        project_id="proj-1",
    )

    # Reasoning is recorded for display...
    assert spans_with[0]["usage_details"]["reasoning_tokens"] == 120
    # ...but changes neither the token totals nor the cost.
    for field in ("input_tokens", "output_tokens", "total_tokens", "cost"):
        assert spans_with[0][field] == spans_without[0][field]
    assert spans_with[0]["cost"] is not None


@pytest.mark.parametrize(
    "alias_key",
    ["gen_ai.usage.details.thoughts_tokens", "gen_ai.usage.details.thinking_tokens"],
)
def test_canonical_reasoning_key_wins_over_pydantic_ai_alias(alias_key):
    """When a canonical reasoning key is also present, it takes precedence."""
    payload = _otel_payload(
        [
            _attr("llm.model_name", "claude-sonnet-4-5"),
            _attr("gen_ai.usage.input_tokens", 1000),
            _attr("gen_ai.usage.output_tokens", 300),
            _attr("gen_ai.usage.details.reasoning_tokens", 120),
            _attr(alias_key, 250),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert spans[0]["usage_details"]["reasoning_tokens"] == 120


def test_ag2_thinking_tokens_stored_with_usage_and_cost(monkeypatch):
    """AG2's gen_ai.usage.thinking_tokens lands in reasoning_tokens; the input,
    cache, output and cost come out the same as without it."""
    monkeypatch.setattr(
        "worker.tokens.pricing.get_model_price",
        lambda model: {"input": 0.00000015, "output": 0.0000006, "cacheRead": 0.000000075},
    )
    base_attrs = [
        _attr("gen_ai.operation.name", "chat"),
        _attr("gen_ai.request.model", "gpt-4o-mini"),
        _attr("gen_ai.usage.input_tokens", 1000),
        _attr("gen_ai.usage.output_tokens", 100),
        _attr("gen_ai.usage.cache_read_input_tokens", 400),
    ]

    _t1, spans_without = transform_otel_to_clickhouse(
        _otel_payload(base_attrs), project_id="proj-1"
    )
    _t2, spans_with = transform_otel_to_clickhouse(
        _otel_payload(base_attrs + [_attr("gen_ai.usage.thinking_tokens", 40)]),
        project_id="proj-1",
    )

    assert spans_with[0]["usage_details"]["reasoning_tokens"] == 40
    for field in ("input_tokens", "output_tokens", "total_tokens", "cost"):
        assert spans_with[0][field] == spans_without[0][field]
    assert spans_with[0]["input_tokens"] == 1000
    assert spans_with[0]["output_tokens"] == 100
    assert spans_with[0]["usage_details"]["cache_read_tokens"] == 400
    assert spans_with[0]["cost"] is not None


def test_canonical_reasoning_key_wins_over_ag2_thinking_tokens():
    """When gen_ai.usage.reasoning.output_tokens is also present, it wins over
    gen_ai.usage.thinking_tokens."""
    payload = _otel_payload(
        [
            _attr("gen_ai.operation.name", "chat"),
            _attr("gen_ai.request.model", "gpt-4o-mini"),
            _attr("gen_ai.usage.input_tokens", 1000),
            _attr("gen_ai.usage.output_tokens", 100),
            _attr("gen_ai.usage.reasoning.output_tokens", 60),
            _attr("gen_ai.usage.thinking_tokens", 40),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert spans[0]["usage_details"]["reasoning_tokens"] == 60


def test_cache_columns_are_stored_uncapped():
    """Cache is an additive bucket stored uncapped — even when it exceeds the
    reported input. Net/exclusive emitters (e.g. claude-agent-sdk) report a small
    input with large additive cache; the uncached input just floors to zero."""
    payload = _otel_payload(
        [
            _attr("llm.model_name", "claude-3-5-sonnet-20241022"),
            _attr("gen_ai.usage.input_tokens", 1000),
            _attr("gen_ai.usage.output_tokens", 200),
            _attr("gen_ai.usage.cache_read_input_tokens", 900),
            _attr("gen_ai.usage.cache_creation_input_tokens", 300),
        ]
    )
    _t, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
    s = spans[0]
    # Stored uncapped: the columns reflect exactly what the emitter reported.
    assert s["usage_details"]["cache_read_tokens"] == 900
    assert s["usage_details"]["cache_write_tokens"] == 300


def test_net_emitter_input_stored_as_reconstructed_gross():
    """A net/exclusive emitter (e.g. claude-agent-sdk) reports only the non-cached
    tokens in prompt, with cache as separate additive buckets — so the reported
    input alone (2) understates the true total. The stored input_tokens is the
    GROSS reconstructed from the disjoint buckets, so it reconciles with the cache
    breakdown (cache_read + cache_write + uncached) instead of looking tiny next to
    a large cache."""
    payload = _otel_payload(
        [
            _attr("llm.model_name", "claude-haiku-4-5-20251001"),
            _attr("llm.token_count.prompt", 2),  # exclusive / net input
            _attr("llm.token_count.completion", 2342),
            _attr("llm.token_count.prompt_details.cache_read", 29956),
            _attr("llm.token_count.prompt_details.cache_write", 2560),
        ]
    )
    _t, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
    s = spans[0]
    assert s["usage_details"]["cache_read_tokens"] == 29956
    assert s["usage_details"]["cache_write_tokens"] == 2560
    # input is the reconstructed gross (was understated at 2), reconciling with cache.
    assert s["input_tokens"] == 29956 + 2560
    assert s["total_tokens"] == s["input_tokens"] + 2342


def test_reasoning_capped_to_output():
    """Reasoning is a subset of output; a larger reported value is capped."""
    payload = _otel_payload(
        [
            _attr("llm.model_name", "o1-2024-12-17"),
            _attr("gen_ai.usage.input_tokens", 100),
            _attr("gen_ai.usage.output_tokens", 200),
            _attr("gen_ai.usage.reasoning_tokens", 500),
        ]
    )
    _t, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
    assert spans[0]["usage_details"]["reasoning_tokens"] == 200


def test_cache_detail_key_without_model_is_not_persisted():
    """usage_details requires a priced LLM span; an orphan cache attr on a span
    with no model produces no usage_details (documented contract)."""
    payload = _otel_payload([_attr("gen_ai.usage.details.cache_read_tokens", 128)])
    _t, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
    assert "cache_read_tokens" not in (spans[0].get("usage_details") or {})


def _array_attr(key: str, values: list[str]) -> dict:
    """Build an OTEL array-of-strings attribute (how the SDKs emit the paths)."""
    return {
        "key": key,
        "value": {"arrayValue": {"values": [{"stringValue": v} for v in values]}},
    }


def test_span_path_attributes_survive_into_metadata():
    """The SDK span-path attributes must land in the stored `metadata` column.

    This is what lets the client rebuild the tree of an in-flight trace: children
    are exported before their parents, so the missing ancestors are synthesized
    from these keys. They survive only because they are absent from
    `_KNOWN_ATTRIBUTE_PREFIXES` or `_KNOWN_ATTRIBUTE_EXACT`, and therefore fall
    into the leftover-attribute
    bag that becomes `metadata` — an incidental mechanism. Adding them to that
    prefix set would silently disable live-tree repair with no other failure, so
    it is pinned here.
    """
    payload = _otel_payload(
        [
            _array_attr(SPAN_PATH, ["root", "child"]),
            _array_attr(SPAN_IDS_PATH, ["root-id"]),
            _array_attr(SPAN_STARTS_PATH, ["1700000000000000000"]),
        ],
        parent_span_id=_make_span_id(0x03),
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    metadata = json.loads(spans[0]["metadata"])
    assert metadata[SPAN_PATH] == ["root", "child"]
    assert metadata[SPAN_IDS_PATH] == ["root-id"]
    assert metadata[SPAN_STARTS_PATH] == ["1700000000000000000"]


def test_span_path_attributes_are_not_known_attributes():
    """Direct guard on the mechanism above, independent of the transform."""
    for attribute in SPAN_TREE_ATTRIBUTES:
        assert not _is_known_attribute(attribute), (
            f"{attribute} is treated as a known attribute, so it would be stripped "
            "from span metadata and live-tree repair would silently stop working"
        )


def test_span_path_attributes_survive_alongside_explicit_metadata():
    """A span that sets explicit metadata must KEEP its span-path attributes.

    The two branches used to be exclusive: an explicit `traceroot.span.metadata`
    blob replaced the attribute bag, so the paths were dropped at ingest and the
    span rendered as an orphan while its parent was still in flight. That hit
    precisely the spans users annotate — usually leaves, whose long-lived parents
    are the ones still open — so it was not an edge case but the common one.
    """
    payload = _otel_payload(
        [
            _attr("traceroot.span.metadata", json.dumps({"run_id": 42, "tier": "gold"})),
            _array_attr(SPAN_PATH, ["root", "child"]),
            _array_attr(SPAN_IDS_PATH, ["root-id"]),
            _array_attr(SPAN_STARTS_PATH, ["1700000000000000000"]),
        ],
        parent_span_id=_make_span_id(0x03),
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
    metadata = json.loads(spans[0]["metadata"])

    # User metadata is preserved...
    assert metadata["run_id"] == 42
    assert metadata["tier"] == "gold"
    # ...and so are the paths the client needs to rebuild the tree.
    assert metadata[SPAN_PATH] == ["root", "child"]
    assert metadata[SPAN_IDS_PATH] == ["root-id"]
    assert metadata[SPAN_STARTS_PATH] == ["1700000000000000000"]


def test_capture_markers_survive_alongside_explicit_metadata():
    """A span that says its content was cut must keep saying so.

    The agent self-trace's root is both: it stamps the trace metadata and
    records a prompt and answer the capture policy may have cut. Dropping the
    marker here leaves a reader treating a 16 KB slice as the whole prompt —
    the exact thing design B7/B8 added the attribute to prevent.
    """
    payload = _otel_payload(
        [
            _attr("traceroot.span.metadata", json.dumps({"kind": "chat"})),
            _attr(TRUNCATED, True),
            _attr(CAPTURE_BUDGET_EXCEEDED, True),
        ]
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
    metadata = json.loads(spans[0]["metadata"])

    assert metadata["kind"] == "chat"
    assert metadata[TRUNCATED] is True
    assert metadata[CAPTURE_BUDGET_EXCEEDED] is True


def test_capture_markers_survive_without_explicit_metadata():
    """The other branch keeps them too — they are ordinary unknown attributes there."""
    payload = _otel_payload([_attr(TRUNCATED, True)])

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert json.loads(spans[0]["metadata"])[TRUNCATED] is True


def test_non_object_explicit_metadata_is_stored_verbatim():
    """Free-text explicit metadata has nothing to merge into; store it as given
    rather than mangling it (such a span simply has no paths)."""
    payload = _otel_payload(
        [
            _attr("traceroot.span.metadata", "just a note"),
            _array_attr(SPAN_IDS_PATH, ["root-id"]),
        ],
        parent_span_id=_make_span_id(0x03),
    )

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
    assert spans[0]["metadata"] == "just a note"


def test_deeply_nested_explicit_metadata_does_not_fail_the_batch():
    """json.loads raises RecursionError, not ValueError, on deeply-nested JSON. One
    such metadata string must be stored as given, like any other non-object value,
    rather than abort the transform and lose every span in the batch."""
    deep = "[" * 200_000 + "]" * 200_000
    payload = _otel_payload([_attr("traceroot.span.metadata", deep)])

    _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert spans[0]["metadata"] == deep
