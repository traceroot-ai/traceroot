"""Model type definitions and guards."""

# Keep in sync with pricing._REGIONAL_PREFIXES. Include ``global`` because Claude
# catalog match_patterns accept Bedrock ``global.anthropic.claude-…`` ids even
# though global profiles use the base (non-premium) rate.
_CLAUDE_ID_REGION_PREFIXES = ("global", "us", "eu", "apac", "jp", "au", "in", "ca")


def is_claude_model(model: str) -> bool:
    """Return True when ``model`` should use the Claude char/4 token estimator.

    The price catalog matches Claude ids case-insensitively and allows the same
    gateway / Bedrock prefixes before a ``claude…`` id: ``anthropic/``,
    ``anthropic.``, and ``{region}.anthropic.`` (see ``standard-model-prices.json``
    Claude ``matchPattern`` rows and ``pricing._REGIONAL_PREFIXES``). The
    estimator must follow that rule so estimated tokens and list-price stay
    consistent. A substring match is rejected: names that merely contain
    ``claude`` or ``anthropic`` elsewhere must not take this path.
    """
    name = model.casefold().strip()
    if name.startswith("anthropic/"):
        name = name.removeprefix("anthropic/")
    else:
        stripped = False
        for region in _CLAUDE_ID_REGION_PREFIXES:
            prefix = f"{region}.anthropic."
            if name.startswith(prefix):
                name = name[len(prefix) :]
                stripped = True
                break
        if not stripped and name.startswith("anthropic."):
            name = name.removeprefix("anthropic.")
    return name.startswith("claude")
