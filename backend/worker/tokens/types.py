"""Model type definitions and guards."""


def is_claude_model(model: str) -> bool:
    """Check if model is Anthropic Claude, including provider-qualified IDs."""
    parts = model.casefold().replace(".", "/").split("/")
    return any(part.startswith("claude") for part in parts)
