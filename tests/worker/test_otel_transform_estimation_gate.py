"""Regression tests for text-based token estimation gates.

Estimation applies only to non-embedding spans that are LLM-kind (below), whose instrumentation
scope is not in the skip-list (below), and which did not error without producing a
response (see the error-status section at the bottom of this file).
Embedding-specific cases are covered in test_otel_transform_embeddings.py.

Wrapper spans (AGENT/CHAIN/TOOL kinds) can carry a model name and the conversation
text without token counts — e.g. the Vercel AI SDK's `ai.generateText` wrapper, which
the openinference-vercel mapping stamps with `llm.model_name` + `input.value` /
`output.value` while the real usage is reported only on the `doGenerate` LLM children.
Estimating tokens from a wrapper's text fabricates a duplicate of usage its LLM
children already report, silently doubling per-trace token totals and cost.

The estimation fallback must therefore fire only for spans classified as LLM.
API-provided token counts are trusted on any span kind — some instrumentors
legitimately report usage at the wrapper level — except on spans whose semconv
operation name marks them as aggregates of their descendants, which are excluded
from both estimation and adoption (see TestAggregateUsageSpans).

Estimation tests use Claude model names: their token estimate is a deterministic,
offline `len(text) // 4`, so the tests never depend on tiktoken downloads or pricing DB.
"""

import json
from unittest.mock import patch

import pytest

from tests.fixtures.images import b64, data_url, make_png
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse

TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
MODEL = "claude-sonnet-4-20250514"
# Long enough that len(text) // 4 is comfortably non-zero.
INPUT_TEXT = "What is the weather in Tokyo and San Francisco today? " * 10
OUTPUT_TEXT = "The weather in Tokyo is sunny and San Francisco is foggy. " * 10


def _span_with(
    attrs: list[dict],
    span_id: str = "00f067aa0ba902b7",
    name: str = "span",
    status_code: int | str = 0,
):
    return make_span(TRACE_ID, span_id, name=name, attributes=attrs, status_code=status_code)


def _transform(spans: list[dict], scope_name: str = "openinference.instrumentation.test"):
    _, out = transform_otel_to_clickhouse(
        make_otel_payload(spans, scope_name=scope_name), project_id="proj-1"
    )
    return out


def _model_and_text(kind_attr: list[dict]) -> list[dict]:
    """Model name + I/O text, NO token-count attributes — the estimation bait."""
    return [
        *kind_attr,
        make_attr("llm.model_name", MODEL),
        make_attr("input.value", INPUT_TEXT),
        make_attr("output.value", OUTPUT_TEXT),
    ]


def _model_and_prompt_only(kind_attr: list[dict]) -> list[dict]:
    """A rejected call's shape: the prompt was recorded, no response ever arrived."""
    return [
        *kind_attr,
        make_attr("llm.model_name", MODEL),
        make_attr("input.value", INPUT_TEXT),
    ]


def _assert_no_fabricated_tokens(span: dict):
    assert span.get("input_tokens") is None, f"fabricated input_tokens: {span.get('input_tokens')}"
    assert span.get("output_tokens") is None, (
        f"fabricated output_tokens: {span.get('output_tokens')}"
    )
    assert span.get("total_tokens") is None, f"fabricated total_tokens: {span.get('total_tokens')}"
    assert span.get("cost") is None, f"fabricated cost: {span.get('cost')}"


def _assert_estimated_tokens(span: dict):
    assert span.get("input_tokens"), "expected text-estimated input_tokens"
    assert span.get("output_tokens"), "expected text-estimated output_tokens"
    assert span.get("total_tokens") == span["input_tokens"] + span["output_tokens"]


# ---------------------------------------------------------------------------
# Wrapper kinds must NOT be estimated
# ---------------------------------------------------------------------------


def test_agent_wrapper_span_gets_no_estimated_tokens():
    """The Vercel ai.generateText shape: AGENT kind + model + text, no counts."""
    spans = _transform(
        [_span_with(_model_and_text([make_attr("openinference.span.kind", "AGENT")]))]
    )
    _assert_no_fabricated_tokens(spans[0])
    assert spans[0]["span_kind"] == "AGENT"
    # The model name itself is still recorded — only counts are withheld.
    assert spans[0]["model_name"] == MODEL


def test_chain_wrapper_span_gets_no_estimated_tokens():
    spans = _transform(
        [_span_with(_model_and_text([make_attr("openinference.span.kind", "CHAIN")]))]
    )
    _assert_no_fabricated_tokens(spans[0])


def test_tool_span_with_model_gets_no_estimated_tokens():
    spans = _transform(
        [_span_with(_model_and_text([make_attr("openinference.span.kind", "TOOL")]))]
    )
    _assert_no_fabricated_tokens(spans[0])


def test_decision_span_with_model_gets_no_estimated_tokens():
    spans = _transform(
        [_span_with(_model_and_text([make_attr("openinference.span.kind", "DECISION")]))]
    )
    _assert_no_fabricated_tokens(spans[0])


def test_explicit_traceroot_agent_type_gets_no_estimated_tokens():
    """Explicit traceroot.span.type wins over everything, including the model-attr
    fallback that would otherwise classify a modeled span as LLM."""
    spans = _transform([_span_with(_model_and_text([make_attr("traceroot.span.type", "agent")]))])
    _assert_no_fabricated_tokens(spans[0])


@pytest.mark.parametrize(
    ("wrapper_name", "call_name"),
    [
        ("OpenAI.predict", "OpenAI.chat"),
        ("OpenAI.apredict", "OpenAI.achat"),
        ("AzureOpenAI.predict", "AzureOpenAI.chat"),
        ("OpenAIResponses.apredict", "OpenAIResponses.achat"),
        ("Anthropic.predict", "Anthropic.chat"),
        # Older LlamaIndex names the wrapper after the base class.
        ("LLM.predict", "OpenAI.chat"),
    ],
)
def test_llamaindex_predict_does_not_duplicate_provider_usage(wrapper_name, call_name):
    attrs = _model_and_text([make_attr("openinference.span.kind", "LLM")])
    wrapper = _span_with(attrs, span_id="11" * 8, name=wrapper_name)
    call = make_span(
        TRACE_ID,
        "22" * 8,
        name=call_name,
        parent_span_id_hex="11" * 8,
        attributes=[
            *attrs,
            make_attr("llm.token_count.prompt", 17),
            make_attr("llm.token_count.completion", 7),
        ],
    )
    uncounted_call = _span_with(attrs, span_id="33" * 8, name=call_name)
    prices = {"input": 0.000003, "output": 0.000015}
    with patch("worker.tokens.pricing.get_model_price", return_value=prices):
        # The BatchSpanProcessor can export the child before the wrapper ends.
        scope = "openinference.instrumentation.llama_index"
        counted, estimated = _transform([call, uncounted_call], scope_name=scope)
        (parent,) = _transform([wrapper], scope_name=scope)

    _assert_no_fabricated_tokens(parent)
    assert parent["span_kind"] == "LLM"
    assert parent["output"] == OUTPUT_TEXT
    assert counted["total_tokens"] == 24
    assert counted["cost"] == pytest.approx(17 * prices["input"] + 7 * prices["output"])
    _assert_estimated_tokens(estimated)


def test_predict_span_from_another_instrumentor_keeps_estimation():
    attrs = _model_and_text([make_attr("openinference.span.kind", "LLM")])
    (span,) = _transform([_span_with(attrs, name="OpenAI.predict")])
    _assert_estimated_tokens(span)


# ---------------------------------------------------------------------------
# LLM-kind spans must KEEP estimation (no over-gating)
# ---------------------------------------------------------------------------


def test_llm_kind_span_still_gets_estimated_tokens():
    spans = _transform([_span_with(_model_and_text([make_attr("openinference.span.kind", "LLM")]))])
    _assert_estimated_tokens(spans[0])


def test_explicit_traceroot_llm_type_still_gets_estimated_tokens():
    """A user can explicitly opt a span into LLM kind; estimation must honor that."""
    spans = _transform([_span_with(_model_and_text([make_attr("traceroot.span.type", "llm")]))])
    _assert_estimated_tokens(spans[0])


def test_bare_model_attrs_without_kind_still_get_estimated_tokens():
    """Emitters that mark nothing: a span with model attrs and no explicit kind is
    classified LLM by the kind fallback, so estimation must still apply. Guards
    against the gate regressing sparse/unmarked emitters."""
    spans = _transform([_span_with(_model_and_text([]))])
    assert spans[0]["span_kind"] == "LLM"
    _assert_estimated_tokens(spans[0])


def test_genai_chat_operation_still_gets_estimated_tokens():
    """gen_ai.operation.name=chat classifies as LLM (GenAI semconv emitters)."""
    spans = _transform([_span_with(_model_and_text([make_attr("gen_ai.operation.name", "chat")]))])
    _assert_estimated_tokens(spans[0])


# ---------------------------------------------------------------------------
# API-provided counts are trusted on ANY span kind (the gate must not touch them)
# ---------------------------------------------------------------------------


def test_agent_span_with_api_counts_keeps_them():
    """Some instrumentors report real usage at the wrapper level; API-provided
    counts must survive on non-LLM spans — only ESTIMATION is gated."""
    spans = _transform(
        [
            _span_with(
                [
                    make_attr("openinference.span.kind", "AGENT"),
                    make_attr("llm.model_name", MODEL),
                    make_attr("llm.token_count.prompt", 120),
                    make_attr("llm.token_count.completion", 45),
                ]
            )
        ]
    )
    assert spans[0]["span_kind"] == "AGENT"
    assert spans[0]["input_tokens"] == 120
    assert spans[0]["output_tokens"] == 45
    assert spans[0]["total_tokens"] == 165


def test_agent_span_with_api_counts_still_gets_cost():
    mock_prices = {"input": 0.000003, "output": 0.000015}
    with patch("worker.tokens.pricing.get_model_price", return_value=mock_prices):
        spans = _transform(
            [
                _span_with(
                    [
                        make_attr("openinference.span.kind", "AGENT"),
                        make_attr("llm.model_name", MODEL),
                        make_attr("llm.token_count.prompt", 1000),
                        make_attr("llm.token_count.completion", 100),
                    ]
                )
            ]
        )
    assert spans[0]["cost"] is not None and spans[0]["cost"] > 0


# ---------------------------------------------------------------------------
# Full Vercel-shaped trace: totals must come from LLM spans only
# ---------------------------------------------------------------------------


def test_vercel_shaped_trace_totals_count_llm_spans_only():
    """End-to-end regression for the observed staging bug: a generateText call
    emits a wrapper AGENT span (model + full conversation text, no counts) plus
    LLM children with real usage and a tool span. The wrapper must contribute
    nothing, so summing total_tokens across the trace equals the real usage."""
    wrapper = make_span(
        TRACE_ID,
        "00f067aa0ba902b1",
        name="ai.generateText",
        attributes=_model_and_text([make_attr("openinference.span.kind", "AGENT")]),
    )
    llm_1 = make_span(
        TRACE_ID,
        "00f067aa0ba902b2",
        name="ai.generateText.doGenerate",
        parent_span_id_hex="00f067aa0ba902b1",
        attributes=[
            make_attr("openinference.span.kind", "LLM"),
            make_attr("llm.model_name", MODEL),
            make_attr("llm.token_count.prompt", 64),
            make_attr("llm.token_count.completion", 14),
        ],
    )
    tool = make_span(
        TRACE_ID,
        "00f067aa0ba902b3",
        name="ai.toolCall",
        parent_span_id_hex="00f067aa0ba902b1",
        attributes=[make_attr("openinference.span.kind", "TOOL")],
    )
    llm_2 = make_span(
        TRACE_ID,
        "00f067aa0ba902b4",
        name="ai.generateText.doGenerate",
        parent_span_id_hex="00f067aa0ba902b1",
        attributes=[
            make_attr("openinference.span.kind", "LLM"),
            make_attr("llm.model_name", MODEL),
            make_attr("llm.token_count.prompt", 100),
            make_attr("llm.token_count.completion", 16),
        ],
    )

    spans = _transform([wrapper, llm_1, tool, llm_2])
    by_name = {}
    for s in spans:
        by_name.setdefault(s["name"], []).append(s)

    _assert_no_fabricated_tokens(by_name["ai.generateText"][0])
    _assert_no_fabricated_tokens(by_name["ai.toolCall"][0])

    trace_total = sum(s.get("total_tokens") or 0 for s in spans)
    assert trace_total == (64 + 14) + (100 + 16), (
        f"trace total {trace_total} must equal the real LLM usage only"
    )


# ---------------------------------------------------------------------------
# Interplay with the scope-based skip: the python claude-agent-sdk instrumentor
# aggregates usage onto result-bearing spans and deliberately leaves its other LLM
# spans without counts, so its scope is excluded from estimation entirely. The kind
# gate must not replace that skip, and the skip must stay python-scope-only.
# ---------------------------------------------------------------------------


def test_claude_agent_sdk_python_scope_llm_span_still_skipped():
    """The scope skip-list protects deliberately-blank LLM spans; the kind gate
    must not replace it (those spans ARE LLM-kind)."""
    spans = _transform(
        [_span_with(_model_and_text([make_attr("openinference.span.kind", "LLM")]))],
        scope_name="traceroot.claude-agent-sdk",
    )
    _assert_no_fabricated_tokens(spans[0])


def test_claude_agent_sdk_typescript_scope_llm_span_still_estimated():
    """The skip is python-only; the TS scope must keep estimation on LLM spans."""
    spans = _transform(
        [_span_with(_model_and_text([make_attr("openinference.span.kind", "LLM")]))],
        scope_name="@traceroot-ai/claude-agent-sdk",
    )
    _assert_estimated_tokens(spans[0])


# ---------------------------------------------------------------------------
# Anthropic's token-counting endpoint is free and generates nothing. The
# openinference-anthropic span carries the model and the prompt, the estimation bait.
# ---------------------------------------------------------------------------


def _count_tokens_span(name: str, span_id: str) -> dict:
    return _span_with(
        [
            make_attr("openinference.span.kind", "LLM"),
            make_attr("llm.provider", "anthropic"),
            make_attr("llm.model_name", MODEL),
            make_attr(
                "input.value",
                '{"model": "claude-sonnet-4-20250514", "messages": [{"role": "user", '
                '"content": "What\'s the weather in Tokyo?"}]}',
            ),
            make_attr("llm.input_messages.0.message.role", "user"),
            make_attr("llm.input_messages.0.message.content", "What's the weather in Tokyo?"),
            make_attr("output.value", '{"input_tokens": 21}'),
        ],
        span_id=span_id,
        name=name,
    )


def test_anthropic_count_tokens_spans_get_no_estimated_tokens():
    spans = _transform(
        [
            _count_tokens_span("messages.count_tokens", "00f067aa0ba902b7"),
            _count_tokens_span("beta.messages.count_tokens", "00f067aa0ba902b8"),
            _count_tokens_span("Anthropic Count Tokens", "00f067aa0ba902b9"),
        ],
        scope_name="openinference.instrumentation.anthropic",
    )
    assert [span["name"] for span in spans] == [
        "messages.count_tokens",
        "beta.messages.count_tokens",
        "Anthropic Count Tokens",
    ]
    for span in spans:
        _assert_no_fabricated_tokens(span)


# ---------------------------------------------------------------------------
# Errored spans must NOT be estimated
#
# A call the provider rejected (400 credit-exhausted, auth failure, a reject
# before processing) consumed zero tokens upstream, but the instrumentor still
# records the model name — it comes from the REQUEST — and the prompt text. That
# is exactly the estimation bait above, so without a status term the fallback
# prices a call the provider never ran: input_tokens = tokenize(prompt), output
# 0, cost > 0. Real money over-reported on every failed LLM call.
#
# The gate is "errored WITHOUT a recorded response", not "errored", because the two
# error shapes differ in what the instrumentor records. Verified against
# openinference-instrumentation-anthropic: the non-streaming wrappers call a bare
# `finish_tracing()` on the error path, so a rejected call carries NO output; the
# streaming wrappers pass `_ResponseExtractor`/`_MessageExtractor` into
# `_finish_tracing` even on the error path (`_stream.py` `__iter__`/`__aiter__`), so
# a stream that dies mid-response DOES carry its accumulated partial output. That
# second case burned its whole prompt, so estimating it is right and gating on error
# status alone would under-report real money. Recorded output separates them.
#
# The narrower gate does carry one residual in exchange, pinned by
# test_errored_llm_span_with_error_text_as_output.
# ---------------------------------------------------------------------------


def test_errored_llm_span_gets_no_estimated_tokens():
    """The observed bug: a 400-rejected Anthropic call priced off its prompt."""
    spans = _transform(
        [
            _span_with(
                _model_and_prompt_only([make_attr("openinference.span.kind", "LLM")]),
                status_code=2,
            )
        ]
    )
    assert spans[0]["status"] == "ERROR"
    _assert_no_fabricated_tokens(spans[0])
    # The model name is still recorded — only counts and cost are withheld.
    assert spans[0]["model_name"] == MODEL


def test_errored_llm_span_with_string_status_code_gets_no_estimated_tokens():
    """Emitters that send the enum name rather than the int must gate too."""
    spans = _transform(
        [
            _span_with(
                _model_and_prompt_only([make_attr("openinference.span.kind", "LLM")]),
                status_code="STATUS_CODE_ERROR",
            )
        ]
    )
    assert spans[0]["status"] == "ERROR"
    _assert_no_fabricated_tokens(spans[0])


def test_errored_llm_span_with_output_still_gets_estimated_tokens():
    """Recorded output proves the provider answered — so the input WAS billed.

    The gate is "errored without a response", not "errored". A self-instrumented
    span can wrap the call AND the response handling and error on a parse failure
    long after the provider returned and charged in full; a stream that dies
    mid-response likewise burned its whole prompt. Zeroing those under-reports real
    money, so estimation must survive an error once there is output to show for it.
    """
    spans = _transform(
        [_span_with(_model_and_text([make_attr("openinference.span.kind", "LLM")]), status_code=2)]
    )
    assert spans[0]["status"] == "ERROR"
    _assert_estimated_tokens(spans[0])


def test_errored_llm_span_with_empty_output_gets_no_estimated_tokens():
    """An empty output string is no response — the rejection case, not a partial."""
    spans = _transform(
        [
            _span_with(
                [
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", MODEL),
                    make_attr("input.value", INPUT_TEXT),
                    make_attr("output.value", ""),
                ],
                status_code=2,
            )
        ]
    )
    _assert_no_fabricated_tokens(spans[0])


def test_errored_llm_span_with_empty_container_output_gets_no_estimated_tokens():
    """An empty OTLP container is not a response.

    `extract_attribute_value` turns an empty arrayValue into `[]` and an empty
    kvlistValue into `{}`, and `json.dumps` makes both truthy — so a falsiness
    check on the SERIALIZED output would read them as a real response.
    `gen_ai.output.messages` is array-typed in the GenAI semconv, so an emitter
    encoding "no messages" as an empty array is the natural shape.
    """
    for label, raw in (
        ("empty arrayValue", {"arrayValue": {"values": []}}),
        ("empty kvlistValue", {"kvlistValue": {"values": []}}),
        ("empty wrapper", {}),
    ):
        spans = _transform(
            [
                _span_with(
                    [
                        make_attr("openinference.span.kind", "LLM"),
                        make_attr("llm.model_name", MODEL),
                        make_attr("input.value", INPUT_TEXT),
                        {"key": "output.value", "value": raw},
                    ],
                    status_code=2,
                )
            ]
        )
        assert spans[0].get("input_tokens") is None, f"{label} read as a response"
        assert spans[0].get("cost") is None, f"{label} priced"


def test_errored_llm_span_with_populated_container_output_still_gets_estimated_tokens():
    """A NON-empty OTLP container is a response — the GenAI-semconv mid-stream shape.

    The empty-container test above pins one side of the container branch; this pins
    the other. `gen_ai.output.messages` is array-typed in the GenAI semconv, so an
    emitter following it records a partial streamed response as a populated
    arrayValue rather than the stringified `output.value` openinference uses —
    meaning the mid-stream case the narrow gate exists for reaches
    `_has_recorded_response` as a list, not a str. That prompt was billed in full.
    Without this, only the string shape of a mid-stream failure is covered, and a
    container check that over-reached to "any container is empty" would silently
    zero real cost on every GenAI-semconv stream that died mid-response.
    """
    message = {
        "kvlistValue": {
            "values": [
                {"key": "role", "value": {"stringValue": "assistant"}},
                {"key": "content", "value": {"stringValue": OUTPUT_TEXT}},
            ]
        }
    }
    for label, raw in (
        ("populated arrayValue", {"arrayValue": {"values": [message]}}),
        ("populated kvlistValue", message),
    ):
        spans = _transform(
            [
                _span_with(
                    [
                        make_attr("openinference.span.kind", "LLM"),
                        make_attr("llm.model_name", MODEL),
                        make_attr("input.value", INPUT_TEXT),
                        {"key": "gen_ai.output.messages", "value": raw},
                    ],
                    status_code=2,
                )
            ]
        )
        assert spans[0]["status"] == "ERROR", label
        assert spans[0].get("input_tokens"), f"{label} was not read as a response"
        assert spans[0].get("output_tokens"), f"{label} produced no output estimate"


def test_errored_llm_span_with_whitespace_output_gets_no_estimated_tokens():
    """A string of only whitespace is no response — the rejection case."""
    spans = _transform(
        [
            _span_with(
                [
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", MODEL),
                    make_attr("input.value", INPUT_TEXT),
                    make_attr("output.value", "   "),
                ],
                status_code=2,
            )
        ]
    )
    _assert_no_fabricated_tokens(spans[0])


def test_errored_llm_span_with_literal_empty_json_text_still_gets_estimated_tokens():
    """A string that merely LOOKS empty is still a produced response.

    A structured-output call legitimately answering `[]` (no matches), `{}`, or
    `null` was generated and billed. These arrive as OTLP stringValues, so the
    raw type separates them from the empty containers above — matching the
    serialized text against sentinels would withhold real cost from them.
    """
    for rendered in ("[]", "{}", "null"):
        spans = _transform(
            [
                _span_with(
                    [
                        make_attr("openinference.span.kind", "LLM"),
                        make_attr("llm.model_name", MODEL),
                        make_attr("input.value", INPUT_TEXT),
                        make_attr("output.value", rendered),
                    ],
                    status_code=2,
                )
            ]
        )
        assert spans[0]["status"] == "ERROR"
        assert spans[0].get("input_tokens"), f"literal {rendered!r} response was not priced"


def test_errored_llm_span_with_non_string_scalar_output_still_gets_estimated_tokens():
    """A numeric/boolean output is a produced value, 0 and False included."""
    for rendered in (0, False):
        spans = _transform(
            [
                _span_with(
                    [
                        make_attr("openinference.span.kind", "LLM"),
                        make_attr("llm.model_name", MODEL),
                        make_attr("input.value", INPUT_TEXT),
                        make_attr("output.value", rendered),
                    ],
                    status_code=2,
                )
            ]
        )
        assert spans[0].get("input_tokens"), f"scalar {rendered!r} response was not priced"


def test_errored_llm_span_with_error_text_as_output():
    """ACCEPTED RESIDUAL, pinned so it is visible rather than surprising.

    A self-instrumented span that stores an error message as its output — the
    `except: set_output(str(e))` idiom — reads as a response and IS estimated, even
    though the provider charged nothing. Separating an error payload from a model
    response needs heuristics worse than the residual, so it is accepted: the span's
    own instrumentation asserted there was output. Change this test only alongside a
    deliberate decision to add such a heuristic.
    """
    spans = _transform(
        [
            _span_with(
                [
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", MODEL),
                    make_attr("traceroot.span.input", INPUT_TEXT),
                    make_attr(
                        "traceroot.span.output",
                        "AuthenticationError: credit balance too low",
                    ),
                ],
                status_code=2,
            )
        ]
    )
    assert spans[0].get("input_tokens"), "residual changed — see docstring before editing"


def test_mid_stream_failure_shape_still_gets_estimated_tokens():
    """The real openinference streaming-error shape: ERROR status plus the
    accumulated partial response in `output.value`. Its prompt was billed in full,
    so this must keep its estimate — this is the case the narrow gate exists for."""
    spans = _transform(
        [
            _span_with(
                [
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", MODEL),
                    make_attr("input.value", INPUT_TEXT),
                    make_attr("output.value", '{"content":[{"text":"The weather in Tok"}]}'),
                ],
                status_code=2,
            )
        ]
    )
    assert spans[0]["status"] == "ERROR"
    _assert_estimated_tokens(spans[0])


def test_ok_llm_span_with_no_output_still_gets_estimated_tokens():
    """The response-presence term must only ever apply to errored spans: a healthy
    call that legitimately returned nothing still prices its prompt.

    `get_model_price` reads the pricing tables over PostgreSQL, so cost is only
    deterministic under a patch — the token estimate is the offline part.
    """
    mock_prices = {"input": 0.000003, "output": 0.000015}
    with patch("worker.tokens.pricing.get_model_price", return_value=mock_prices):
        spans = _transform(
            [_span_with(_model_and_prompt_only([make_attr("openinference.span.kind", "LLM")]))]
        )
    assert spans[0].get("input_tokens")
    assert spans[0].get("cost")


def test_errored_llm_span_keeps_api_reported_counts():
    """Tier 1 stays ungated: usage a provider genuinely reports on a failed call
    (partial streaming, some 4xx bodies) is real and must survive."""
    spans = _transform(
        [
            _span_with(
                [
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", MODEL),
                    make_attr("input.value", INPUT_TEXT),
                    make_attr("llm.token_count.prompt", 120),
                    make_attr("llm.token_count.completion", 8),
                ],
                status_code=2,
            )
        ]
    )
    assert spans[0]["status"] == "ERROR"
    assert spans[0]["input_tokens"] == 120
    assert spans[0]["output_tokens"] == 8
    assert spans[0]["total_tokens"] == 128


def test_errored_llm_span_keeps_api_reported_cost():
    mock_prices = {"input": 0.000003, "output": 0.000015}
    with patch("worker.tokens.pricing.get_model_price", return_value=mock_prices):
        spans = _transform(
            [
                _span_with(
                    [
                        make_attr("openinference.span.kind", "LLM"),
                        make_attr("llm.model_name", MODEL),
                        make_attr("llm.token_count.prompt", 1000),
                        make_attr("llm.token_count.completion", 100),
                    ],
                    status_code=2,
                )
            ]
        )
    assert spans[0]["cost"] is not None and spans[0]["cost"] > 0


def test_errored_llm_span_keeps_manual_usage():
    """`traceroot.llm.usage` is a reported count, not an estimate — also ungated."""
    spans = _transform(
        [
            _span_with(
                [
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", MODEL),
                    make_attr("input.value", INPUT_TEXT),
                    make_attr("traceroot.llm.usage", '{"input_tokens": 42, "output_tokens": 7}'),
                ],
                status_code=2,
            )
        ]
    )
    assert spans[0]["input_tokens"] == 42
    assert spans[0]["output_tokens"] == 7


def test_ok_status_llm_span_still_gets_estimated_tokens():
    """Only STATUS_CODE_ERROR gates. An explicit OK (code 1) must still estimate,
    guarding against a truthiness check that would swallow every set status."""
    spans = _transform(
        [_span_with(_model_and_text([make_attr("openinference.span.kind", "LLM")]), status_code=1)]
    )
    assert spans[0].get("status") != "ERROR"
    _assert_estimated_tokens(spans[0])


# ---------------------------------------------------------------------------
# LangChain records an LLMResult even for a call that failed
# ---------------------------------------------------------------------------
# The OpenInference LangChain tracer writes `run.outputs` to `output.value` on the
# error path too, so a rejected call never arrives with an empty output. Since
# langchain-core 0.3 a failed chat call is recorded as one generation wrapping an
# EMPTY AIMessage whose `response_metadata` holds the error response (body, headers,
# status code); with no HTTP response at all (connection error, timeout) the
# generations list is empty. Shapes below are the ones langchain-core 1.x and
# openinference-instrumentation-langchain 0.1.x export.

LANGCHAIN_SCOPE = "openinference.instrumentation.langchain"


def _langchain_message(**fields) -> dict:
    return {
        "lc": 1,
        "type": "constructor",
        "id": ["langchain", "schema", "messages", "AIMessage"],
        "kwargs": {
            "content": "",
            "type": "ai",
            "id": "lc_run-1",
            "tool_calls": [],
            "invalid_tool_calls": [],
            **fields,
        },
    }


def _langchain_result(generations: list[list[dict]]) -> str:
    return json.dumps(
        {"generations": generations, "llm_output": None, "run": None, "type": "LLMResult"}
    )


def _langchain_generation(text: str = "", **message_fields) -> dict:
    return {
        "text": text,
        "generation_info": None,
        "type": "ChatGeneration",
        "message": _langchain_message(**message_fields),
    }


def _langchain_error_result(status_code: int, error: dict) -> str:
    """The empty AIMessage langchain-core records for an HTTP error response."""
    metadata = {
        "body": {"error": error},
        "headers": {"content-type": "application/json"},
        "status_code": status_code,
    }
    return _langchain_result([[_langchain_generation(response_metadata=metadata)]])


def _langchain_llm_span(output: str, status_code: int = 2) -> dict:
    return _span_with(
        [
            make_attr("openinference.span.kind", "LLM"),
            make_attr("llm.model_name", MODEL),
            make_attr("input.value", INPUT_TEXT),
            make_attr("output.mime_type", "application/json"),
            make_attr("output.value", output),
        ],
        name="ChatGroq",
        status_code=status_code,
    )


@pytest.mark.parametrize(
    ("status_code", "error"),
    [
        (
            429,
            {"message": "Rate limit reached on tokens per minute", "code": "rate_limit_exceeded"},
        ),
        (503, {"message": "The model is overloaded", "status": "UNAVAILABLE"}),
        (500, {"message": "Internal server error", "type": "internal_server_error"}),
        (400, {"message": "Invalid request", "type": "invalid_request_error"}),
        (401, {"message": "Invalid API Key", "code": "invalid_api_key"}),
    ],
)
def test_langchain_errored_call_gets_no_estimated_tokens(status_code, error):
    """The observed bug: a failed LangChain call stored estimated tokens and a cost.

    The error body is non-empty JSON, so the generic check read it as a response and
    priced the prompt (plus the error envelope as "output") for a call that never ran.
    """
    spans = _transform(
        [_langchain_llm_span(_langchain_error_result(status_code, error))],
        scope_name=LANGCHAIN_SCOPE,
    )
    assert spans[0]["status"] == "ERROR"
    _assert_no_fabricated_tokens(spans[0])
    assert spans[0]["model_name"] == MODEL


def _message_to_dict_generation(**fields) -> dict:
    """A generation whose message is in `message_to_dict()` form, which the
    OpenInference JSON encoder falls back to (langchain-core 1.x output)."""
    data = {
        "content": "",
        "additional_kwargs": {},
        "response_metadata": {"body": {"error": {"code": 503}}, "status_code": 503},
        "type": "ai",
        "name": None,
        "id": "lc_run-1",
        "tool_calls": [],
        "invalid_tool_calls": [],
        "usage_metadata": None,
        **fields,
    }
    return {"text": "", "type": "ChatGeneration", "message": {"type": "ai", "data": data}}


def test_langchain_errored_call_in_message_to_dict_form_gets_no_estimated_tokens():
    spans = _transform(
        [_langchain_llm_span(_langchain_result([[_message_to_dict_generation()]]))],
        scope_name=LANGCHAIN_SCOPE,
    )
    assert spans[0]["status"] == "ERROR"
    _assert_no_fabricated_tokens(spans[0])


def test_langchain_partial_output_in_message_to_dict_form_still_gets_estimated_tokens():
    generation = _message_to_dict_generation(content="The weather in Tok")
    spans = _transform(
        [_langchain_llm_span(_langchain_result([[generation]]))], scope_name=LANGCHAIN_SCOPE
    )
    _assert_estimated_tokens(spans[0])


def test_langchain_call_with_no_http_response_gets_no_estimated_tokens():
    """A connection error or timeout: LangChain records an empty generations list."""
    spans = _transform([_langchain_llm_span(_langchain_result([[]]))], scope_name=LANGCHAIN_SCOPE)
    assert spans[0]["status"] == "ERROR"
    _assert_no_fabricated_tokens(spans[0])


@pytest.mark.parametrize(
    "generation",
    [
        pytest.param(_langchain_generation("The weather in Tok"), id="partial-text"),
        pytest.param(
            _langchain_generation(content="The weather in Tok"), id="partial-message-content"
        ),
        pytest.param(
            _langchain_generation(content=[{"type": "text", "text": "The weather in Tok"}]),
            id="content-blocks",
        ),
        pytest.param(
            _langchain_generation(
                tool_calls=[{"name": "get_weather", "args": {"city": "Tokyo"}, "id": "call_1"}]
            ),
            id="tool-call",
        ),
        pytest.param(
            _langchain_generation(invalid_tool_calls=[{"name": "get_weather", "args": "{"}]),
            id="invalid-tool-call",
        ),
        pytest.param(
            _langchain_generation(additional_kwargs={"reasoning_content": "Checking Tokyo"}),
            id="additional-kwargs",
        ),
    ],
)
def test_langchain_errored_call_that_produced_output_still_gets_estimated_tokens(generation):
    """A LangChain stream that dies part-way records what it generated so far. Its
    prompt was billed in full, so it keeps its estimate like any partial response."""
    spans = _transform(
        [_langchain_llm_span(_langchain_result([[generation]]))], scope_name=LANGCHAIN_SCOPE
    )
    assert spans[0]["status"] == "ERROR"
    _assert_estimated_tokens(spans[0])


def test_langchain_ok_call_with_empty_result_still_gets_estimated_tokens():
    """Only errored spans are gated: an empty LLMResult on a healthy call keeps its
    prompt estimate, as test_ok_llm_span_with_no_output_still_gets_estimated_tokens
    requires for every other emitter."""
    spans = _transform(
        [_langchain_llm_span(_langchain_result([[]]), status_code=0)], scope_name=LANGCHAIN_SCOPE
    )
    assert spans[0].get("input_tokens")


@pytest.mark.parametrize(
    ("output", "is_empty"),
    [
        pytest.param({"type": "LLMResult", "generations": [[]]}, True, id="dict-output"),
        pytest.param({"type": "LLMResult", "generations": []}, True, id="no-batches"),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"text": ""}]]}, True, id="generation-no-message"
        ),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"text": "", "message": {"content": ""}}]]},
            True,
            id="plain-message-dict",
        ),
        pytest.param({"type": "LLMResult", "generations": [[{"text": "hi"}]]}, False, id="text"),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"text": "", "message": {"content": "hi"}}]]},
            False,
            id="plain-message-content",
        ),
        pytest.param({"generations": [[]]}, False, id="no-type-tag"),
        pytest.param({"type": "Other", "generations": [[]]}, False, id="other-type"),
        pytest.param({"type": "LLMResult", "generations": None}, False, id="generations-not-list"),
        pytest.param({"type": "LLMResult", "generations": [None]}, False, id="batch-not-list"),
        pytest.param(
            {"type": "LLMResult", "generations": [["x"]]}, False, id="generation-not-dict"
        ),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"text": "", "message": "hi"}]]},
            False,
            id="message-not-dict",
        ),
        pytest.param(
            {
                "type": "LLMResult",
                "generations": [[{"text": "", "message": {"lc": 1, "type": "constructor"}}]],
            },
            False,
            id="kwargs-missing",
        ),
        pytest.param(
            {
                "type": "LLMResult",
                "generations": [
                    [{"text": "", "message": {"lc": 1, "type": "constructor", "kwargs": "x"}}]
                ],
            },
            False,
            id="kwargs-not-dict",
        ),
        pytest.param(
            {
                "type": "LLMResult",
                "generations": [
                    [
                        {
                            "text": "",
                            "message": {
                                "lc": 1,
                                "type": "not_implemented",
                                "repr": "AIMessage(content='The weather in Tok')",
                            },
                        }
                    ]
                ],
            },
            False,
            id="unserializable-message",
        ),
        pytest.param(
            {
                "type": "LLMResult",
                "generations": [
                    [
                        {
                            "text": "",
                            "message": {"content": "", "tool_call_chunks": [{"name": "f"}]},
                        }
                    ]
                ],
            },
            False,
            id="tool-call-chunks",
        ),
        pytest.param(
            {
                "type": "LLMResult",
                "generations": [
                    [{"text": "", "message": {"content": "", "additional_kwargs": {}}}]
                ],
            },
            True,
            id="empty-unknown-field",
        ),
        pytest.param({"type": "LLMResult", "generations": [[{"text": 42}]]}, False, id="text-int"),
        pytest.param({"type": "LLMResult", "generations": [[{"text": 0}]]}, False, id="text-zero"),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"text": None}]]}, False, id="text-null"
        ),
        pytest.param({"type": "LLMResult", "generations": [[{}]]}, False, id="no-text-no-message"),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"type": "ChatGeneration"}]]},
            False,
            id="only-type",
        ),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"text": "", "message": None}]]},
            False,
            id="message-null",
        ),
        pytest.param(
            {
                "type": "LLMResult",
                "generations": [[{"text": "", "generation_info": {"finish_reason": "error"}}]],
                "llm_output": {"model_name": "m"},
                "run": [{"run_id": "r"}],
            },
            True,
            id="known-metadata-fields",
        ),
        pytest.param(
            {"type": "LLMResult", "generations": [[]], "partial": "The weather in Tok"},
            False,
            id="unknown-result-field",
        ),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"text": "", "chunk": "The weather"}]]},
            False,
            id="unknown-generation-field",
        ),
        pytest.param(
            {"type": "LLMResult", "generations": [[{"text": "", "extra": None}]]},
            True,
            id="empty-unknown-generation-field",
        ),
        pytest.param('{"type": "LLMResult", "generations": [[]', False, id="truncated-json"),
        pytest.param(
            '{"type": "LLMResult", "x": ' + "[" * 100_000 + "]" * 100_000 + "}",
            False,
            id="too-deeply-nested",
        ),
        pytest.param('["LLMResult"]', False, id="json-not-object"),
        pytest.param('{"generations": [[]]}', False, id="string-without-type-tag"),
        pytest.param([], False, id="list-output"),
    ],
)
def test_empty_langchain_result_detection(output, is_empty):
    """Anything that is not an unmistakable empty LLMResult keeps the old behaviour."""
    from worker.otel_transform import _is_empty_langchain_result

    assert _is_empty_langchain_result(output) is is_empty


# ---------------------------------------------------------------------------
# Inline images are billed per pixel: their base64 must not be estimated as text
# ---------------------------------------------------------------------------

PNG = make_png(64, 64, pad=40_000)
PROMPT = "Click the Submit button."


def _estimated_input_tokens(content: list[dict]) -> int:
    request = {
        "messages": [{"role": "user", "content": [{"type": "text", "text": PROMPT}, *content]}]
    }
    attrs = [
        make_attr("openinference.span.kind", "LLM"),
        make_attr("llm.model_name", MODEL),
        make_attr("input.value", json.dumps(request)),
        make_attr("output.value", OUTPUT_TEXT),
    ]
    return _transform([_span_with(attrs)])[0]["input_tokens"]


def _anthropic_image(data: str) -> dict:
    return {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": data}}


def _openai_image(url: str) -> dict:
    return {"type": "image_url", "image_url": {"url": url}}


def test_a_base64_image_block_adds_no_estimated_tokens():
    with_image = _estimated_input_tokens([_anthropic_image(b64(PNG))])
    assert with_image == _estimated_input_tokens([_anthropic_image("")])


def test_an_image_data_url_adds_no_estimated_tokens():
    with_image = _estimated_input_tokens([_openai_image(data_url(PNG, "image/png"))])
    assert with_image == _estimated_input_tokens([_openai_image("")])
