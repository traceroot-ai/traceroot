"""Token counting for different model providers."""

import tiktoken

from .types import is_claude_model

# Approximate chars per token for Claude (~4 chars/token)
CLAUDE_CHARS_PER_TOKEN = 4


def _load_encoding(model: str) -> tiktoken.Encoding:
    """Return the tiktoken encoding for a model, or cl100k_base if tiktoken does not know it."""
    try:
        return tiktoken.encoding_for_model(model)
    except KeyError:
        return tiktoken.get_encoding("cl100k_base")


def count_tokens(text: str | None, model: str) -> int:
    """Count tokens in text for a given model.

    - OpenAI models: tiktoken (accurate)
    - Claude models: ~4 chars/token (approximate)
    - Unknown: fallback to cl100k_base
    """
    if not text:
        return 0

    if is_claude_model(model):
        return len(text) // CLAUDE_CHARS_PER_TOKEN

    # OpenAI or unknown - use tiktoken
    encoding = _load_encoding(model)

    return len(encoding.encode(text))
