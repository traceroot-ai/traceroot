"""Unit tests for token counting."""

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse
from worker.tokens.usage import CLAUDE_CHARS_PER_TOKEN, count_tokens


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

    def test_unknown_model_uses_fallback(self):
        """Unknown models fall back to cl100k_base encoding."""
        tokens = count_tokens("Hello, world!", "some-unknown-model")
        assert tokens > 0

    def test_empty_text_returns_zero(self):
        assert count_tokens("", "gpt-4o") == 0

    def test_none_text_returns_zero(self):
        assert count_tokens(None, "gpt-4o") == 0

    def test_special_token_text_does_not_raise(self):
        """Literal special-token strings in untrusted trace text must not crash tiktoken."""
        text = "Explain <|endoftext|>, <|fim_prefix|>, and <|endofprompt|>."
        assert count_tokens(text, "gpt-4o") > 0
        assert count_tokens(text, "some-unknown-model") > 0

    def test_special_token_text_in_estimated_llm_span_does_not_crash(self):
        """OTLP estimation fallback must not raise ValueError on special-token strings."""
        payload = make_otel_payload(
            [
                make_span(
                    "0" * 31 + "1",
                    "0" * 15 + "1",
                    attributes=[
                        make_attr("openinference.span.kind", "LLM"),
                        make_attr("llm.model_name", "gpt-4o"),
                        make_attr("input.value", "Explain <|endoftext|> and <|fim_prefix|>."),
                        make_attr(
                            "output.value", "They are delimiter tokens like <|endofprompt|>."
                        ),
                    ],
                )
            ]
        )
        _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        assert len(spans) == 1
        assert spans[0]["input_tokens"] > 0
        assert spans[0]["output_tokens"] > 0
