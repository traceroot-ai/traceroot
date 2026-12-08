"""Token counting for different model providers."""

import tiktoken

from .types import is_claude_model

# Approximate chars per token for Claude (~4 chars/token)
CLAUDE_CHARS_PER_TOKEN = 4

# Approximate chars per token for text tiktoken cannot encode
FALLBACK_CHARS_PER_TOKEN = 4


def count_tokens(text: str | None, model: str) -> int:
    """Count tokens in text for a given model.

    - OpenAI models: tiktoken (accurate)
    - Claude models: ~4 chars/token (approximate)
    - Unknown: fallback to cl100k_base
    - Text tiktoken cannot encode: ~4 chars/token (approximate)
    """
    if not text:
        return 0

    if is_claude_model(model):
        return len(text) // CLAUDE_CHARS_PER_TOKEN

    # OpenAI or unknown - use tiktoken
    try:
        encoding = tiktoken.encoding_for_model(model)
    except KeyError:
        encoding = tiktoken.get_encoding("cl100k_base")

    try:
        return len(encoding.encode(text))
    except ValueError:
        # Span text is untrusted, and one span's estimate must not fail its whole ingest batch.
        return len(text) // FALLBACK_CHARS_PER_TOKEN
