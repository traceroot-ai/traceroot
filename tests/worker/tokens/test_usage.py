"""Unit tests for token counting."""

import time
from unittest.mock import MagicMock

import tiktoken

from worker.tokens import usage
from worker.tokens.usage import CLAUDE_CHARS_PER_TOKEN, FALLBACK_CHARS_PER_TOKEN, count_tokens


def _unreachable(*args, **kwargs):
    """Stand in for a tiktoken loader on a worker that cannot reach the download host."""
    raise ConnectionError("tokenizer host unreachable")


def _unknown_model(*args, **kwargs):
    """Stand in for tiktoken.encoding_for_model on a model it has no mapping for."""
    raise KeyError("no encoding for this model")


class _CharEncoding:
    """Stand in for a loaded encoding: one token per character."""

    def encode(self, text: str) -> list[str]:
        return list(text)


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

    def test_failed_load_is_not_retried_inside_the_window(self, monkeypatch):
        """tiktoken's download has no timeout, so a second attempt on the next span
        could block ingestion for as long as the first one did."""
        loader = MagicMock(side_effect=ConnectionError("tokenizer host unreachable"))
        monkeypatch.setattr(tiktoken, "encoding_for_model", loader)

        count_tokens("a" * 100, "gpt-4o")
        count_tokens("a" * 100, "gpt-4o")

        assert loader.call_count == 1

    def test_load_is_retried_once_the_window_has_passed(self, monkeypatch):
        """The fallback is temporary: exact counts come back with the network."""
        text = "a" * 100
        monkeypatch.setattr(tiktoken, "encoding_for_model", _unreachable)
        assert count_tokens(text, "gpt-4o") == 100 // FALLBACK_CHARS_PER_TOKEN
        assert usage._encoding_retry_at > time.monotonic()

        # Move the deadline into the past instead of sleeping through the window.
        monkeypatch.setattr(usage, "_encoding_retry_at", time.monotonic() - 1)
        monkeypatch.setattr(tiktoken, "encoding_for_model", lambda model: _CharEncoding())

        assert count_tokens(text, "gpt-4o") == 100
