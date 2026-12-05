"""Token counting for different model providers."""

import logging

import tiktoken

from .types import is_claude_model

logger = logging.getLogger(__name__)

# Approximate chars per token for Claude (~4 chars/token)
CLAUDE_CHARS_PER_TOKEN = 4

# Approximate chars per token when tiktoken cannot load an encoding
FALLBACK_CHARS_PER_TOKEN = 4


def _load_encoding(model: str) -> tiktoken.Encoding | None:
    """Return the tiktoken encoding for a model, or None if it cannot be loaded.

    A model tiktoken does not know gets cl100k_base. tiktoken downloads an encoding's
    vocabulary the first time it is used, so a worker that cannot reach that host gets
    an error here. It must not propagate: one LLM span without reported token counts
    would otherwise fail the whole ingest batch it arrived in.
    """
    try:
        try:
            return tiktoken.encoding_for_model(model)
        except KeyError:
            return tiktoken.get_encoding("cl100k_base")
    except Exception as exc:
        logger.warning(
            "Failed to load a tiktoken encoding. Estimating tokens from text length. Error: %s",
            exc,
        )
        return None


def count_tokens(text: str | None, model: str) -> int:
    """Count tokens in text for a given model.

    - OpenAI models: tiktoken (accurate)
    - Claude models: ~4 chars/token (approximate)
    - Unknown: fallback to cl100k_base
    - tiktoken encoding unavailable: ~4 chars/token (approximate)
    """
    if not text:
        return 0

    if is_claude_model(model):
        return len(text) // CLAUDE_CHARS_PER_TOKEN

    # OpenAI or unknown - use tiktoken
    encoding = _load_encoding(model)
    if encoding is None:
        return len(text) // FALLBACK_CHARS_PER_TOKEN

    return len(encoding.encode(text))
