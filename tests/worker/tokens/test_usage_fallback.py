"""Token estimation never fails a batch (#3608, #3712).

Every test here runs offline: tiktoken's encoding files are replaced by an
``Encoding`` built from the real ``o200k_base`` split pattern and single-byte
ranks, so the regex tiktoken runs, and the error it raises, are the real ones.
"""

from unittest.mock import MagicMock, patch

import pytest
import requests
import tiktoken
import tiktoken_ext.openai_public as openai_public

import worker.tokens.usage as usage
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse
from worker.tokens.usage import (
    FALLBACK_CHARS_PER_TOKEN,
    MAX_TOKENIZED_CHARS,
    count_tokens,
    encoding_name_for_model,
)


def _offline_o200k() -> tiktoken.Encoding:
    # The constructor loads the ranks before it returns the pattern; skip the download.
    with patch.object(openai_public, "load_tiktoken_bpe", return_value={}):
        pat_str = openai_public.o200k_base()["pat_str"]
    return tiktoken.Encoding(
        name="offline-o200k-pattern",
        pat_str=pat_str,
        mergeable_ranks={bytes([i]): i for i in range(256)},
        special_tokens={openai_public.ENDOFTEXT: 256},
    )


OFFLINE_ENCODING = _offline_o200k()


@pytest.fixture(autouse=True)
def _no_remembered_failures(monkeypatch):
    monkeypatch.setattr(usage, "_failed_encodings", {})


@pytest.fixture()
def offline(monkeypatch):
    """tiktoken loads every encoding as the offline one, recording the names asked for."""
    loads = MagicMock(side_effect=lambda name: OFFLINE_ENCODING)
    monkeypatch.setattr(usage.tiktoken, "get_encoding", loads)
    return loads


@pytest.fixture()
def unreachable(monkeypatch):
    """tiktoken's download host can't be reached, as on a worker with restricted egress."""
    loads = MagicMock(
        side_effect=requests.exceptions.ProxyError("openaipublic.blob.core.windows.net")
    )
    monkeypatch.setattr(usage.tiktoken, "get_encoding", loads)
    return loads


class TestEncodingForModel:
    @pytest.mark.parametrize(
        ("model", "encoding"),
        [
            ("gpt-5", "o200k_base"),
            ("gpt-5-mini", "o200k_base"),
            ("gpt-5.1", "o200k_base"),
            ("gpt-5.1-codex", "o200k_base"),
            ("gpt-5.2-mini", "o200k_base"),
            ("gpt-4o", "o200k_base"),
            ("gpt-4", "cl100k_base"),
            ("gpt-3.5-turbo", "cl100k_base"),
            ("some-unknown-model", "cl100k_base"),
        ],
    )
    def test_encoding_name(self, model, encoding):
        assert encoding_name_for_model(model) == encoding

    def test_gpt_5_1_is_counted_with_o200k(self, offline):
        count_tokens("hello", "gpt-5.1")
        offline.assert_called_once_with("o200k_base")


class TestCountedWithTiktoken:
    def test_ordinary_text(self, offline):
        text = "Hello, world! How are you today?"
        assert count_tokens(text, "gpt-4o") == len(OFFLINE_ENCODING.encode_ordinary(text))

    def test_text_at_the_limit(self, offline):
        text = "a" * MAX_TOKENIZED_CHARS
        assert count_tokens(text, "gpt-4o") == len(OFFLINE_ENCODING.encode_ordinary(text))
        offline.assert_called_once()


class TestEstimatedFromLength:
    def test_text_over_the_limit_skips_tiktoken(self, offline):
        text = "a" * (MAX_TOKENIZED_CHARS + 1)
        assert count_tokens(text, "gpt-4o") == len(text) // FALLBACK_CHARS_PER_TOKEN
        offline.assert_not_called()

    def test_text_tiktoken_cannot_encode(self, offline, monkeypatch):
        """A million spaces exceeds the regex's stack in tiktoken itself."""
        text = " " * 1_000_000
        with pytest.raises(ValueError, match="Regex error"):
            OFFLINE_ENCODING.encode(text, disallowed_special=())
        # Past the length limit the text wouldn't reach tiktoken; lift it to reach the error.
        monkeypatch.setattr(usage, "MAX_TOKENIZED_CHARS", 2_000_000)

        assert count_tokens(text, "gpt-4o") == len(text) // FALLBACK_CHARS_PER_TOKEN

    def test_encoding_that_cannot_be_loaded(self, unreachable):
        assert count_tokens("x" * 40, "gpt-4o") == 10

    @pytest.mark.parametrize("text", ["4", "Hi", "yes"])
    def test_short_text_is_at_least_one_token(self, unreachable, text):
        """tiktoken counts any non-empty text as at least one token; so does the estimate."""
        assert count_tokens(text, "gpt-4o") == 1

    def test_failed_load_is_not_retried_at_once(self, unreachable, monkeypatch):
        now = [1000.0]
        monkeypatch.setattr(usage.time, "monotonic", lambda: now[0])

        for _ in range(3):
            assert count_tokens("x" * 40, "gpt-4o") == 10
        assert unreachable.call_count == 1

        now[0] += usage.ENCODING_RETRY_SECONDS
        count_tokens("x" * 40, "gpt-4o")
        assert unreachable.call_count == 2

    def test_other_encodings_are_still_tried(self, monkeypatch):
        def load(name):
            if name == "o200k_base":
                raise OSError("unreachable")
            return OFFLINE_ENCODING

        monkeypatch.setattr(usage.tiktoken, "get_encoding", load)
        assert count_tokens("x" * 40, "gpt-4o") == 10
        assert count_tokens("hello", "gpt-4") == len(OFFLINE_ENCODING.encode_ordinary("hello"))


def _batch(input_text: str) -> dict:
    return make_otel_payload(
        [
            make_span("aa" * 16, "11" * 8, name="unrelated"),
            make_span(
                "bb" * 16,
                "22" * 8,
                name="chat",
                attributes=[
                    make_attr("openinference.span.kind", "LLM"),
                    make_attr("llm.model_name", "gpt-4o"),
                    make_attr("input.value", input_text),
                    make_attr("output.value", "4"),
                ],
            ),
        ]
    )


class TestBatchIsStored:
    def test_when_the_encoding_cannot_be_downloaded(self, unreachable):
        traces, spans = transform_otel_to_clickhouse(_batch("x" * 40), project_id="p1")

        assert {t["trace_id"] for t in traces} == {"aa" * 16, "bb" * 16}
        (llm,) = [s for s in spans if s["name"] == "chat"]
        assert llm["input_tokens"] == 10

    def test_when_tiktoken_cannot_encode_the_text(self, offline):
        text = " " * 1_000_000
        traces, spans = transform_otel_to_clickhouse(_batch(text), project_id="p1")

        assert {t["trace_id"] for t in traces} == {"aa" * 16, "bb" * 16}
        (llm,) = [s for s in spans if s["name"] == "chat"]
        assert llm["input_tokens"] == len(text) // FALLBACK_CHARS_PER_TOKEN
