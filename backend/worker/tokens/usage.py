"""Token counting for different model providers.

Counts here are estimates for spans that report no usage, computed while a whole
batch is transformed. They must never raise: one span whose text can't be counted
would otherwise fail every trace in its batch. Whenever tiktoken can't give an
answer, the count falls back to the text's length.
"""

import logging
import threading
import time

import tiktoken

from .types import is_claude_model

logger = logging.getLogger(__name__)

# Approximate chars per token for Claude (~4 chars/token)
CLAUDE_CHARS_PER_TOKEN = 4

# Approximate chars per token when tiktoken can't count the text.
FALLBACK_CHARS_PER_TOKEN = 4

# Longer text is estimated from its length without tiktoken. tiktoken's time grows
# with the text and its regex fails outright on some long input (a run of a million
# spaces), while the count is only an estimate either way.
MAX_TOKENIZED_CHARS = 100_000

# Encoding for unknown models.
DEFAULT_ENCODING = "cl100k_base"

# How long to fall back to length estimates after an encoding failed to load
# (tiktoken downloads it on first use), before trying to load it again.
ENCODING_RETRY_SECONDS = 300.0

_failed_encodings: dict[str, float] = {}  # encoding name -> monotonic time of failure
_failed_encodings_lock = threading.Lock()


def _estimate_from_length(text: str) -> int:
    """Approximate token count of non-empty text: at least 1, as tiktoken would give."""
    return max(1, len(text) // FALLBACK_CHARS_PER_TOKEN)


def encoding_name_for_model(model: str) -> str:
    """Name of the tiktoken encoding to count ``model``'s text with.

    Uses tiktoken's own table, which only looks the name up and never downloads.
    GPT-5 models it doesn't know by name (``gpt-5.1``, ``gpt-5.2-mini``, ...) use
    ``o200k_base`` like ``gpt-5``; any other unknown model uses ``cl100k_base``.
    """
    try:
        return tiktoken.encoding_name_for_model(model)
    except KeyError:
        if model.startswith("gpt-5"):
            return "o200k_base"
        return DEFAULT_ENCODING


def _get_encoding(name: str) -> tiktoken.Encoding | None:
    """Load an encoding, or return None if it can't be loaded right now.

    tiktoken caches an encoding once loaded, but its first load may download the
    encoding file. Where the download host can't be reached, every load would try
    again, so a failure is remembered for ``ENCODING_RETRY_SECONDS``.
    """
    with _failed_encodings_lock:
        failed_at = _failed_encodings.get(name)
        if failed_at is not None:
            if time.monotonic() - failed_at < ENCODING_RETRY_SECONDS:
                return None
            del _failed_encodings[name]
    try:
        return tiktoken.get_encoding(name)
    except Exception:
        with _failed_encodings_lock:
            _failed_encodings[name] = time.monotonic()
        logger.warning(
            "Could not load tiktoken encoding %s; estimating token counts from text"
            " length for the next %d seconds",
            name,
            ENCODING_RETRY_SECONDS,
            exc_info=True,
        )
        return None


def count_tokens(text: str | None, model: str) -> int:
    """Count tokens in text for a given model. Never raises.

    - OpenAI models: tiktoken (accurate)
    - Claude models: ~4 chars/token (approximate)
    - Unknown: fallback to cl100k_base
    - Text over ``MAX_TOKENIZED_CHARS``, text tiktoken fails on, or an encoding that
      can't be loaded: ~4 chars/token (approximate)
    """
    if not text:
        return 0

    if is_claude_model(model):
        return len(text) // CLAUDE_CHARS_PER_TOKEN

    if len(text) > MAX_TOKENIZED_CHARS:
        return _estimate_from_length(text)

    # OpenAI or unknown - use tiktoken
    encoding = _get_encoding(encoding_name_for_model(model))
    if encoding is None:
        return _estimate_from_length(text)

    # Span text is user content, so "<|endoftext|>" in a prompt is plain text here.
    # encode() raises on special tokens by default, which would fail the whole batch.
    try:
        return len(encoding.encode(text, disallowed_special=()))
    except Exception:
        logger.warning(
            "tiktoken could not count %d characters for model %s; estimating from length",
            len(text),
            model,
            exc_info=True,
        )
        return _estimate_from_length(text)
