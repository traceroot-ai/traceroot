"""Unit tests for token counting."""

import json
from pathlib import Path
from unittest.mock import patch

import tiktoken

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse
from worker.tokens.usage import CLAUDE_CHARS_PER_TOKEN, count_tokens

_PRICES_JSON = (
    Path(__file__).resolve().parents[3]
    / "frontend"
    / "packages"
    / "core"
    / "src"
    / "standard-model-prices.json"
)


def _claude_35_sonnet_cache_entry() -> dict:
    """Production catalog row for claude-3-5-sonnet, shaped for get_model_price."""
    entry = next(
        e for e in json.loads(_PRICES_JSON.read_text()) if e["modelName"] == "claude-3-5-sonnet"
    )
    return {
        "model_name": entry["modelName"],
        "match_pattern": entry["matchPattern"],
        "regional_premium": entry.get("regionalPremium"),
        "prices": dict(entry["prices"]),
    }


class TestCountTokens:
    def test_openai_model(self):
        """OpenAI models use tiktoken."""
        tokens = count_tokens("Hello, world!", "gpt-4o")
        assert tokens > 0

    def test_claude_model(self):
        """Claude models use len(text) // 4 approximation."""
        text = "a" * 100
        tokens = count_tokens(text, "claude-3-5-sonnet")
        assert tokens == 100 // CLAUDE_CHARS_PER_TOKEN

    def test_anthropic_slash_prefix_uses_claude_estimator(self):
        text = "a" * 100
        assert count_tokens(text, "anthropic/claude-3-5-sonnet") == 100 // CLAUDE_CHARS_PER_TOKEN

    def test_bedrock_regional_prefix_uses_claude_estimator(self):
        text = "a" * 100
        assert count_tokens(text, "us.anthropic.claude-opus-4-5") == 100 // CLAUDE_CHARS_PER_TOKEN

    def test_mixed_case_claude_uses_claude_estimator(self):
        text = "a" * 100
        assert count_tokens(text, "Claude-3.5-Sonnet") == 100 // CLAUDE_CHARS_PER_TOKEN

    def test_claude_substring_in_middle_is_not_claude_estimator(self):
        text = "a" * 100
        claude_count = 100 // CLAUDE_CHARS_PER_TOKEN
        assert count_tokens(text, "my-cool-claude-bot") != claude_count

    def test_anthropic_substring_without_claude_prefix_is_not_claude_estimator(self):
        """A vendor id that merely contains 'anthropic' must not take the Claude path."""
        text = "a" * 100
        claude_count = 100 // CLAUDE_CHARS_PER_TOKEN
        assert count_tokens(text, "vendor-anthropic-helper") != claude_count

    def test_prefixed_and_bare_claude_ids_share_estimated_cost(self):
        """Same text → same tokens and cost whether the catalog id is bare or gateway-prefixed."""
        text_in = "x" * 59
        text_out = "y" * 8
        cache = [_claude_35_sonnet_cache_entry()]

        def run(model: str) -> dict:
            payload = make_otel_payload(
                [
                    make_span(
                        "aa" * 16,
                        "11" * 8,
                        name="ChatCompletion",
                        attributes=[
                            make_attr("openinference.span.kind", "LLM"),
                            make_attr("llm.model_name", model),
                            make_attr("input.value", text_in),
                            make_attr("output.value", text_out),
                        ],
                    ),
                ]
            )
            with patch("worker.tokens.pricing._load_cache", lambda: cache):
                _traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")
            (llm,) = spans
            return {
                "input_tokens": llm["input_tokens"],
                "output_tokens": llm["output_tokens"],
                "cost": llm["cost"],
            }

        bare = run("claude-3-5-sonnet")
        prefixed = run("anthropic/claude-3-5-sonnet")
        assert bare["input_tokens"] == len(text_in) // CLAUDE_CHARS_PER_TOKEN
        assert bare == prefixed

    def test_unknown_model_uses_fallback(self):
        """Unknown models fall back to cl100k_base encoding."""
        tokens = count_tokens("Hello, world!", "some-unknown-model")
        assert tokens > 0

    def test_empty_text_returns_zero(self):
        assert count_tokens("", "gpt-4o") == 0

    def test_none_text_returns_zero(self):
        assert count_tokens(None, "gpt-4o") == 0

    def test_special_token_text_is_counted_as_plain_text(self):
        """A prompt that mentions a tokenizer special token is still just text to count.

        tiktoken's encode() raises ValueError on "<|endoftext|>" by default.
        """
        for text, model, encoding in (
            ("What does <|endoftext|> mean?", "gpt-4o", tiktoken.encoding_for_model("gpt-4o")),
            ("<|endoftext|>", "some-unknown-model", tiktoken.get_encoding("cl100k_base")),
        ):
            assert count_tokens(text, model) == len(encoding.encode_ordinary(text))


def test_special_token_in_one_span_does_not_fail_the_batch():
    """The estimate runs while transforming a whole export, so a raise there drops every
    trace in the batch, not just the span that mentions the token."""
    payload = make_otel_payload(
        [
            make_span("aa" * 16, "11" * 8, name="unrelated"),
            make_span(
                "bb" * 16,
                "22" * 8,
                name="ChatCompletion",
                attributes=[
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", "gpt-4o"),
                    make_attr("input.value", "Explain <|endoftext|> in GPT tokenizers"),
                    make_attr("output.value", "It marks the end of a document."),
                ],
            ),
        ]
    )

    traces, spans = transform_otel_to_clickhouse(payload, project_id="proj-1")

    assert {t["trace_id"] for t in traces} == {"aa" * 16, "bb" * 16}
    (llm,) = [s for s in spans if s["name"] == "ChatCompletion"]
    encoding = tiktoken.encoding_for_model("gpt-4o")
    assert llm["input_tokens"] == len(
        encoding.encode_ordinary("Explain <|endoftext|> in GPT tokenizers")
    )
