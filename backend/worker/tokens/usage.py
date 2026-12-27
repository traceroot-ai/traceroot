"""Token counting for different model providers."""

import tiktoken

from .types import is_claude_model

# Approximate chars per token for Claude (~4 chars/token)
CLAUDE_CHARS_PER_TOKEN = 4

# Approximate chars per token for text not counted with tiktoken
FALLBACK_CHARS_PER_TOKEN = 4

# Longest text given to tiktoken, whose memory use can reach about 48 bytes per character
MAX_TIKTOKEN_CHARS = 1_000_000


def count_tokens(text: str | None, model: str) -> int:
    """Count tokens in text for a given model.

    - OpenAI models: tiktoken (accurate)
    - Claude models: ~4 chars/token (approximate)
    - Unknown: fallback to cl100k_base
    - Very long text, or text tiktoken cannot encode: ~4 chars/token (approximate)
    """
    if not text:
        return 0

    if is_claude_model(model):
        return len(text) // CLAUDE_CHARS_PER_TOKEN

    if len(text) > MAX_TIKTOKEN_CHARS:
        return len(text) // FALLBACK_CHARS_PER_TOKEN

    # OpenAI or unknown - use tiktoken
    try:
        encoding = tiktoken.encoding_for_model(model)
    except KeyError:
        encoding = tiktoken.get_encoding("cl100k_base")

    try:
        # Span text is user content, so "<|endoftext|>" in a prompt is plain text here.
        # encode() raises on special tokens by default, which would fail the whole batch.
        return len(encoding.encode(text, disallowed_special=()))
    except ValueError:
        # It still raises on some text, such as a very long run of spaces.
        return len(text) // FALLBACK_CHARS_PER_TOKEN
