"""Unit tests for token counting."""

import tiktoken

from worker.tokens.usage import CLAUDE_CHARS_PER_TOKEN, FALLBACK_CHARS_PER_TOKEN, count_tokens


def _unreachable(*args, **kwargs):
    """Stand in for a tiktoken loader on a worker that cannot reach the download host."""
    raise ConnectionError("tokenizer host unreachable")


def _unknown_model(*args, **kwargs):
    """Stand in for tiktoken.encoding_for_model on a model it has no mapping for."""
    raise KeyError("no encoding for this model")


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


class TestEncodingUnavailable:
    """tiktoken downloads an encoding on first use. When that fails, count_tokens
    must estimate from text length instead of raising, because the error would
    leave the transform and fail the whole ingest batch."""

    def test_known_model_falls_back_to_length_estimate(self, monkeypatch):
        monkeypatch.setattr(tiktoken, "encoding_for_model", _unreachable)
        text = "a" * 100
        assert count_tokens(text, "gpt-4o") == 100 // FALLBACK_CHARS_PER_TOKEN

    def test_unknown_model_falls_back_to_length_estimate(self, monkeypatch):
        """The cl100k_base default is a download too, so it gets the same fallback."""
        monkeypatch.setattr(tiktoken, "encoding_for_model", _unknown_model)
        monkeypatch.setattr(tiktoken, "get_encoding", _unreachable)
        text = "a" * 100
        assert count_tokens(text, "some-unknown-model") == 100 // FALLBACK_CHARS_PER_TOKEN
