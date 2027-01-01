"""Model type definitions and guards."""


def is_claude_model(model: str) -> bool:
    """Check if model is Anthropic Claude (including provider/region-prefixed IDs)."""
    base = model.lower().rsplit("/", 1)[-1]
    return (
        base.startswith("claude")
        or base.startswith("anthropic.claude")
        or ".anthropic.claude" in base
    )
