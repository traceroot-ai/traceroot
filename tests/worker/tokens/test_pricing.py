"""Unit tests for model pricing and cost calculation."""

import json
import re
from pathlib import Path
from unittest.mock import patch

import pytest

from worker.tokens.pricing import (
    _REGIONAL_PREFIXES,
    calculate_cost,
    get_model_price,
)

MATCHED_MODEL_NAME = "__matched_model_name"

PRICES_JSON = (
    Path(__file__).resolve().parents[3]
    / "frontend"
    / "packages"
    / "core"
    / "src"
    / "standard-model-prices.json"
)

# Mock data matching the standard-model-prices.json (prices in USD per token)
MOCK_CACHE = [
    {
        "model_name": "gpt-4o",
        "match_pattern": "(?i)^(openai\\/)?(gpt-4o)(-[\\d-]+)?$",
        "prices": {"input": 0.0000025, "output": 0.00001},
    },
    {
        "model_name": "claude-3-5-sonnet",
        "match_pattern": "(?i)^(anthropic\\/)?(claude-3-5-sonnet)(-[\\d-]+)?$",
        "prices": {"input": 0.000003, "output": 0.000015},
    },
]


def _mock_load_cache():
    return MOCK_CACHE


def _standard_price_entries() -> list[dict]:
    return json.loads(PRICES_JSON.read_text())


def _cache_entry(entry: dict) -> dict:
    long = entry.get("longContext") or {}
    item = {
        "model_name": entry["modelName"],
        "match_pattern": entry["matchPattern"],
        "regional_premium": entry.get("regionalPremium"),
        "prices": {
            **entry["prices"],
            MATCHED_MODEL_NAME: entry["modelName"],
        },
    }
    threshold = long.get("thresholdTokens")
    if threshold is not None:
        item["long_context"] = {
            "threshold": threshold,
            "prices": {
                key: value for key, value in long.get("prices", {}).items() if value is not None
            },
        }
    return item


@pytest.fixture(scope="module")
def real_cache() -> list[dict]:
    """Build a pricing cache from the production standard-model-prices.json."""
    return [_cache_entry(entry) for entry in _standard_price_entries()]


CODEX_MODEL_PRICES = [
    ("gpt-5-codex", 0.00000125, 0.00001, 0.000000125),
    ("gpt-5.1-codex", 0.00000125, 0.00001, 0.000000125),
    ("gpt-5.1-codex-max", 0.00000125, 0.00001, 0.000000125),
    ("gpt-5.1-codex-mini", 0.00000025, 0.000002, 0.000000025),
    ("gpt-5.2-codex", 0.00000175, 0.000014, 0.000000175),
    ("gpt-5.3-codex", 0.00000175, 0.000014, 0.000000175),
]

CODEX_MODEL_CASES = [
    alias
    for model_name, *_ in CODEX_MODEL_PRICES
    for alias in (
        (model_name, model_name),
        (f"openai/{model_name}", model_name),
        (f"{model_name}-2026-01-01", model_name),
    )
]

OPENAI_MODEL_CASES = [
    ("gpt-5.6-sol", "gpt-5.6-sol"),
    ("gpt-5-6", "gpt-5.6-sol"),
    ("openai/gpt-5.6-sol", "gpt-5.6-sol"),
    ("azure/gpt-5.6-sol", "gpt-5.6-sol"),
    ("global.openai.gpt-5.6-sol", "gpt-5.6-sol"),
    ("us.openai.gpt-5.6-sol", "gpt-5.6-sol"),
    ("gpt-5.6-sol-2026-07-09", "gpt-5.6-sol"),
    # gpt-5.6 is the provider-documented alias for gpt-5.6-sol.
    ("gpt-5.6", "gpt-5.6-sol"),
    ("gpt-5.6-terra", "gpt-5.6-terra"),
    ("openai/gpt-5.6-terra", "gpt-5.6-terra"),
    ("azure/gpt-5.6-terra", "gpt-5.6-terra"),
    ("global.openai.gpt-5.6-terra", "gpt-5.6-terra"),
    ("us.openai.gpt-5.6-terra", "gpt-5.6-terra"),
    ("in.openai.gpt-5.6-terra", "gpt-5.6-terra"),
    ("gpt-6.1-terra", "gpt-6.1-terra"),
    ("openai/gpt-6.1-terra", "gpt-6.1-terra"),
    ("azure/gpt-6.1-terra", "gpt-6.1-terra"),
    ("global.openai.gpt-6.1-terra", "gpt-6.1-terra"),
    ("us.openai.gpt-6.1-terra", "gpt-6.1-terra"),
    ("gpt-6-1-terra", "gpt-6.1-terra"),
    ("gpt-6.1-terra-2026-11-01", "gpt-6.1-terra"),
    ("gpt-6.1-terra-healthcare", "gpt-6.1-terra-healthcare"),
    ("openai/gpt-6.1-terra-healthcare", "gpt-6.1-terra-healthcare"),
    ("azure/gpt-6.1-terra-healthcare", "gpt-6.1-terra-healthcare"),
    ("gpt-6-1-terra-healthcare", "gpt-6.1-terra-healthcare"),
    ("gpt-5.6-luna", "gpt-5.6-luna"),
    ("openai/gpt-5.6-luna", "gpt-5.6-luna"),
    ("azure/gpt-5.6-luna", "gpt-5.6-luna"),
    ("global.openai.gpt-5.6-luna", "gpt-5.6-luna"),
    ("us.openai.gpt-5.6-luna", "gpt-5.6-luna"),
    ("in.openai.gpt-5.6-luna", "gpt-5.6-luna"),
    ("gpt-5.6-cyber", "gpt-5.6-cyber"),
    ("openai/gpt-5.6-cyber", "gpt-5.6-cyber"),
    ("azure/gpt-5.6-cyber", "gpt-5.6-cyber"),
    ("global.openai.gpt-5.6-cyber", "gpt-5.6-cyber"),
    ("us.openai.gpt-5.6-cyber", "gpt-5.6-cyber"),
    ("gpt-6-cyber", "gpt-6-cyber"),
    ("openai/gpt-6-cyber", "gpt-6-cyber"),
    ("azure/gpt-6-cyber", "gpt-6-cyber"),
    ("global.openai.gpt-6-cyber", "gpt-6-cyber"),
    ("us.openai.gpt-6-cyber", "gpt-6-cyber"),
    ("gpt-6.2-cyber", "gpt-6.2-cyber"),
    ("openai/gpt-6.2-cyber", "gpt-6.2-cyber"),
    ("azure/gpt-6.2-cyber", "gpt-6.2-cyber"),
    ("global.openai.gpt-6.2-cyber", "gpt-6.2-cyber"),
    ("us.openai.gpt-6.2-cyber", "gpt-6.2-cyber"),
    ("gpt-6-2-cyber", "gpt-6.2-cyber"),
    ("gpt-6-astra", "gpt-6-astra"),
    ("openai/gpt-6-astra", "gpt-6-astra"),
    ("azure/gpt-6-astra", "gpt-6-astra"),
    ("global.openai.gpt-6-astra", "gpt-6-astra"),
    ("us.openai.gpt-6-astra", "gpt-6-astra"),
    ("gpt-6-astra-2026-07-09", "gpt-6-astra"),
    ("gpt-6-rosalind", "gpt-6-rosalind"),
    ("openai/gpt-6-rosalind", "gpt-6-rosalind"),
    ("azure/gpt-6-rosalind", "gpt-6-rosalind"),
    ("gpt-rosalind-research", "gpt-rosalind-research"),
    ("openai/gpt-rosalind-research", "gpt-rosalind-research"),
    ("azure/gpt-rosalind-research", "gpt-rosalind-research"),
    ("gpt-rosalind-discovery", "gpt-rosalind-discovery"),
    ("openai/gpt-rosalind-discovery", "gpt-rosalind-discovery"),
    ("azure/gpt-rosalind-discovery", "gpt-rosalind-discovery"),
    ("gpt-6-astra-law", "gpt-6-astra-law"),
    ("openai/gpt-6-astra-law", "gpt-6-astra-law"),
    ("azure/gpt-6-astra-law", "gpt-6-astra-law"),
    ("gpt-6-astra-healthcare", "gpt-6-astra-healthcare"),
    ("openai/gpt-6-astra-healthcare", "gpt-6-astra-healthcare"),
    ("azure/gpt-6-astra-healthcare", "gpt-6-astra-healthcare"),
    ("gpt-6.3-astra", "gpt-6.3-astra"),
    ("openai/gpt-6.3-astra", "gpt-6.3-astra"),
    ("azure/gpt-6.3-astra", "gpt-6.3-astra"),
    ("global.openai.gpt-6.3-astra", "gpt-6.3-astra"),
    ("us.openai.gpt-6.3-astra", "gpt-6.3-astra"),
    ("gpt-6-3-astra", "gpt-6.3-astra"),
    ("gpt-6.3-astra-2026-12-01", "gpt-6.3-astra"),
    ("gpt-6.2-astra", "gpt-6.2-astra"),
    ("openai/gpt-6.2-astra", "gpt-6.2-astra"),
    ("azure/gpt-6.2-astra", "gpt-6.2-astra"),
    ("global.openai.gpt-6.2-astra", "gpt-6.2-astra"),
    ("us.openai.gpt-6.2-astra", "gpt-6.2-astra"),
    ("gpt-6-2-astra", "gpt-6.2-astra"),
    ("gpt-6.2-astra-2026-11-01", "gpt-6.2-astra"),
    ("gpt-6.2-astra-law", "gpt-6.2-astra-law"),
    ("openai/gpt-6.2-astra-law", "gpt-6.2-astra-law"),
    ("azure/gpt-6.2-astra-law", "gpt-6.2-astra-law"),
    ("gpt-6-2-astra-law", "gpt-6.2-astra-law"),
    ("gpt-6.3-astra-law", "gpt-6.3-astra-law"),
    ("openai/gpt-6.3-astra-law", "gpt-6.3-astra-law"),
    ("azure/gpt-6.3-astra-law", "gpt-6.3-astra-law"),
    ("gpt-6-3-astra-law", "gpt-6.3-astra-law"),
    ("gpt-6.2-astra-healthcare", "gpt-6.2-astra-healthcare"),
    ("openai/gpt-6.2-astra-healthcare", "gpt-6.2-astra-healthcare"),
    ("azure/gpt-6.2-astra-healthcare", "gpt-6.2-astra-healthcare"),
    ("gpt-6-2-astra-healthcare", "gpt-6.2-astra-healthcare"),
    ("gpt-6.3-astra-healthcare", "gpt-6.3-astra-healthcare"),
    ("openai/gpt-6.3-astra-healthcare", "gpt-6.3-astra-healthcare"),
    ("azure/gpt-6.3-astra-healthcare", "gpt-6.3-astra-healthcare"),
    ("gpt-6-3-astra-healthcare", "gpt-6.3-astra-healthcare"),
    ("gpt-6.1-sol", "gpt-6.1-sol"),
    ("openai/gpt-6.1-sol", "gpt-6.1-sol"),
    ("azure/gpt-6.1-sol", "gpt-6.1-sol"),
    ("global.openai.gpt-6.1-sol", "gpt-6.1-sol"),
    ("us.openai.gpt-6.1-sol", "gpt-6.1-sol"),
    ("gpt-6.1-sol-2026-09-29", "gpt-6.1-sol"),
    ("gpt-6.1-sol-healthcare", "gpt-6.1-sol-healthcare"),
    ("openai/gpt-6.1-sol-healthcare", "gpt-6.1-sol-healthcare"),
    ("azure/gpt-6.1-sol-healthcare", "gpt-6.1-sol-healthcare"),
    ("gpt-6-1-sol-healthcare", "gpt-6.1-sol-healthcare"),
    ("gpt-6.2-sol", "gpt-6.2-sol"),
    ("openai/gpt-6.2-sol", "gpt-6.2-sol"),
    ("azure/gpt-6.2-sol", "gpt-6.2-sol"),
    ("global.openai.gpt-6.2-sol", "gpt-6.2-sol"),
    ("us.openai.gpt-6.2-sol", "gpt-6.2-sol"),
    ("gpt-6-2-sol", "gpt-6.2-sol"),
    ("gpt-6.2-sol-2026-11-01", "gpt-6.2-sol"),
    ("gpt-6.2-sol-healthcare", "gpt-6.2-sol-healthcare"),
    ("openai/gpt-6.2-sol-healthcare", "gpt-6.2-sol-healthcare"),
    ("azure/gpt-6.2-sol-healthcare", "gpt-6.2-sol-healthcare"),
    ("gpt-6-2-sol-healthcare", "gpt-6.2-sol-healthcare"),
    ("gpt-6-sol", "gpt-6-sol"),
    ("openai/gpt-6-sol", "gpt-6-sol"),
    ("azure/gpt-6-sol", "gpt-6-sol"),
    ("global.openai.gpt-6-sol", "gpt-6-sol"),
    ("us.openai.gpt-6-sol", "gpt-6-sol"),
    ("gpt-6-sol-2026-09-22", "gpt-6-sol"),
    ("gpt-6-luna", "gpt-6-luna"),
    ("openai/gpt-6-luna", "gpt-6-luna"),
    ("azure/gpt-6-luna", "gpt-6-luna"),
    ("global.openai.gpt-6-luna", "gpt-6-luna"),
    ("us.openai.gpt-6-luna", "gpt-6-luna"),
    ("gpt-6-luna-2026-09-22", "gpt-6-luna"),
    ("gpt-6-luna-healthcare", "gpt-6-luna-healthcare"),
    ("openai/gpt-6-luna-healthcare", "gpt-6-luna-healthcare"),
    ("azure/gpt-6-luna-healthcare", "gpt-6-luna-healthcare"),
    ("gpt-5.5", "gpt-5.5"),
    ("us.openai.gpt-5.5", "gpt-5.5"),
    ("openai/gpt-5.5", "gpt-5.5"),
    ("azure/gpt-5.5", "gpt-5.5"),
    ("gpt-5.5-2026-03-15", "gpt-5.5"),
    ("gpt-5.5-pro", "gpt-5.5-pro"),
    ("azure/gpt-5.5-pro", "gpt-5.5-pro"),
    ("gpt-5.5-cyber-preview", "gpt-5.5-cyber-preview"),
    ("openai/gpt-5.5-cyber-preview", "gpt-5.5-cyber-preview"),
    ("azure/gpt-5.5-cyber-preview", "gpt-5.5-cyber-preview"),
    ("gpt-5-5-cyber-preview", "gpt-5.5-cyber-preview"),
    ("gpt-5.4", "gpt-5.4"),
    ("us.openai.gpt-5.4", "gpt-5.4"),
    ("gpt-5-4", "gpt-5.4"),
    ("gpt-5-5", "gpt-5.5"),
    ("gpt-5.4-mini", "gpt-5.4-mini"),
    ("gpt-5.4-nano", "gpt-5.4-nano"),
    ("gpt-5.4-pro", "gpt-5.4-pro"),
    ("gpt-5.2", "gpt-5.2"),
    ("gpt-5-2", "gpt-5.2"),
    ("gpt-5.2-pro", "gpt-5.2-pro"),
    ("gpt-5.1", "gpt-5.1"),
    ("gpt-5-1", "gpt-5.1"),
    ("gpt-5", "gpt-5"),
    ("gpt-5-2025-08-07", "gpt-5"),
    ("gpt-5-search-api", "gpt-5-search-api"),
    ("openai/gpt-5-search-api", "gpt-5-search-api"),
    ("gpt-5-search-api-2025-10-14", "gpt-5-search-api"),
    *CODEX_MODEL_CASES,
    ("gpt-5-mini", "gpt-5-mini"),
    ("gpt-5-nano", "gpt-5-nano"),
    ("gpt-5-pro", "gpt-5-pro"),
    ("gpt-4.1", "gpt-4.1"),
    ("gpt-4-1", "gpt-4.1"),
    ("openai/gpt-4-1", "gpt-4.1"),
    ("gpt-4-1-2025-04-14", "gpt-4.1"),
    ("gpt-4.1-mini", "gpt-4.1-mini"),
    ("gpt-4.1-nano", "gpt-4.1-nano"),
    ("gpt-4o", "gpt-4o"),
    ("openai/gpt-4o", "gpt-4o"),
    ("gpt-4o-2024-05-13", "gpt-4o-2024-05-13"),
    ("gpt-4o-mini", "gpt-4o-mini"),
    ("o1", "o1"),
    ("o1-pro", "o1-pro"),
    ("o3-pro", "o3-pro"),
    ("o3", "o3"),
    ("o4-mini", "o4-mini"),
    ("o3-mini", "o3-mini"),
    ("o1-mini", "o1-mini"),
    ("gpt-4-turbo-2024-04-09", "gpt-4-turbo"),
    ("gpt-4-0125-preview", "gpt-4-0125-preview"),
    ("gpt-4-1106-preview", "gpt-4-1106-preview"),
    ("gpt-4-1106-vision-preview", "gpt-4-1106-vision-preview"),
    ("gpt-4-0613", "gpt-4"),
    ("gpt-4-0314", "gpt-4"),
    ("gpt-4-32k", "gpt-4-32k"),
    ("gpt-3.5-turbo", "gpt-3.5-turbo"),
    ("gpt-3.5-turbo-0125", "gpt-3.5-turbo"),
    ("gpt-3.5-turbo-1106", "gpt-3.5-turbo-1106"),
    ("gpt-3.5-turbo-0613", "gpt-3.5-turbo-0613"),
    ("gpt-3.5-0301", "gpt-3.5-0301"),
    ("gpt-3.5-turbo-instruct", "gpt-3.5-turbo-instruct"),
    ("gpt-3.5-turbo-instruct-0914", "gpt-3.5-turbo-instruct"),
    ("gpt-3.5-turbo-16k-0613", "gpt-3.5-turbo-16k-0613"),
    ("davinci-002", "davinci-002"),
    ("babbage-002", "babbage-002"),
]

# (pattern owner, id it must not absorb): gpt-4.1 spelled with a dash is its own model.
GPT_4_NON_MATCHES = [
    ("gpt-4", "gpt-4-1"),
    ("gpt-4", "openai/gpt-4-1"),
]

GLM_MODEL_CASES = [
    ("glm-5.4", "glm-5.4"),
    ("glm-5-4", "glm-5.4"),
    ("zai/glm-5.4", "glm-5.4"),
    ("z-ai/glm-5.4", "glm-5.4"),
    ("glm-5.3", "glm-5.3"),
    ("glm-5-3", "glm-5.3"),
    ("zai/glm-5.3", "glm-5.3"),
    ("glm-5.3-flash", "glm-5.3-flash"),
    ("glm-5-3-flash", "glm-5.3-flash"),
    ("zai/glm-5.3-flash", "glm-5.3-flash"),
    ("glm-5.3-flashx", "glm-5.3-flashx"),
    ("glm-5-3-flashx", "glm-5.3-flashx"),
    ("zai/glm-5.3-flashx", "glm-5.3-flashx"),
    ("z-ai/glm-5.3-flashx", "glm-5.3-flashx"),
    ("glm-5.3-flashx-legal", "glm-5.3-flashx-legal"),
    ("glm-5-3-flashx-legal", "glm-5.3-flashx-legal"),
    ("zai/glm-5.3-flashx-legal", "glm-5.3-flashx-legal"),
    ("z-ai/glm-5.3-flashx-legal", "glm-5.3-flashx-legal"),
    ("glm-5.2", "glm-5.2"),
    ("glm-5-2", "glm-5.2"),
    ("zai/glm-5.2", "glm-5.2"),
    ("glm-5.1", "glm-5.1"),
    ("glm-5-1", "glm-5.1"),
    ("zai/glm-5.1", "glm-5.1"),
    ("z-ai/glm-5.1", "glm-5.1"),
    ("glm-5", "glm-5"),
    ("zai/glm-5", "glm-5"),
    ("z-ai/glm-5", "glm-5"),
    ("glm-5-turbo", "glm-5-turbo"),
    ("zai/glm-5-turbo", "glm-5-turbo"),
    ("z-ai/glm-5-turbo", "glm-5-turbo"),
    ("glm-4.7", "glm-4.7"),
    ("zai/glm-4.7", "glm-4.7"),
    ("z-ai/glm-4.7", "glm-4.7"),
    ("zai.glm-4.7", "glm-4.7"),
    ("glm-4.7-flashx", "glm-4.7-flashx"),
    ("zai/glm-4.7-flashx", "glm-4.7-flashx"),
    ("glm-4.7-flash", "glm-4.7-flash"),
    ("zai/glm-4.7-flash", "glm-4.7-flash"),
    ("glm-4.6", "glm-4.6"),
    ("zai/glm-4.6", "glm-4.6"),
    ("glm-4.6v", "glm-4.6v"),
    ("zai/glm-4.6v", "glm-4.6v"),
    ("z-ai/glm-4.6v", "glm-4.6v"),
    ("glm-4.6v-flash", "glm-4.6v-flash"),
    ("glm-4-6v-flash", "glm-4.6v-flash"),
    ("zai/glm-4.6v-flash", "glm-4.6v-flash"),
    ("glm-4.6v-flashx", "glm-4.6v-flashx"),
    ("glm-4-6v-flashx", "glm-4.6v-flashx"),
    ("zai/glm-4.6v-flashx", "glm-4.6v-flashx"),
    ("glm-4.5", "glm-4.5"),
    ("zai/glm-4.5", "glm-4.5"),
    ("glm-4.5-x", "glm-4.5-x"),
    ("zai/glm-4.5-x", "glm-4.5-x"),
    ("glm-4.5v", "glm-4.5v"),
    ("zai/glm-4.5v", "glm-4.5v"),
    ("z-ai/glm-4.5v", "glm-4.5v"),
    ("glm-4.5-air", "glm-4.5-air"),
    ("zai/glm-4.5-air", "glm-4.5-air"),
    ("z-ai/glm-4.5-air", "glm-4.5-air"),
    ("glm-4.5-airx", "glm-4.5-airx"),
    ("zai/glm-4.5-airx", "glm-4.5-airx"),
    ("glm-4.5-flash", "glm-4.5-flash"),
    ("glm-4-32b-0414-128k", "glm-4-32b-0414-128k"),
    ("zai/glm-4-32b-0414-128k", "glm-4-32b-0414-128k"),
]

# (pattern owner, id it must not absorb): dash spellings of later glm-5 point releases.
GLM_NON_MATCHES = [
    ("glm-5", "glm-5-1"),
    ("glm-5", "glm-5-2"),
    ("glm-5", "glm-5-3"),
    ("glm-5.4", "glm-5.40"),
    ("glm-5.4", "glm-5-40"),
    ("glm-5.3-flash", "glm-5.3-flashx"),
    ("glm-5.3-flashx", "glm-5.3-flashx-legal"),
    ("glm-5.3-flashx-legal", "glm-5.3-flashx"),
    ("glm-4.7-flashx", "glm-4.7-flash"),
    ("glm-4.7-flash", "glm-4.7-flashx"),
    ("glm-4.5-x", "glm-4.5-air"),
    ("glm-4.5-x", "glm-4.5-airx"),
    ("glm-4.5-airx", "glm-4.5-air"),
    ("glm-4-32b-0414-128k", "glm-4-32b-0414"),
    ("glm-4.6v", "glm-4.6"),
    ("glm-4.6v", "glm-4.6v-flash"),
    ("glm-4.6v-flash", "glm-4.6v-flashx"),
    ("glm-4.6v-flash", "glm-4.6v"),
    ("glm-4.6v-flashx", "glm-4.6v-flash"),
    ("glm-4.6v-flashx", "glm-4.6v"),
    ("glm-4.5v", "glm-4.5"),
]

XAI_MODEL_CASES = [
    ("grok-4.20", "grok-4.20"),
    ("grok-4-20", "grok-4.20"),
    ("xai/grok-4.20", "grok-4.20"),
    ("x-ai/grok-4.20", "grok-4.20"),
    ("grok-4.20-20260601", "grok-4.20"),
    ("grok-4.20-0309-reasoning", "grok-4.20"),
    ("grok-4.20-0309-non-reasoning", "grok-4.20"),
    ("grok-4.20-multi-agent-0309", "grok-4.20"),
    ("xai/grok-4.20-0309-reasoning", "grok-4.20"),
    ("grok-4.20-non-reasoning-latest", "grok-4.20"),
    ("grok-4.20-non-reasoning-gv2", "grok-4.20"),
    ("grok-4.20-multi-agent-experimental-beta-0304", "grok-4.20"),
    ("grok-4", "grok-4"),
    ("xai/grok-4", "grok-4"),
    ("grok-4-0709", "grok-4"),
    ("grok-4.3", "grok-4.3"),
    ("grok-4-3", "grok-4.3"),
    ("xai/grok-4.3", "grok-4.3"),
    ("x-ai/grok-4.3", "grok-4.3"),
    ("grok-4.3-latest", "grok-4.3"),
    ("xai/grok-4.3-latest", "grok-4.3"),
    ("x-ai/grok-4.3-latest", "grok-4.3"),
    ("grok-4.5", "grok-4.5"),
    ("grok-4-5", "grok-4.5"),
    ("xai/grok-4.5", "grok-4.5"),
    ("x-ai/grok-4.5", "grok-4.5"),
    ("grok-4.5-latest", "grok-4.5"),
    ("xai/grok-4.5-latest", "grok-4.5"),
    ("x-ai/grok-4.5-latest", "grok-4.5"),
    ("grok-4.6", "grok-4.6"),
    ("grok-4-6", "grok-4.6"),
    ("xai/grok-4.6", "grok-4.6"),
    ("x-ai/grok-4.6", "grok-4.6"),
    ("global.xai.grok-4.6", "global.xai.grok-4.6"),
    ("us.xai.grok-4.6", "global.xai.grok-4.6"),
    ("grok-4.6-20260601", "grok-4.6"),
    ("grok-4.6-latest", "grok-4.6"),
    ("grok-4.7", "grok-4.7"),
    ("grok-4-7", "grok-4.7"),
    ("xai/grok-4.7", "grok-4.7"),
    ("x-ai/grok-4.7", "grok-4.7"),
    ("global.xai.grok-4.7", "global.xai.grok-4.7"),
    ("us.xai.grok-4.7", "global.xai.grok-4.7"),
    ("grok-4.7-20260921", "grok-4.7"),
    ("grok-4.7-latest", "grok-4.7"),
]

# (pattern owner, id it must not absorb): adjacent versions, a longer version, -fast variants.
XAI_NON_MATCHES = [
    ("grok-4", "grok-4-5"),
    ("grok-4", "grok-4-6"),
    ("grok-4", "grok-4-7"),
    ("grok-4", "grok-4-20"),
    ("grok-4.6", "grok-4"),
    ("grok-4.6", "grok-4.5"),
    ("grok-4.6", "grok-4.60"),
    ("grok-4.6", "grok-4.6-fast"),
    ("grok-4.6", "grok-4.6-20260601-latest"),
    ("grok-4.7", "grok-4"),
    ("grok-4.7", "grok-4.6"),
    ("grok-4.7", "grok-4.70"),
    ("grok-4.7", "grok-4.7-fast"),
    ("grok-4.7", "grok-4.7-20260601-latest"),
    # Bedrock bills Grok 4.6 and 4.7 at one rate at any prompt length, and xAI does not,
    # so each host's IDs stay on its own row.
    ("grok-4.6", "global.xai.grok-4.6"),
    ("grok-4.6", "us.xai.grok-4.6"),
    ("grok-4.7", "global.xai.grok-4.7"),
    ("grok-4.7", "us.xai.grok-4.7"),
    ("global.xai.grok-4.6", "grok-4.6"),
    ("global.xai.grok-4.6", "x-ai/grok-4.6"),
    ("global.xai.grok-4.6", "global.xai.grok-4.7"),
    ("global.xai.grok-4.7", "grok-4.7"),
    ("global.xai.grok-4.7", "x-ai/grok-4.7"),
    ("global.xai.grok-4.7", "global.xai.grok-4.6"),
]

GEMINI_4_CARBON_NON_MATCHES = [
    ("gemini-4-carbon", "gemini-4-carbon-cyber-permissive"),
]


class TestGemini4CarbonPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).

    Standard tier: $4 input, $20 output, $0.2 cache read per 1M tokens.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-4-carbon")
        assert entry["prices"]["input"] == pytest.approx(4e-06)  # $4 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(2e-05)  # $20 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2e-07)  # $0.2 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GEMINI_4_CARBON_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


GEMINI_MODEL_CASES = [
    ("gemini-4-hydrogen", "gemini-4-hydrogen"),
    ("google/gemini-4-hydrogen", "gemini-4-hydrogen"),
    ("models/gemini-4-hydrogen", "gemini-4-hydrogen"),
    ("gemini-helium", "gemini-helium"),
    ("google/gemini-helium", "gemini-helium"),
    ("models/gemini-helium", "gemini-helium"),
    ("gemini-3.8-flash", "gemini-3.8-flash"),
    ("google/gemini-3.8-flash", "gemini-3.8-flash"),
    ("gemini-4-neon", "gemini-4-neon"),
    ("google/gemini-4-neon", "gemini-4-neon"),
    ("models/gemini-4-neon", "gemini-4-neon"),
    ("gemini-3.8-live", "gemini-3.8-live"),
    ("google/gemini-3.8-live", "gemini-3.8-live"),
    ("models/gemini-3.8-live", "gemini-3.8-live"),
    ("gemini-3.8-live-extended-thinking", "gemini-3.8-live"),
    ("gemini-3.7-flash", "gemini-3.7-flash"),
    ("gemini-4-argon", "gemini-4-argon"),
    ("google/gemini-4-argon", "gemini-4-argon"),
    ("models/gemini-4-argon", "gemini-4-argon"),
    ("gemini-3.6-flash", "gemini-3.6-flash"),
    ("gemini-4-carbon", "gemini-4-carbon"),
    ("google/gemini-4-carbon", "gemini-4-carbon"),
    ("models/gemini-4-carbon", "gemini-4-carbon"),
    ("gemini-3.5-flash-lite", "gemini-3.5-flash-lite"),
    ("gemini-3.5-flash", "gemini-3.5-flash"),
    ("google/gemini-3.5-flash", "gemini-3.5-flash"),
    ("models/gemini-3.5-flash", "gemini-3.5-flash"),
    ("gemini-3.1-pro-preview", "gemini-3.1-pro-preview"),
    ("gemini-3.1-pro-preview-customtools", "gemini-3.1-pro-preview"),
    ("gemini-3.1-flash-lite", "gemini-3.1-flash-lite"),
    ("gemini-3.1-flash-lite-preview", "gemini-3.1-flash-lite-preview"),
    ("google/gemini-3-flash", "gemini-3-flash-preview"),
    ("gemini-3-flash-preview", "gemini-3-flash-preview"),
    ("gemini-2.5-pro", "gemini-2.5-pro"),
    ("gemini-2.5-flash", "gemini-2.5-flash"),
    ("gemini-2.5-flash-lite", "gemini-2.5-flash-lite"),
    ("gemini-2.5-flash-lite-preview-09-2025", "gemini-2.5-flash-lite-preview-09-2025"),
    ("gemini-2.5-computer-use-preview-10-2025", "gemini-2.5-computer-use-preview-10-2025"),
    ("gemini-robotics-er-2-preview", "gemini-robotics-er-2-preview"),
    ("google/gemini-robotics-er-2-preview", "gemini-robotics-er-2-preview"),
    ("models/gemini-robotics-er-2-preview", "gemini-robotics-er-2-preview"),
    ("gemini-robotics-er-2-streaming-preview", "gemini-robotics-er-2-streaming-preview"),
    ("google/gemini-robotics-er-2-streaming-preview", "gemini-robotics-er-2-streaming-preview"),
    ("models/gemini-robotics-er-2-streaming-preview", "gemini-robotics-er-2-streaming-preview"),
    ("gemini-robotics-er-1.6-preview", "gemini-robotics-er-1.6-preview"),
    ("gemini-2.0-flash", "gemini-2.0-flash"),
    ("gemini-2.0-flash-lite", "gemini-2.0-flash-lite"),
    ("gemini-1.5-flash", "gemini-1.5-flash"),
    ("gemini-1.5-pro", "gemini-1.5-pro"),
    ("gemma-4-26b-a4b-it", "gemma-4-26b-a4b-it"),
    ("models/gemma-4-26b-a4b-it", "gemma-4-26b-a4b-it"),
    ("gemma-4-31b-it", "gemma-4-31b-it"),
    ("models/gemma-4-31b-it", "gemma-4-31b-it"),
]

DEEPSEEK_MODEL_CASES = [
    ("deepseek-flash", "deepseek-v4-flash"),
    ("deepseek/deepseek-flash", "deepseek-v4-flash"),
    ("deepseek-v4-flash", "deepseek-v4-flash"),
    ("deepseek/deepseek-v4-flash", "deepseek-v4-flash"),
    ("deepseek-v4-flash-20260424", "deepseek-v4-flash"),
    ("deepseek-chat", "deepseek-v4-flash"),
    ("deepseek-reasoner", "deepseek-v4-flash"),
    ("deepseek-v4-pro", "deepseek-v4-pro"),
    ("deepseek/deepseek-v4-pro", "deepseek-v4-pro"),
    ("deepseek-v4-pro-20260424", "deepseek-v4-pro"),
]

KIMI_MODEL_CASES = [
    ("kimi-k3", "kimi-k3"),
    ("moonshot/kimi-k3", "kimi-k3"),
    ("kimi-k3-20260716", "kimi-k3"),
    ("kimi-k3.1-pro", "kimi-k3.1-pro"),
    ("moonshot/kimi-k3.1-pro", "kimi-k3.1-pro"),
    ("kimi-k3-1-pro", "kimi-k3.1-pro"),
]

# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
KIMI_K3_1_PRO_NON_MATCHES = [
    ("kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"),
    ("kimi-k3.1-pro", "kimi-k3"),
    ("kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro"),
]

# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
KIMI_K3_1_PRO_HIGHSPEED_NON_MATCHES = [
    ("kimi-k3.1-pro-highspeed", "kimi-k3.1-pro"),
    ("kimi-k3.1-pro-highspeed", "kimi-k3"),
]

KIMI_K26_MODEL_CASES = [
    ("kimi-k2.6", "kimi-k2.6"),
    ("moonshot/kimi-k2.6", "kimi-k2.6"),
    ("moonshotai/kimi-k2.6", "kimi-k2.6"),
    ("kimi-k2.6-20260420", "kimi-k2.6"),
]


@patch("worker.tokens.pricing._load_cache", _mock_load_cache)
class TestGetModelPrice:
    def test_exact_match(self):
        price = get_model_price("gpt-4o")
        assert price is not None
        assert "input" in price
        assert "output" in price
        assert price["input"] == 0.0000025
        assert price["output"] == 0.00001

    def test_regex_match(self):
        """Versioned model name should match via regex."""
        price = get_model_price("gpt-4o-2024-01-01")
        assert price is not None
        assert price["input"] == 0.0000025

    def test_claude_model(self):
        price = get_model_price("claude-3-5-sonnet")
        assert price is not None
        assert price["input"] == 0.000003
        assert price["output"] == 0.000015

    def test_unknown_model(self):
        assert get_model_price("unknown-model-xyz") is None


class TestOpenAIModelIds:
    @pytest.mark.parametrize("model_id,expected_name", OPENAI_MODEL_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    @pytest.mark.parametrize("owner,model_id", GPT_4_NON_MATCHES)
    def test_gpt_4_pattern_does_not_absorb_gpt_4_1(self, real_cache, owner, model_id):
        # Checks the owner's regex, not get_model_price, so it holds once these ids are priced.
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )

    @pytest.mark.parametrize(
        "model_id,input_price,output_price,cache_read_price", CODEX_MODEL_PRICES
    )
    def test_codex_prices_match_openai_api_pricing(
        self, real_cache, model_id, input_price, output_price, cache_read_price
    ):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None
        assert price["input"] == input_price
        assert price["output"] == output_price
        assert price["cacheRead"] == cache_read_price
        assert price["cacheWrite"] is None

    def test_unpriced_codex_preview_does_not_inherit_another_model_price(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price("gpt-5.3-codex-spark")

        assert price is None

    def test_latest_openai_model_calculates_cost(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            result = calculate_cost("gpt-5.5", "Hello world", "Hi there")

        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["output_tokens"] is not None
        assert result["output_tokens"] > 0
        assert result["cost"] is not None
        assert result["cost"] > 0


# (pattern owner, id it must not absorb): dash spellings of later gpt-5 point releases.
GPT_5_NON_MATCHES = [
    ("gpt-5", "gpt-5-1"),
    ("gpt-5", "gpt-5-2"),
    ("gpt-5", "gpt-5-3"),
    ("gpt-5", "gpt-5-4"),
    ("gpt-5", "gpt-5-5"),
    ("gpt-5", "gpt-5-6"),
    ("gpt-5-search-api", "gpt-5"),
    ("gpt-5-search-api", "gpt-4o-search-preview"),
]


class TestGpt5PointReleaseIds:
    @pytest.mark.parametrize("owner,model_id", GPT_5_NON_MATCHES)
    def test_gpt_5_pattern_does_not_absorb_point_releases(self, real_cache, owner, model_id):
        # Checks the owner's regex, not get_model_price, so it holds once these ids are priced.
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


class TestGpt5SearchApiPublishedPrices:
    """Assert the provider-published rates directly
    (https://developers.openai.com/api/docs/pricing).

    Standard tier: $1.25 input, $10 output and $0.125 cache read per 1M tokens.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-5-search-api")
        assert entry["prices"]["input"] == pytest.approx(1.25e-06)  # $1.25 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1e-05)  # $10 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1.25e-07)  # $0.125 / 1M tokens


class TestGpt56CyberPublishedPrices:
    """Cache-rate assertions are ratios of the input rate, so a wrong base price stays
    internally consistent and passes. Assert the absolute, provider-published rate
    directly.
    """

    def test_input_and_output_match_published_rate(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-5.6-cyber")
        assert entry["prices"]["input"] == pytest.approx(1.25e-5)  # $12.50 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(7.5e-5)  # $75 / 1M tokens


class TestGpt56CachePricing:
    """gpt-5.6 is the first OpenAI family with non-null cacheWrite pricing."""

    @pytest.mark.parametrize(
        "model_name", ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.6-cyber"]
    )
    def test_cache_write_is_1_25x_input_rate(self, real_cache, model_name):
        entry = next(e for e in real_cache if e["model_name"] == model_name)
        assert entry["prices"]["cacheWrite"] == pytest.approx(entry["prices"]["input"] * 1.25)

    @pytest.mark.parametrize(
        "model_name", ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.6-cyber"]
    )
    def test_cache_read_is_90_percent_discount(self, real_cache, model_name):
        entry = next(e for e in real_cache if e["model_name"] == model_name)
        assert entry["prices"]["cacheRead"] == pytest.approx(entry["prices"]["input"] * 0.10)


class TestGpt56TerraPublishedPrices:
    """Ratio checks alone let a wrong base price stay internally consistent and pass —
    gpt-5.6-terra was billed at $2.50/$15 per 1M tokens against a published $2/$12,
    with TestGpt56CachePricing green throughout. Assert the absolute,
    provider-published rate directly.
    """

    def test_input_and_output_match_published_rate(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-5.6-terra")
        assert entry["prices"]["input"] == pytest.approx(2e-6)  # $2 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1.2e-5)  # $12 / 1M tokens


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_1_TERRA_NON_MATCHES = [
    ("gpt-6.1-terra", "gpt-6.1-sol"),
    ("gpt-6.1-terra", "gpt-5.6-terra"),
]


class TestGpt61TerraModelIds:
    @pytest.mark.parametrize("owner,model_id", GPT_6_1_TERRA_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_1_TERRA_HEALTHCARE_NON_MATCHES = [
    ("gpt-6.1-terra-healthcare", "gpt-6.1-terra"),
    ("gpt-6.1-terra-healthcare", "gpt-6.1-sol-healthcare"),
]


class TestGpt61TerraHealthcareModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6.1-terra-healthcare")
        assert entry["prices"]["input"] == pytest.approx(1e-6)  # $1 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(5e-6)  # $5 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(5e-8)  # $0.05 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1.25e-6)  # $1.25 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_1_TERRA_HEALTHCARE_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


class TestGpt56SolPublishedPrices:
    """Ratio checks alone let a wrong base price stay internally consistent and
    pass. Assert the absolute, provider-published rate directly
    (OpenAI's standard tier: $5 input, $30 output, $0.50 cache read, $6.25
    cache write per 1M tokens).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-5.6-sol")
        assert entry["prices"]["input"] == pytest.approx(5e-6)  # $5 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(3e-5)  # $30 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(5e-7)  # $0.50 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(6.25e-6)  # $6.25 / 1M tokens


# (pattern owner, id it must not absorb): sibling ids the pattern must leave unmatched.
GPT_6_2_SOL_NON_MATCHES = [
    ("gpt-6.2-sol", "gpt-6.2-astra"),
    ("gpt-6.2-sol", "gpt-6.1-sol"),
    ("gpt-6.2-sol", "gpt-6.2-sol-pro"),
    ("gpt-6.2-sol-healthcare", "gpt-6.1-sol-healthcare"),
    ("gpt-6.2-sol-healthcare", "gpt-6.2-astra-healthcare"),
    ("gpt-6.2-sol-healthcare", "gpt-6.2-sol"),
]


class TestGpt62SolModelIds:
    @pytest.mark.parametrize("owner,model_id", GPT_6_2_SOL_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


class TestGpt62SolHealthcarePublishedPrices:
    """Assert the provider-published rates directly
    (https://developers.openai.com/api/docs/pricing).

    Standard tier: $2 input, $10 output, $0.10 cache read and $2.50 30-minute cache
    write per 1M tokens.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6.2-sol-healthcare")
        assert entry["prices"]["input"] == pytest.approx(2e-06)  # $2 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1e-05)  # $10 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1e-07)  # $0.1 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(2.5e-06)  # $2.5 / 1M tokens


class TestGpt56LunaPublishedPrices:
    """Ratio checks alone let a wrong base price stay internally consistent and
    pass. Assert the absolute, provider-published rate directly.
    """

    def test_input_and_output_match_published_rate(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-5.6-luna")
        assert entry["prices"]["input"] == pytest.approx(2e-7)  # $0.20 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1.2e-6)  # $1.20 / 1M tokens


# $ per 1M tokens: input, cached input, cache write, output
GPT6_PUBLISHED_RATES = {
    "gpt-6.1-sol": (2.00, 0.10, 2.50, 10.00),
    "gpt-6.2-sol": (2.00, 0.10, 2.50, 10.00),
    "gpt-6-astra": (10.00, 1.00, 12.50, 50.00),
    "gpt-6.2-astra": (8.00, 0.40, 10.00, 40.00),
    "gpt-6.3-astra": (8.00, 0.40, 10.00, 40.00),
    "gpt-6-sol": (2.00, 0.20, 2.50, 10.00),
    "gpt-6-luna": (0.10, 0.01, 0.125, 0.50),
    "gpt-6.1-terra": (1.00, 0.05, 1.25, 5.00),
}


class TestGpt6PublishedPrices:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    @pytest.mark.parametrize("model_name,rates", GPT6_PUBLISHED_RATES.items())
    def test_published_rates(self, real_cache, model_name, rates):
        entry = next(e for e in real_cache if e["model_name"] == model_name)
        expected = dict(zip(("input", "cacheRead", "cacheWrite", "output"), rates))
        for usage, per_million in expected.items():
            assert entry["prices"][usage] == pytest.approx(per_million / 1e6)


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_LUNA_HEALTHCARE_NON_MATCHES = [
    ("gpt-6-luna-healthcare", "gpt-6-luna"),
    ("gpt-6-luna-healthcare", "gpt-6.1-terra-healthcare"),
]


class TestGpt6LunaHealthcareModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6-luna-healthcare")
        assert entry["prices"]["input"] == pytest.approx(1e-7)  # $0.10 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(5e-7)  # $0.50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1e-8)  # $0.01 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1.25e-7)  # $0.125 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_LUNA_HEALTHCARE_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_2_ASTRA_NON_MATCHES = [
    ("gpt-6.2-astra", "gpt-6.2-astra-law"),
    ("gpt-6.2-astra", "gpt-6.2-sol"),
    ("gpt-6.2-astra", "gpt-6-astra"),
    ("gpt-6.2-astra", "gpt-6.3-astra"),
    ("gpt-6.3-astra", "gpt-6.2-astra"),
    ("gpt-6.3-astra", "gpt-6.3-astra-law"),
    ("gpt-6.3-astra", "gpt-6.2-astra-law"),
    ("gpt-6.3-astra", "gpt-6.2-astra-healthcare"),
]


class TestGpt62AstraModelIds:
    @pytest.mark.parametrize("owner,model_id", GPT_6_2_ASTRA_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_CYBER_NON_MATCHES = [
    ("gpt-6-cyber", "gpt-5.6-cyber"),
]


class TestGpt6CyberModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6-cyber")
        assert entry["prices"]["input"] == pytest.approx(2e-5)  # $20 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(0.0001)  # $100 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2e-6)  # $2 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(2.5e-5)  # $25 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_CYBER_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_2_CYBER_NON_MATCHES = [
    ("gpt-6.2-cyber", "gpt-6-cyber"),
    ("gpt-6.2-cyber", "gpt-5.6-cyber"),
]


class TestGpt62CyberModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6.2-cyber")
        assert entry["prices"]["input"] == pytest.approx(4e-5)  # $40 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(0.0002)  # $200 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2e-6)  # $2 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(5e-5)  # $50 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_2_CYBER_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_5_5_CYBER_PREVIEW_NON_MATCHES = [
    ("gpt-5.5-cyber-preview", "gpt-5.5"),
    ("gpt-5.5-cyber-preview", "gpt-5.5-cyber"),
]


class TestGpt55CyberPreviewModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-5.5-cyber-preview")
        assert entry["prices"]["input"] == pytest.approx(1.25e-5)  # $12.50 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(7.5e-5)  # $75 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1.25e-6)  # $1.25 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None  # the page lists no cache write rate

    @pytest.mark.parametrize("owner,model_id", GPT_5_5_CYBER_PREVIEW_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_ROSALIND_NON_MATCHES = [
    ("gpt-6-rosalind", "gpt-rosalind-research"),
    ("gpt-6-rosalind", "gpt-rosalind-discovery"),
]


class TestGpt6RosalindModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6-rosalind")
        assert entry["prices"]["input"] == pytest.approx(1e-5)  # $10 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(5e-5)  # $50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1e-6)  # $1 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1.25e-5)  # $12.50 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_ROSALIND_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_ROSALIND_RESEARCH_NON_MATCHES = [
    ("gpt-rosalind-research", "gpt-rosalind-discovery"),
    ("gpt-rosalind-research", "gpt-6-rosalind"),
]


class TestGptRosalindResearchModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-rosalind-research")
        assert entry["prices"]["input"] == pytest.approx(5e-6)  # $5 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(2.5e-5)  # $25 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(5e-7)  # $0.50 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None  # the page lists no cache write rate

    @pytest.mark.parametrize("owner,model_id", GPT_ROSALIND_RESEARCH_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_ROSALIND_DISCOVERY_NON_MATCHES = [
    ("gpt-rosalind-discovery", "gpt-rosalind-research"),
    ("gpt-rosalind-discovery", "gpt-6-rosalind"),
]


class TestGptRosalindDiscoveryModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-rosalind-discovery")
        assert entry["prices"]["input"] == pytest.approx(5e-6)  # $5 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(2.5e-5)  # $25 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(5e-7)  # $0.50 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None  # the page lists no cache write rate

    @pytest.mark.parametrize("owner,model_id", GPT_ROSALIND_DISCOVERY_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_ASTRA_LAW_NON_MATCHES = [
    ("gpt-6-astra-law", "gpt-6-astra"),
    ("gpt-6-astra-law", "gpt-6.2-astra-law"),
]


class TestGpt6AstraLawModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6-astra-law")
        assert entry["prices"]["input"] == pytest.approx(1e-5)  # $10 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(5e-5)  # $50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1e-6)  # $1 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None  # the page lists no cache write rate

    @pytest.mark.parametrize("owner,model_id", GPT_6_ASTRA_LAW_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_2_ASTRA_LAW_NON_MATCHES = [
    ("gpt-6.2-astra-law", "gpt-6.2-astra"),
    ("gpt-6.2-astra-law", "gpt-6-astra-law"),
]


class TestGpt62AstraLawModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6.2-astra-law")
        assert entry["prices"]["input"] == pytest.approx(8e-6)  # $8 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4e-5)  # $40 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(4e-7)  # $0.40 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1e-5)  # $10 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_2_ASTRA_LAW_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_3_ASTRA_LAW_NON_MATCHES = [
    ("gpt-6.3-astra-law", "gpt-6.3-astra"),
    ("gpt-6.3-astra-law", "gpt-6.2-astra-law"),
    ("gpt-6.3-astra-law", "gpt-6-astra-law"),
]


class TestGpt63AstraLawModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6.3-astra-law")
        assert entry["prices"]["input"] == pytest.approx(8e-6)  # $8 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4e-5)  # $40 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(4e-7)  # $0.40 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1e-5)  # $10 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_3_ASTRA_LAW_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_ASTRA_HEALTHCARE_NON_MATCHES = [
    ("gpt-6-astra-healthcare", "gpt-6-astra"),
    ("gpt-6-astra-healthcare", "gpt-6.2-astra-healthcare"),
]


class TestGpt6AstraHealthcareModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6-astra-healthcare")
        assert entry["prices"]["input"] == pytest.approx(1e-5)  # $10 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(5e-5)  # $50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1e-6)  # $1 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None  # the page lists no cache write rate

    @pytest.mark.parametrize("owner,model_id", GPT_6_ASTRA_HEALTHCARE_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_1_SOL_HEALTHCARE_NON_MATCHES = [
    ("gpt-6.1-sol-healthcare", "gpt-6.1-sol"),
    ("gpt-6.1-sol-healthcare", "gpt-6.2-sol-healthcare"),
]


class TestGpt61SolHealthcareModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6.1-sol-healthcare")
        assert entry["prices"]["input"] == pytest.approx(2e-6)  # $2 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1e-5)  # $10 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1e-7)  # $0.10 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None  # the page lists no cache write rate

    @pytest.mark.parametrize("owner,model_id", GPT_6_1_SOL_HEALTHCARE_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_2_ASTRA_HEALTHCARE_NON_MATCHES = [
    ("gpt-6.2-astra-healthcare", "gpt-6.2-astra"),
    ("gpt-6.2-astra-healthcare", "gpt-6-astra-healthcare"),
]


class TestGpt62AstraHealthcareModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6.2-astra-healthcare")
        assert entry["prices"]["input"] == pytest.approx(8e-6)  # $8 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4e-5)  # $40 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(4e-7)  # $0.40 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1e-5)  # $10 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_2_ASTRA_HEALTHCARE_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): sibling models that keep their own price rows.
GPT_6_3_ASTRA_HEALTHCARE_NON_MATCHES = [
    ("gpt-6.3-astra-healthcare", "gpt-6.3-astra"),
    ("gpt-6.3-astra-healthcare", "gpt-6-astra-healthcare"),
]


class TestGpt63AstraHealthcareModel:
    """Assert the absolute, provider-published rate directly
    (https://developers.openai.com/api/docs/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gpt-6.3-astra-healthcare")
        assert entry["prices"]["input"] == pytest.approx(8e-6)  # $8 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4e-5)  # $40 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(4e-7)  # $0.40 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1e-5)  # $10 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GPT_6_3_ASTRA_HEALTHCARE_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# $ per 1M tokens: input, cached input, output
GROK_4X_PUBLISHED_RATES = {
    "grok-4.3": (1.25, 0.20, 2.50),
    "grok-4.5": (2.00, 0.30, 6.00),
}


class TestGrok4xPublishedPrices:
    """Assert the absolute, provider-published rate directly
    (https://docs.x.ai/developers/models)."""

    @pytest.mark.parametrize("model_name,rates", GROK_4X_PUBLISHED_RATES.items())
    def test_published_rates(self, real_cache, model_name, rates):
        entry = next(e for e in real_cache if e["model_name"] == model_name)
        expected = dict(zip(("input", "cacheRead", "output"), rates))
        for usage, per_million in expected.items():
            assert entry["prices"][usage] == pytest.approx(per_million / 1e6)


class TestGemini3xPublishedPrices:
    """Assert the absolute, provider-published rate directly
    (https://ai.google.dev/gemini-api/docs/pricing).

    The page no longer lists 3.7 Flash.
    """

    @pytest.mark.parametrize("model_name", ["gemini-3.7-flash"])
    def test_flash_published_rates(self, real_cache, model_name):
        entry = next(e for e in real_cache if e["model_name"] == model_name)
        assert entry["prices"]["input"] == pytest.approx(7.5e-07)  # $0.75 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(3.75e-06)  # $3.75 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(7.5e-08)  # $0.075 / 1M tokens

    def test_gemini_3_8_flash_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-3.8-flash")
        assert entry["prices"]["input"] == pytest.approx(1.5e-06)  # $1.50 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(7.5e-06)  # $7.50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1.5e-07)  # $0.15 / 1M tokens

    def test_flash_lite_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-3.5-flash-lite")
        assert entry["prices"]["input"] == pytest.approx(3e-07)  # $0.30 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(2.5e-06)  # $2.50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(3e-08)  # $0.03 / 1M tokens

    def test_gemini_3_6_flash_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-3.6-flash")
        assert entry["prices"]["input"] == pytest.approx(1.5e-06)  # $1.50 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(7.5e-06)  # $7.50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1.5e-07)  # $0.15 / 1M tokens

    def test_live_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-3.8-live")
        assert entry["prices"]["input"] == pytest.approx(7.5e-07)  # $0.75 / 1M tokens (text)
        assert entry["prices"]["output"] == pytest.approx(1.2e-05)  # $12.00 / 1M tokens (audio)
        assert entry["prices"]["cacheRead"] is None


GEMINI_4_NEON_NON_MATCHES = [
    ("gemini-4-neon", "gemini-4-neon-fast"),
]


class TestGemini4NeonPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-4-neon")
        assert entry["prices"]["input"] == pytest.approx(3e-06)  # $3 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1.5e-05)  # $15 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1.5e-07)  # $0.15 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None

    @pytest.mark.parametrize("owner,model_id", GEMINI_4_NEON_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


class TestGeminiModelIds:
    @pytest.mark.parametrize("model_id,expected_name", GEMINI_MODEL_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    @pytest.mark.parametrize(
        "model_id",
        [
            # TTS has its own price sheet; must not fall through to a 3.x Flash text row.
            "gemini-3.8-flash-tts",
            "gemini-3.8-live-preview",
            # Google repoints -latest aliases without notice, so they stay unpriced.
            "gemini-flash-latest",
        ],
    )
    def test_unpriced_gemini_ids_do_not_inherit_a_price(self, real_cache, model_id):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert get_model_price(model_id) is None


# (pattern owner, id it must not absorb): sibling models with their own price rows.
GEMINI_ROBOTICS_ER_2_NON_MATCHES = [
    ("gemini-robotics-er-2-preview", "gemini-robotics-er-2-streaming-preview"),
    ("gemini-robotics-er-2-preview", "gemini-robotics-er-1.6-preview"),
    ("gemini-robotics-er-2-streaming-preview", "gemini-robotics-er-2-preview"),
    ("gemini-robotics-er-2-streaming-preview", "gemini-robotics-er-1.6-preview"),
]


class TestGeminiRoboticsEr2ModelIds:
    @pytest.mark.parametrize("owner,model_id", GEMINI_ROBOTICS_ER_2_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


class TestGeminiRoboticsEr2PreviewPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).

    Standard tier from January 1, 2027: $2 input and $10 output, $0.20 cache read per 1M tokens.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-robotics-er-2-preview")
        assert entry["prices"]["input"] == pytest.approx(2e-06)  # $2 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1e-05)  # $10 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2e-07)  # $0.20 / 1M tokens


class TestGeminiRoboticsEr2StreamingPreviewPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).

    Standard tier from January 1, 2027: $2 input and $10 output per 1M tokens.
    """

    def test_published_rates(self, real_cache):
        entry = next(
            e for e in real_cache if e["model_name"] == "gemini-robotics-er-2-streaming-preview"
        )
        assert entry["prices"]["input"] == pytest.approx(2e-06)  # $2 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1e-05)  # $10 / 1M tokens


GEMINI_4_ARGON_NON_MATCHES = [
    ("gemini-4-argon", "gemini-4-argon-cyber-permissive"),
]


class TestGemini4ArgonPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).

    Standard tier: $4 input, $20 output, $0.2 cache read per 1M tokens.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-4-argon")
        assert entry["prices"]["input"] == pytest.approx(4e-06)  # $4 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(2e-05)  # $20 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2e-07)  # $0.2 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GEMINI_4_ARGON_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): paid hosts' IDs and the other Gemma 4 model.
GEMMA_4_26B_A4B_NON_MATCHES = [
    ("gemma-4-26b-a4b-it", "google/gemma-4-26b-a4b-it"),
    ("gemma-4-26b-a4b-it", "google.gemma-4-26b-a4b"),
    ("gemma-4-26b-a4b-it", "google/gemma-4-26b-a4b-it-maas"),
    ("gemma-4-26b-a4b-it", "gemma-4-31b-it"),
]


class TestGemma426bA4bPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).

    The page lists Gemma 4 as free of charge, with no paid tier.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemma-4-26b-a4b-it")
        assert entry["prices"]["input"] == pytest.approx(0.0)  # $0 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(0.0)  # $0 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(0.0)  # $0 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None

    @pytest.mark.parametrize("owner,model_id", GEMMA_4_26B_A4B_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): paid hosts' IDs and the other Gemma 4 model.
GEMMA_4_31B_NON_MATCHES = [
    ("gemma-4-31b-it", "google/gemma-4-31b-it"),
    ("gemma-4-31b-it", "google.gemma-4-31b"),
    ("gemma-4-31b-it", "gemma-4-26b-a4b-it"),
]


class TestGemma431bPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).

    The page lists Gemma 4 as free of charge, with no paid tier.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemma-4-31b-it")
        assert entry["prices"]["input"] == pytest.approx(0.0)  # $0 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(0.0)  # $0 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(0.0)  # $0 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None

    @pytest.mark.parametrize("owner,model_id", GEMMA_4_31B_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# $ per 1M tokens, off-peak: input, cache hit, output
DEEPSEEK_PUBLISHED_RATES = {
    "deepseek-v4-flash": (0.15, 0.003, 0.60),
    "deepseek-v4-pro": (0.66, 0.022, 1.98),
}


GEMINI_4_HYDROGEN_NON_MATCHES = [
    ("gemini-4-hydrogen", "gemini-4-hydrogen-fast"),
]


class TestGemini4HydrogenPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-4-hydrogen")
        assert entry["prices"]["input"] == pytest.approx(1.5e-06)  # $1.5 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(7.5e-06)  # $7.5 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(7.5e-08)  # $0.075 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", GEMINI_4_HYDROGEN_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


GEMINI_HELIUM_NON_MATCHES = [
    ("gemini-helium", "gemini-helium-cyber-permissive"),
    ("gemini-helium", "gemini-helium-fast"),
]


class TestGeminiHeliumPublishedPrices:
    """Assert the provider-published rates directly
    (https://ai.google.dev/gemini-api/docs/pricing).

    Standard tier: $1.5 input, $7.5 output, $0.075 cache read per 1M tokens.
    The page lists cache writes at 1.25x the input rate from January 12, 2027.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "gemini-helium")
        assert entry["prices"]["input"] == pytest.approx(1.5e-06)  # $1.5 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(7.5e-06)  # $7.5 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(7.5e-08)  # $0.075 / 1M tokens
        assert entry["prices"]["cacheWrite"] is None

    @pytest.mark.parametrize("owner,model_id", GEMINI_HELIUM_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


class TestDeepSeekPublishedPrices:
    """Assert the absolute, provider-published rate directly
    (https://api-docs.deepseek.com/quick_start/pricing).

    Peak hours cost twice the off-peak rate; the table has no time-of-day
    pricing, so peak-hour calls record half their cost.
    """

    @pytest.mark.parametrize("model_name,rates", DEEPSEEK_PUBLISHED_RATES.items())
    def test_published_rates(self, real_cache, model_name, rates):
        entry = next(e for e in real_cache if e["model_name"] == model_name)
        expected = dict(zip(("input", "cacheRead", "output"), rates))
        for usage, per_million in expected.items():
            assert entry["prices"][usage] == pytest.approx(per_million / 1e6)
        assert entry["prices"]["cacheWrite"] is None


class TestDeepSeekModelIds:
    @pytest.mark.parametrize("model_id,expected_name", DEEPSEEK_MODEL_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    def test_deepseek_v4_pro_calculates_cost(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            result = calculate_cost("deepseek-v4-pro", "Hello world", "Hi there")

        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["output_tokens"] is not None
        assert result["output_tokens"] > 0
        assert result["cost"] is not None
        assert result["cost"] > 0


class TestKimiModelIds:
    @pytest.mark.parametrize("model_id,expected_name", KIMI_MODEL_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    def test_kimi_k3_absolute_rates(self):
        # Pin the published rates (USD per token, from Moonshot's direct-API price page on
        # platform.kimi.ai): cache writes are billed by TTL, 5 minutes and 1 hour.
        entry = next((e for e in _standard_price_entries() if e["modelName"] == "kimi-k3"), None)
        assert entry is not None, "kimi-k3 missing from standard-model-prices.json"
        prices = entry["prices"]
        assert prices["input"] == pytest.approx(0.000003)
        assert prices["output"] == pytest.approx(0.000015)
        assert prices["cacheRead"] == pytest.approx(0.0000003)
        assert prices["cacheWrite"] == pytest.approx(0.000003)
        assert prices["cacheWrite1h"] == pytest.approx(0.000006)

    def test_kimi_k3_calculates_cost(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            result = calculate_cost("kimi-k3", "Hello world", "Hi there")

        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["output_tokens"] is not None
        assert result["output_tokens"] > 0
        assert result["cost"] is not None
        assert result["cost"] > 0


# $ per 1M tokens: input, cache read, cache write, 1h cache write, output
KIMI_K3_1_PRO_RATES = (2.00, 0.20, 2.00, 4.00, 10.00)


class TestKimiK31ProModelIds:
    @pytest.mark.parametrize("owner,model_id", KIMI_K3_1_PRO_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )

    def test_published_rates(self, real_cache):
        """Provider-published rates (https://platform.kimi.ai/docs/pricing/chat)."""
        entry = next(e for e in real_cache if e["model_name"] == "kimi-k3.1-pro")
        expected = dict(
            zip(("input", "cacheRead", "cacheWrite", "cacheWrite1h", "output"), KIMI_K3_1_PRO_RATES)
        )
        for usage, per_million in expected.items():
            assert entry["prices"][usage] == pytest.approx(per_million / 1e6)


class TestKimiK26ModelIds:
    @pytest.mark.parametrize("model_id,expected_name", KIMI_K26_MODEL_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    def test_kimi_k2_6_absolute_rates(self):
        # The id-matching tests pass for any price table, so pin the published rates
        # (USD per token, from Moonshot's direct-API price page on platform.kimi.ai).
        entry = next((e for e in _standard_price_entries() if e["modelName"] == "kimi-k2.6"), None)
        assert entry is not None, "kimi-k2.6 missing from standard-model-prices.json"
        prices = entry["prices"]
        assert prices["input"] == pytest.approx(0.00000095)
        assert prices["output"] == pytest.approx(0.000004)
        assert prices["cacheRead"] == pytest.approx(0.00000016)

    def test_kimi_k2_6_calculates_cost(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            result = calculate_cost("kimi-k2.6", "Hello world", "Hi there")

        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["output_tokens"] is not None
        assert result["output_tokens"] > 0
        assert result["cost"] is not None
        assert result["cost"] > 0


KIMI_K3_1_PRO_HIGHSPEED_MODEL_CASES = [
    ("kimi-k3.1-pro-highspeed", "kimi-k3.1-pro-highspeed"),
    ("moonshot/kimi-k3.1-pro-highspeed", "kimi-k3.1-pro-highspeed"),
    ("kimi-k3-1-pro-highspeed", "kimi-k3.1-pro-highspeed"),
]

# $ per 1M tokens: input, cache read, cache write, 1h cache write, output
KIMI_K3_1_PRO_HIGHSPEED_RATES = (4.00, 0.20, 4.00, 8.00, 20.00)


class TestKimiK31ProHighspeedModelIds:
    @pytest.mark.parametrize("model_id,expected_name", KIMI_K3_1_PRO_HIGHSPEED_MODEL_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    @pytest.mark.parametrize("owner,model_id", KIMI_K3_1_PRO_HIGHSPEED_NON_MATCHES)
    def test_pattern_does_not_absorb_sibling_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )

    def test_published_rates(self, real_cache):
        """Provider-published rates (https://platform.kimi.ai/docs/pricing/chat)."""
        entry = next(e for e in real_cache if e["model_name"] == "kimi-k3.1-pro-highspeed")
        expected = dict(
            zip(
                ("input", "cacheRead", "cacheWrite", "cacheWrite1h", "output"),
                KIMI_K3_1_PRO_HIGHSPEED_RATES,
            )
        )
        for usage, per_million in expected.items():
            assert entry["prices"][usage] == pytest.approx(per_million / 1e6)


class TestGLMModelIds:
    @pytest.mark.parametrize("model_id,expected_name", GLM_MODEL_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )


class TestGLMNonMatches:
    @pytest.mark.parametrize("owner,model_id", GLM_NON_MATCHES)
    def test_glm_5_pattern_does_not_absorb_point_releases(self, real_cache, owner, model_id):
        # Checks the owner's regex, not get_model_price, so it holds once these ids are priced.
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


class TestGlm54PublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-5.4")
        assert entry["prices"]["input"] == pytest.approx(1.4e-06)  # $1.4 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4.4e-06)  # $4.4 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2.6e-07)  # $0.26 / 1M tokens


class TestGlm53PublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-5.3")
        assert entry["prices"]["input"] == pytest.approx(1.4e-06)  # $1.40 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4.4e-06)  # $4.40 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2.6e-07)  # $0.26 / 1M tokens


class TestGlm53FlashPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-5.3-flash")
        assert entry["prices"]["input"] == pytest.approx(1.5e-07)  # $0.15 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(5e-07)  # $0.50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(3e-08)  # $0.03 / 1M tokens


class TestGlm53FlashxPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-5.3-flashx")
        assert entry["prices"]["input"] == pytest.approx(3.7e-07)  # $0.37 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1.25e-06)  # $1.25 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(7.5e-08)  # $0.075 / 1M tokens


class TestGlm53FlashxLegalPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-5.3-flashx-legal")
        assert entry["prices"]["input"] == pytest.approx(3.7e-07)  # $0.37 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1.25e-06)  # $1.25 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(7.5e-08)  # $0.075 / 1M tokens


class TestGlm47FlashxPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4.7-flashx")
        assert entry["prices"]["input"] == pytest.approx(7e-08)  # $0.07 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4e-07)  # $0.40 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1e-08)  # $0.01 / 1M tokens


class TestGlm47FlashPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4.7-flash")
        assert entry["prices"]["input"] == pytest.approx(0.0)  # $0 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(0.0)  # $0 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(0.0)  # $0 / 1M tokens


class TestGlm45XPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4.5-x")
        assert entry["prices"]["input"] == pytest.approx(2.2e-06)  # $2.20 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(8.9e-06)  # $8.90 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(4.5e-07)  # $0.45 / 1M tokens


class TestGlm45AirxPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4.5-airx")
        assert entry["prices"]["input"] == pytest.approx(1.1e-06)  # $1.10 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4.5e-06)  # $4.50 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2.2e-07)  # $0.22 / 1M tokens


class TestGlm432b0414128kPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4-32b-0414-128k")
        assert entry["prices"]["input"] == pytest.approx(1e-07)  # $0.10 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1e-07)  # $0.10 / 1M tokens
        assert entry["prices"]["cacheRead"] is None  # not listed


class TestGlm46vPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4.6v")
        assert entry["prices"]["input"] == pytest.approx(3e-07)  # $0.30 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(9e-07)  # $0.90 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(5e-08)  # $0.05 / 1M tokens


class TestGlm46vFlashxPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4.6v-flashx")
        assert entry["prices"]["input"] == pytest.approx(4e-08)  # $0.04 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4e-07)  # $0.4 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(4e-09)  # $0.004 / 1M tokens


class TestGlm46vFlashPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).

    Free: the page lists every rate as Free.
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4.6v-flash")
        assert entry["prices"]["input"] == pytest.approx(0)  # $0 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(0)  # $0 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(0)  # $0 / 1M tokens


class TestGlm45vPublishedPrices:
    """Assert the provider-published rates directly
    (https://docs.z.ai/guides/overview/pricing).
    """

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "glm-4.5v")
        assert entry["prices"]["input"] == pytest.approx(6e-07)  # $0.60 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(1.8e-06)  # $1.80 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1.1e-07)  # $0.11 / 1M tokens


class TestXAIModelIds:
    @pytest.mark.parametrize("model_id,expected_name", XAI_MODEL_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    @pytest.mark.parametrize("model_id,expected_name", XAI_MODEL_CASES)
    def test_matches_exactly_one_entry(self, real_cache, model_id, expected_name):
        matching = [
            e["model_name"]
            for e in real_cache
            if re.search(e["match_pattern"], model_id, re.IGNORECASE)
        ]
        assert matching == [expected_name], (
            f"{model_id} must match exactly the {expected_name} pattern, got {matching}"
        )

    @pytest.mark.parametrize("owner,model_id", XAI_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        # Checks the owner's regex, not get_model_price, so it holds once these ids are priced.
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )

    def test_grok_4_fast_not_priced_as_grok_4(self, real_cache):
        # grok-4-fast is a distinct, cheaper xAI model that shares the grok-4
        # prefix. The grok-4 entry must not absorb it at grok-4's rates.
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert get_model_price("grok-4-fast") is None

    @pytest.mark.parametrize(
        "model_name,input_rate,output_rate,cache_read_rate",
        [
            # USD per token. grok-4 slugs retired on 2026-05-15 and xAI now bills
            # them at grok-4.3 rates, which grok-4.20 shares.
            ("grok-4.20", 0.00000125, 0.0000025, 0.0000002),
            ("grok-4", 0.00000125, 0.0000025, 0.0000002),
            # Below-200K tier; xAI doubles every rate at >=200K, which the table can't express.
            ("grok-4.6", 0.000002, 0.000006, 0.0000005),
            ("grok-4.7", 0.000002, 0.000006, 0.0000005),
        ],
    )
    def test_xai_absolute_rates(self, model_name, input_rate, output_rate, cache_read_rate):
        # The id-matching tests pass for any price table, so pin the published rates.
        entry = next((e for e in _standard_price_entries() if e["modelName"] == model_name), None)
        assert entry is not None, f"{model_name} missing from standard-model-prices.json"
        prices = entry["prices"]
        assert prices["input"] == pytest.approx(input_rate)
        assert prices["output"] == pytest.approx(output_rate)
        assert prices["cacheRead"] == pytest.approx(cache_read_rate)
        assert prices["cacheWrite"] is None

    def test_grok_4_calculates_cost(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            result = calculate_cost("grok-4", "Hello world", "Hi there")

        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["output_tokens"] is not None
        assert result["output_tokens"] > 0
        assert result["cost"] is not None
        assert result["cost"] > 0


class TestMistralModelIds:
    @pytest.mark.parametrize(
        "model_id, expected_name",
        [
            ("mistral-large-latest", "mistral-large-latest"),
            ("mistral/mistral-large-latest", "mistral-large-latest"),
            ("mistral-large-4", "mistral-large-latest"),
            ("mistral/mistral-large-4", "mistral-large-latest"),
            ("mistral-large-4-0", "mistral-large-latest"),
            ("mistral-large-2512", "mistral-large-2512"),
            ("mistral/mistral-large-2512", "mistral-large-2512"),
            ("mistralai/mistral-large-2512", "mistral-large-2512"),
            ("mistral-small-latest", "mistral-small-latest"),
            ("mistral/mistral-small-latest", "mistral-small-latest"),
            ("mistral-small-2603", "mistral-small-latest"),
            ("mistral/mistral-small-2603", "mistral-small-latest"),
            ("mistral-5-flash", "mistral-5-flash"),
            ("mistral/mistral-5-flash", "mistral-5-flash"),
            ("mistral-5-0-flash", "mistral-5-flash"),
            ("mistral/mistral-5-0-flash", "mistral-5-flash"),
            ("mistral-5-nano", "mistral-5-nano"),
            ("mistral/mistral-5-nano", "mistral-5-nano"),
            ("mistral-5-0-nano", "mistral-5-nano"),
            ("mistral/mistral-5-0-nano", "mistral-5-nano"),
            ("codestral-latest", "codestral-latest"),
            ("mistral/codestral-latest", "codestral-latest"),
            ("codestral-2508", "codestral-latest"),
            ("mistral/codestral-2508", "codestral-latest"),
            ("ministral-8b-latest", "ministral-8b-latest"),
            ("mistral/ministral-8b-latest", "ministral-8b-latest"),
            ("ministral-8b-2512", "ministral-8b-latest"),
            ("mistral/ministral-8b-2512", "ministral-8b-latest"),
            ("ministral-3b-latest", "ministral-3b-latest"),
            ("mistral/ministral-3b-latest", "ministral-3b-latest"),
            ("ministral-3b-2512", "ministral-3b-latest"),
            ("mistral/ministral-3b-2512", "ministral-3b-latest"),
        ],
    )
    def test_matches_expected_model(self, model_id, expected_name, real_cache):
        matching = [
            e["model_name"]
            for e in real_cache
            if re.search(e["match_pattern"], model_id, re.IGNORECASE)
        ]
        assert matching == [expected_name], (
            f"{model_id} must match exactly the {expected_name} pattern, got {matching}"
        )
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)
        assert price is not None, f"Expected {model_id} to match {expected_name}"
        assert price[MATCHED_MODEL_NAME] == expected_name

    @pytest.mark.parametrize(
        "model_name, input_rate, output_rate, cache_read_rate",
        [
            ("mistral-large-latest", 0.0000007, 0.0000021, 0.00000007),
            ("mistral-large-2512", 0.0000005, 0.0000015, 0.00000005),
            ("mistral-small-latest", 0.00000015, 0.0000006, 0.000000015),
            ("mistral-5-flash", 0.00000021, 0.0000006, 0.000000025),
            ("mistral-5-nano", 0.000000105, 0.0000003, 0.0000000125),
            ("codestral-latest", 0.0000003, 0.0000009, 0.00000003),
            ("ministral-8b-latest", 0.00000015, 0.00000015, 0.000000015),
            ("ministral-3b-latest", 0.0000001, 0.0000001, 0.00000001),
        ],
    )
    def test_mistral_absolute_rates(self, model_name, input_rate, output_rate, cache_read_rate):
        entry = next((e for e in _standard_price_entries() if e["modelName"] == model_name), None)
        assert entry is not None, f"{model_name} missing from standard-model-prices.json"
        prices = entry["prices"]
        assert prices["input"] == pytest.approx(input_rate)
        assert prices["output"] == pytest.approx(output_rate)
        assert prices["cacheRead"] == pytest.approx(cache_read_rate)
        assert prices["cacheWrite"] is None

    def test_mistral_large_calculates_cost(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            result = calculate_cost("mistral-large-latest", "Hello world", "Hi there")

        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["output_tokens"] is not None
        assert result["output_tokens"] > 0
        assert result["cost"] is not None
        assert result["cost"] > 0

    def test_mistral_versioned_calculates_cost(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            result = calculate_cost("mistral-large-2512", "Hello world", "Hi there")

        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["output_tokens"] is not None
        assert result["output_tokens"] > 0
        assert result["cost"] is not None
        assert result["cost"] > 0


# (pattern owner, id it must not absorb): the sibling and OpenRouter's ID have their own prices.
MISTRAL_5_FLASH_NON_MATCHES = [
    ("mistral-5-flash", "mistral-5-nano"),
    ("mistral-5-flash", "mistralai/mistral-5-flash"),
    ("mistral-5-flash", "mistral-5-flash-fast"),
]


class TestMistral5FlashModelIds:
    @pytest.mark.parametrize("owner,model_id", MISTRAL_5_FLASH_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): the sibling and OpenRouter's ID have their own prices.
MISTRAL_5_NANO_NON_MATCHES = [
    ("mistral-5-nano", "mistral-5-flash"),
    ("mistral-5-nano", "mistralai/mistral-5-nano"),
    ("mistral-5-nano", "mistral-5-nano-fast"),
]


class TestMistral5NanoModelIds:
    @pytest.mark.parametrize("owner,model_id", MISTRAL_5_NANO_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


@patch("worker.tokens.pricing._load_cache", _mock_load_cache)
class TestCalculateCost:
    def test_known_model_with_text(self):
        result = calculate_cost("gpt-4o", "Hello world", "Hi there")
        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["output_tokens"] is not None
        assert result["output_tokens"] > 0
        assert result["total_tokens"] == result["input_tokens"] + result["output_tokens"]
        assert result["cost"] is not None
        assert result["cost"] > 0

    def test_none_text_gives_zero_tokens(self):
        result = calculate_cost("gpt-4o", None, None)
        assert result["input_tokens"] == 0
        assert result["output_tokens"] == 0
        assert result["total_tokens"] == 0
        assert result["cost"] == 0.0

    def test_unknown_model_no_cost(self):
        """Unknown model: tokens counted (fallback encoding), but cost is None."""
        result = calculate_cost("unknown-model", "Hello", "World")
        assert result["input_tokens"] is not None
        assert result["input_tokens"] > 0
        assert result["cost"] is None

    def test_empty_model_returns_all_none(self):
        result = calculate_cost("", "Hello", "World")
        assert result["input_tokens"] is None
        assert result["output_tokens"] is None
        assert result["total_tokens"] is None
        assert result["cost"] is None

    def test_cost_precision(self):
        """Verify Decimal math preserves precision."""
        result = calculate_cost("gpt-4o", "x" * 1000, "y" * 1000)
        assert result["cost"] is not None
        # Cost should be a reasonable float, not have floating-point artifacts
        cost_str = f"{result['cost']:.10f}"
        assert "999999" not in cost_str  # No floating-point weirdness


# ---------------------------------------------------------------------------
# Real-JSON tests — guard against pricing patterns drifting from real model IDs
# emitted by AWS Bedrock and Google Vertex AI (issue #877).
# ---------------------------------------------------------------------------


# (model_id, expected modelName) for IDs the worker must price correctly.
CLAUDE_BEDROCK_VERTEX_CASES = [
    # Fable 5 — plain, [1m] variant, anthropic/ prefix, Bedrock (no Vertex reversed-alias)
    ("claude-fable-5", "claude-fable-5"),
    ("claude-fable-5[1m]", "claude-fable-5"),
    ("anthropic/claude-fable-5", "claude-fable-5"),
    ("us.anthropic.claude-fable-5-20260701-v1:0", "claude-fable-5"),
    # Fable 5.1 / 5.2 — priced on their own entries, not the Fable 5 one
    ("claude-fable-5-1", "claude-fable-5-1"),
    ("claude-fable-5-1[1m]", "claude-fable-5-1"),
    ("anthropic/claude-fable-5-1", "claude-fable-5-1"),
    ("claude-fable-5-2", "claude-fable-5-2"),
    ("claude-fable-5-2[1m]", "claude-fable-5-2"),
    ("anthropic/claude-fable-5-2", "claude-fable-5-2"),
    # Opus 5 — plain, [1m] variant, anthropic/ prefix, Bedrock, Vertex
    ("claude-opus-5", "claude-opus-5"),
    ("claude-opus-5[1m]", "claude-opus-5"),
    ("anthropic/claude-opus-5", "claude-opus-5"),
    ("us.anthropic.claude-opus-5-20260728-v1:0", "claude-opus-5"),
    ("eu.anthropic.claude-opus-5-20260728-v1:0", "claude-opus-5"),
    ("claude-opus-5@20260728", "claude-opus-5"),
    ("claude-5-opus@20260728", "claude-opus-5"),
    # Opus 5.5 — plain, anthropic/ prefix, Bedrock bare and global profile
    ("claude-opus-5-5", "claude-opus-5-5"),
    ("anthropic/claude-opus-5-5", "claude-opus-5-5"),
    ("anthropic.claude-opus-5-5", "claude-opus-5-5"),
    ("global.anthropic.claude-opus-5-5", "claude-opus-5-5"),
    ("us.anthropic.claude-opus-5-5", "claude-opus-5-5"),
    ("eu.anthropic.claude-opus-5-5", "claude-opus-5-5"),
    ("jp.anthropic.claude-opus-5-5", "claude-opus-5-5"),
    ("au.anthropic.claude-opus-5-5", "claude-opus-5-5"),
    # Opus 4.8 — plain, [1m] variant, Bedrock, Vertex
    ("claude-opus-4-8", "claude-opus-4-8"),
    ("claude-opus-4-8[1m]", "claude-opus-4-8"),
    ("anthropic/claude-opus-4-8", "claude-opus-4-8"),
    ("us.anthropic.claude-opus-4-8-20260601-v1:0", "claude-opus-4-8"),
    ("eu.anthropic.claude-opus-4-8-20260601-v1:0", "claude-opus-4-8"),
    ("claude-4-8-opus@20260601", "claude-opus-4-8"),
    # Opus 4.7
    ("claude-opus-4-7", "claude-opus-4-7"),
    ("claude-opus-4-7[1m]", "claude-opus-4-7"),
    ("us.anthropic.claude-opus-4-7-20260514-v1:0", "claude-opus-4-7"),
    ("claude-4-7-opus@20260514", "claude-opus-4-7"),
    # Opus 4.6 — [1m] variant (previously missing)
    ("claude-opus-4-6[1m]", "claude-opus-4-6"),
    # Opus 4.5 — [1m] variant (previously missing)
    ("claude-opus-4-5[1m]", "claude-opus-4-5"),
    # Bedrock — with cross-region inference profile prefixes
    ("us.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5"),
    ("eu.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5"),
    ("apac.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5"),
    ("global.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5"),
    # Japan, Australia, and India profiles. Same price row as us/eu/apac/global.
    # Issue #2938; the India prefix was added on the issue after the report.
    ("jp.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5"),
    ("au.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5"),
    ("in.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5"),
    ("jp.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5"),
    ("au.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5"),
    ("jp.anthropic.claude-opus-4-8", "claude-opus-4-8"),
    ("in.anthropic.claude-opus-5", "claude-opus-5"),
    # Bedrock — no CRIS prefix
    ("anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5"),
    ("us.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5"),
    ("us.anthropic.claude-opus-4-5-20251101-v1:0", "claude-opus-4-5"),
    # Sonnet 5 — plain, Bedrock (CRIS + bare), Vertex (@date)
    ("claude-sonnet-5", "claude-sonnet-5"),
    ("anthropic/claude-sonnet-5", "claude-sonnet-5"),
    ("us.anthropic.claude-sonnet-5-20260601-v1:0", "claude-sonnet-5"),
    ("global.anthropic.claude-sonnet-5-20260601-v1:0", "claude-sonnet-5"),
    ("anthropic.claude-sonnet-5-20260601-v1:0", "claude-sonnet-5"),
    ("claude-sonnet-5@20260601", "claude-sonnet-5"),
    # Sonnet 5.5 — plain, anthropic/ prefix, Bedrock bare and global profile
    ("claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("anthropic/claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("global.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("ca.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("us.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("eu.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("jp.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("au.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("ca.anthropic.claude-haiku-5-5", "claude-haiku-5-5"),
    # Sonnet 4.6 — [1m] variant (Claude Code's 1M-context model id)
    ("claude-sonnet-4-6[1m]", "claude-sonnet-4-6"),
    ("anthropic/claude-sonnet-4-6[1m]", "claude-sonnet-4-6"),
    ("us.anthropic.claude-sonnet-4-6-20251015-v1:0", "claude-sonnet-4-6"),
    ("us.anthropic.claude-opus-4-6-20251015-v1:0", "claude-opus-4-6"),
    ("us.anthropic.claude-sonnet-4-20250514-v1:0", "claude-sonnet-4"),
    ("claude-sonnet-4-0", "claude-sonnet-4"),
    ("anthropic/claude-sonnet-4-0", "claude-sonnet-4"),
    ("us.anthropic.claude-3-5-sonnet-20241022-v2:0", "claude-3-5-sonnet"),
    ("anthropic.claude-3-5-sonnet-20241022-v2:0", "claude-3-5-sonnet"),
    ("us.anthropic.claude-3-5-haiku-20241022-v1:0", "claude-3-5-haiku"),
    ("anthropic.claude-3-opus-20240229-v1:0", "claude-3-opus"),
    ("anthropic.claude-3-sonnet-20240229-v1:0", "claude-3-sonnet"),
    ("anthropic.claude-3-haiku-20240307-v1:0", "claude-3-haiku"),
    # Number-first 4.x aliases, also accepted alongside the IDs Vertex AI serves
    ("claude-4-5-haiku@20251001", "claude-haiku-4-5"),
    ("claude-4-5-sonnet@20250929", "claude-sonnet-4-5"),
    ("claude-4-5-opus@20251101", "claude-opus-4-5"),
    ("claude-4-6-sonnet@20251015", "claude-sonnet-4-6"),
    ("claude-4-6-opus@20251015", "claude-opus-4-6"),
    ("claude-4-sonnet@20250514", "claude-sonnet-4"),
    # Vertex AI — the IDs Agent Platform actually serves: Anthropic order, @date
    ("claude-haiku-4-5@20251001", "claude-haiku-4-5"),
    ("claude-sonnet-4-5@20250929", "claude-sonnet-4-5"),
    ("claude-opus-4-5@20251101", "claude-opus-4-5"),
    ("claude-sonnet-4@20250514", "claude-sonnet-4"),
    # Vertex AI — 3.x families keep number-first ordering, @date separator
    ("claude-3-5-sonnet@20241022", "claude-3-5-sonnet"),
    ("claude-3-5-haiku@20241022", "claude-3-5-haiku"),
    ("claude-opus-4-1-20250805", "claude-opus-4-1"),
    ("eu.anthropic.claude-opus-4-1-20250805-v1:0", "claude-opus-4-1"),
    ("claude-opus-4-1@20250805", "claude-opus-4-1"),
]


class TestClaudeBedrockAndVertexIds:
    @pytest.mark.parametrize("model_id,expected_name", CLAUDE_BEDROCK_VERTEX_CASES)
    def test_matches_expected_family(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)
        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price

        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different family than {expected_name}"
        )

    @pytest.mark.parametrize(
        "model_id,own",
        [
            (prefix + e["modelName"], e["modelName"])
            for e in _standard_price_entries()
            for prefix in (
                [
                    "",
                    "anthropic/",
                    "anthropic.",
                    "global.anthropic.",
                    "apac.anthropic.",
                    "eu.anthropic.",
                    "us.anthropic.",
                ]
                if e["provider"] == "anthropic"
                else [""]
            )
        ],
    )
    def test_no_other_pattern_matches_a_models_own_id(self, real_cache, model_id, own):
        # Lookup is first-match, so a broad suffix silently prices the next point release.
        others = [
            e["model_name"]
            for e in real_cache
            if e["model_name"] != own and re.search(e["match_pattern"], model_id, re.IGNORECASE)
        ]
        assert others == [], f"{model_id} also matched {others}"
        if model_id == own:
            pattern = next(e["match_pattern"] for e in real_cache if e["model_name"] == own)
            assert re.search(pattern, own, re.IGNORECASE), f"{own} misses its own pattern"

    @pytest.mark.parametrize(
        "model_name,rates",
        [
            # input, output, cacheRead, cacheWrite, cacheWrite1h.
            ("claude-fable-5", (1e-5, 5e-5, 1e-6, 1.25e-5, 2e-5)),
            # Mythos 5: https://platform.claude.com/docs/en/about-claude/pricing
            ("claude-mythos-5", (1e-5, 5e-5, 1e-6, 1.25e-5, 2e-5)),
            # Fable 5.1 / 5.2 read cache at 0.025x input.
            ("claude-fable-5-1", (1e-5, 5e-5, 2.5e-7, 1.25e-5, 2e-5)),
            # Mythos 5.1: https://platform.claude.com/docs/en/about-claude/pricing
            ("claude-mythos-5-1", (1e-5, 5e-5, 2.5e-7, 1.25e-5, 2e-5)),
            ("claude-fable-5-2", (8e-6, 4e-5, 2e-7, 1e-5, 1.6e-5)),
            # Opus 5.5 and Sonnet 5.5 read cache at 0.05x input.
            ("claude-opus-5-5", (4e-6, 2e-5, 2e-7, 5e-6, 8e-6)),
            ("claude-sonnet-5-5", (2e-6, 1e-5, 1e-7, 2.5e-6, 4e-6)),
            # Sonnet 5 kept its $2/$10 launch price; the planned $3/$15 never happened.
            ("claude-sonnet-5", (2e-6, 1e-5, 2e-7, 2.5e-6, 4e-6)),
            ("claude-opus-4-1", (1.5e-5, 7.5e-5, 1.5e-6, 1.875e-5, 3e-5)),
        ],
    )
    def test_published_rates(self, model_name, rates):
        entry = next(e for e in _standard_price_entries() if e["modelName"] == model_name)
        keys = ("input", "output", "cacheRead", "cacheWrite", "cacheWrite1h")
        assert entry["prices"] == pytest.approx(dict(zip(keys, rates)))

    def test_unrelated_model_still_none(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert get_model_price("totally-not-a-real-model-2099") is None


# (pattern owner, id it must not absorb): neighbouring Mythos IDs and the Bedrock mantle form stay unmatched.
CLAUDE_MYTHOS_5_NON_MATCHES = [
    ("claude-mythos-5", "claude-mythos-5-1"),
    ("claude-mythos-5", "claude-mythos-5-2"),
    ("claude-mythos-5", "claude-mythos-preview"),
    ("claude-mythos-5", "bedrock_mantle/anthropic.claude-mythos-5"),
]


class TestClaudeMythos5Ids:
    @pytest.mark.parametrize("owner,model_id", CLAUDE_MYTHOS_5_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )

    @pytest.mark.parametrize("model_id", ["bedrock_mantle/anthropic.claude-mythos-5"])
    def test_bedrock_mantle_ids_stay_unpriced(self, real_cache, model_id):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert get_model_price(model_id) is None


# Regional Bedrock profiles (us/eu/apac/jp/au/in) for Claude 4.5 and later are
# billed at 1.1x the global endpoint. global. and a bare id stay on the card.
# India is the same kind of profile as Japan and Australia.
_RATE_KEYS = ("input", "output", "cacheRead", "cacheWrite", "cacheWrite1h")
# Claude rows that take Bedrock regional ids but bill the global rate. Every
# other row that takes them is Claude 4.5 or later and must carry the premium.
_BASE_RATE_MODELS = frozenset(
    {
        "claude-3-haiku",
        "claude-3-sonnet",
        "claude-3-opus",
        "claude-3-5-haiku",
        "claude-3-5-sonnet",
        "claude-sonnet-4",
        "claude-opus-4-1",
    }
)


class TestBedrockRegionalPremium:
    @pytest.mark.parametrize(
        "model_id,expected_name",
        [
            ("us.anthropic.claude-sonnet-4-6", "claude-sonnet-4-6"),
            ("us.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5"),
        ],
    )
    def test_later_sonnet_resolves_to_its_own_row_in_name_order(
        self, real_cache, model_id, expected_name
    ):
        # The worker loads rows ORDER BY model_name. claude-sonnet-4 sorts before
        # 4.5 and 4.6, so a pattern wide enough to match those ids would put
        # the premium on the wrong card.
        ordered = sorted(real_cache, key=lambda entry: entry["model_name"])
        with patch("worker.tokens.pricing._load_cache", lambda: ordered):
            price = get_model_price(model_id)
        assert price is not None
        assert price[MATCHED_MODEL_NAME] == expected_name

    @pytest.mark.parametrize("prefix", _REGIONAL_PREFIXES)
    def test_regional_profile_is_ten_percent_over_global(self, real_cache, prefix):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            base = get_model_price("global.anthropic.claude-haiku-5-5")
            regional = get_model_price(f"{prefix}.anthropic.claude-haiku-5-5")
        assert base is not None and regional is not None
        for key in _RATE_KEYS:
            assert regional[key] == pytest.approx(base[key] * 1.1), key

    def test_global_bare_and_sonnet_4_stay_on_the_card(self, real_cache):
        sonnet46 = next(e for e in real_cache if e["model_name"] == "claude-sonnet-4-6")
        sonnet4 = next(e for e in real_cache if e["model_name"] == "claude-sonnet-4")
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            global_price = get_model_price("global.anthropic.claude-sonnet-4-6")
            bare = get_model_price("claude-sonnet-4-6")
            old = get_model_price("us.anthropic.claude-sonnet-4-20250514-v1:0")
        assert global_price["input"] == sonnet46["prices"]["input"]
        assert bare["input"] == sonnet46["prices"]["input"]
        assert old["input"] == sonnet4["prices"]["input"]

    @pytest.mark.parametrize(
        ("scope", "profile"),
        [
            ("aws:bedrock:us-east-1:123456789012", "us.anthropic.claude-opus-5-5"),
            ("aws:bedrock:ap-south-1:123456789012", "global.anthropic.claude-opus-5-5"),
            (
                "aws:bedrock:eu-west-1:123456789012",
                "eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
            ),
            ("aws-us-gov:bedrock:us-gov-west-1:123456789012", "us-gov.anthropic.claude-opus-4-8"),
            # The region, the account, or both can be empty.
            ("aws:bedrock:us-east-1:", "us.anthropic.claude-opus-5-5"),
            ("aws:bedrock::123456789012", "us.anthropic.claude-opus-5-5"),
            ("aws:bedrock::", "us.anthropic.claude-opus-5-5"),
        ],
    )
    def test_inference_profile_arn_is_priced_as_its_profile_id(self, real_cache, scope, profile):
        with patch("worker.tokens.pricing._load_cache", return_value=real_cache):
            by_id = get_model_price(profile)
            by_arn = get_model_price(f"arn:{scope}:inference-profile/{profile}")
        assert by_id is not None
        assert by_arn == by_id

    @pytest.mark.parametrize(
        "arn",
        [
            # Names no model, only a generated ID.
            "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6",
            "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.example.unknown-model",
            "arn:aws:s3:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5",
        ],
    )
    def test_arn_that_names_no_priced_profile_stays_unpriced(self, real_cache, arn):
        with patch("worker.tokens.pricing._load_cache", return_value=real_cache):
            assert get_model_price(arn) is None

    def test_us_sonnet_4_6_input_is_the_published_regional_rate(self, real_cache):
        # $3/MTok global input, plus the 10% regional premium: $3.30/MTok.
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price("us.anthropic.claude-sonnet-4-6")
        assert price is not None
        assert price["input"] == pytest.approx(3.3e-6)

    @pytest.mark.parametrize(
        "model_id,rates",
        [
            ("ca.anthropic.claude-sonnet-5-5", (2.2e-6, 1.1e-5, 1.1e-7, 2.75e-6, 4.4e-6)),
            ("ca.anthropic.claude-haiku-5-5", (1.1e-7, 5.5e-7, 1.1e-8, 1.375e-7, 2.2e-7)),
        ],
    )
    def test_canada_profiles_bill_the_published_rates(self, real_cache, model_id, rates):
        # AWS's on-demand price list for ca-central-1, standard tier.
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)
        assert price is not None
        keys = ("input", "output", "cacheRead", "cacheWrite", "cacheWrite1h")
        assert tuple(price[key] for key in keys) == pytest.approx(rates)

    @pytest.mark.parametrize(
        "model_id,input_rate,output_rate,cache_read_rate",
        [
            ("us.anthropic.claude-opus-5-5", 4.4e-6, 2.2e-5, 2.2e-7),
            ("apac.anthropic.claude-opus-5-5", 4.4e-6, 2.2e-5, 2.2e-7),
            ("us.anthropic.claude-opus-5-6", 4.4e-6, 2.2e-5, 2.2e-7),
            ("au.anthropic.claude-opus-4-6-v1", 5.5e-6, 2.75e-5, 5.5e-7),
            ("apac.anthropic.claude-sonnet-5-5", 2.2e-6, 1.1e-5, 1.1e-7),
            ("us.anthropic.claude-sonnet-5-6", 2.2e-6, 1.1e-5, 1.1e-7),
            ("in.anthropic.claude-sonnet-5-6", 2.2e-6, 1.1e-5, 1.1e-7),
            ("us.openai.gpt-5.5", 5.5e-6, 3.3e-5, 5.5e-7),
            ("eu.anthropic.claude-fable-5-2", 8.8e-6, 4.4e-5, 2.2e-7),
            ("in.openai.gpt-5.6-terra", 2.2e-6, 1.32e-5, 2.2e-7),
            ("eu.anthropic.claude-mythos-5-2", 8.8e-6, 4.4e-5, 2.2e-7),
            ("us.openai.gpt-6-sol", 2.2e-6, 1.1e-5, 2.2e-7),
            ("us.openai.gpt-6.2-cyber", 4.4e-5, 2.2e-4, 2.2e-6),
            ("us.anthropic.claude-mythos-5", 1.1e-5, 5.5e-5, 1.1e-6),
            ("us.xai.grok-4.7", 2.2e-6, 6.6e-6, 5.5e-7),
        ],
    )
    def test_regional_profiles_bill_the_published_rates(
        self, real_cache, model_id, input_rate, output_rate, cache_read_rate
    ):
        # AWS's on-demand price list, regional standard tier.
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)
        assert price is not None
        assert price["input"] == pytest.approx(input_rate)
        assert price["output"] == pytest.approx(output_rate)
        assert price["cacheRead"] == pytest.approx(cache_read_rate)

    def test_a_cleared_premium_of_zero_stays_on_the_card(self):
        from worker.tokens.pricing import _rates_for

        card = {"input": 3e-6, "output": 1.5e-5}
        priced = _rates_for(
            {"prices": card, "regional_premium": 0},
            "us.anthropic.claude-sonnet-4-6",
        )
        assert priced["input"] == card["input"]

    def test_catalogue_region_prefixes_match_the_premium_constant(self):
        # A prefix in a pattern that the constant does not list is billed at
        # the global rate and nothing fails. global. is in the patterns and
        # must stay off the premium.
        allowed = set(_REGIONAL_PREFIXES) | {"global"}
        seen = set()
        group = re.compile(r"\(((?:[a-z]+\\\.\|)+[a-z]+\\\.)\)")
        for entry in _standard_price_entries():
            for match in group.finditer(entry["matchPattern"]):
                for part in match.group(1).split("|"):
                    prefix = part.replace("\\.", "")
                    assert prefix in allowed, (entry["modelName"], prefix)
                    if prefix != "global":
                        seen.add(prefix)
        assert seen == set(_REGIONAL_PREFIXES)

    def test_every_later_regional_claude_row_carries_the_premium(self):
        for entry in _standard_price_entries():
            if re.search(r"\bus\\\.", entry["matchPattern"]):
                expected = None if entry["modelName"] in _BASE_RATE_MODELS else 1.1
                assert entry.get("regionalPremium") == expected, entry["modelName"]


# ---------------------------------------------------------------------------
# Fast-mode variant + dot-notation model ids.
# Some gateways spell versions with dots (claude-opus-4.8) and expose fast
# mode as a distinct -fast slug billed at 2x standard.
# ---------------------------------------------------------------------------


CLAUDE_FAST_AND_DOT_CASES = [
    # Mythos 5
    ("claude-mythos-5", "claude-mythos-5"),
    ("claude-mythos-5[1m]", "claude-mythos-5"),
    ("anthropic/claude-mythos-5", "claude-mythos-5"),
    ("us.anthropic.claude-mythos-5", "claude-mythos-5"),
    # Fast mode — gateway slug, bare dot form, dashed canonical form
    ("anthropic/claude-opus-5-fast", "claude-opus-5-fast"),
    ("claude-opus-5-fast", "claude-opus-5-fast"),
    ("anthropic/claude-opus-5-5-fast", "claude-opus-5-5-fast"),
    ("claude-opus-5-5-fast", "claude-opus-5-5-fast"),
    # Mythos 5.1 — plain, [1m] variant, anthropic/ prefix, Bedrock global profile
    ("claude-mythos-5-1", "claude-mythos-5-1"),
    ("claude-mythos-5-1[1m]", "claude-mythos-5-1"),
    ("anthropic/claude-mythos-5-1", "claude-mythos-5-1"),
    ("global.anthropic.claude-mythos-5-1", "claude-mythos-5-1"),
    ("us.anthropic.claude-mythos-5-1", "claude-mythos-5-1"),
    ("anthropic/claude-opus-4.8-fast", "claude-opus-4-8-fast"),
    ("claude-opus-4.8-fast", "claude-opus-4-8-fast"),
    ("claude-opus-4-8-fast", "claude-opus-4-8-fast"),
    # Dot notation on current-gen first-party ids
    ("anthropic/claude-opus-4.8", "claude-opus-4-8"),
    ("claude-opus-4.8", "claude-opus-4-8"),
    ("claude-opus-4.8[1m]", "claude-opus-4-8"),
    # Fable 5.1 — OpenRouter's dotted slug and Bedrock's global profile
    ("anthropic/claude-fable-5.1", "claude-fable-5-1"),
    ("global.anthropic.claude-fable-5-1", "claude-fable-5-1"),
    ("us.anthropic.claude-fable-5-1", "claude-fable-5-1"),
    ("claude-opus-4.7", "claude-opus-4-7"),
    ("claude-opus-4.6", "claude-opus-4-6"),
    ("global.anthropic.claude-opus-4-6-v1", "claude-opus-4-6"),
    ("us.anthropic.claude-opus-4-6-v1", "claude-opus-4-6"),
    ("eu.anthropic.claude-opus-4-6-v1", "claude-opus-4-6"),
    ("au.anthropic.claude-opus-4-6-v1", "claude-opus-4-6"),
    ("claude-opus-4.5", "claude-opus-4-5"),
    ("anthropic/claude-sonnet-4.6", "claude-sonnet-4-6"),
    ("claude-sonnet-4.6[1m]", "claude-sonnet-4-6"),
    ("claude-sonnet-4.5", "claude-sonnet-4-5"),
    ("claude-haiku-4.5", "claude-haiku-4-5"),
    # OpenRouter 5.5 ids use a dotted version; these must hit only the 5.5 row
    ("claude-opus-5.5", "claude-opus-5-5"),
    ("anthropic/claude-opus-5.5", "claude-opus-5-5"),
    ("apac.anthropic.claude-opus-5-5", "claude-opus-5-5"),
    # Opus 5.6 — plain, [1m] variant, dotted and gateway ids, Bedrock global and regional profiles
    ("claude-opus-5-6", "claude-opus-5-6"),
    ("claude-opus-5-6[1m]", "claude-opus-5-6"),
    ("claude-opus-5.6", "claude-opus-5-6"),
    ("anthropic/claude-opus-5-6", "claude-opus-5-6"),
    ("anthropic/claude-opus-5.6", "claude-opus-5-6"),
    ("global.anthropic.claude-opus-5-6", "claude-opus-5-6"),
    ("us.anthropic.claude-opus-5-6", "claude-opus-5-6"),
    ("claude-sonnet-5.5", "claude-sonnet-5-5"),
    ("anthropic/claude-sonnet-5.5", "claude-sonnet-5-5"),
    ("apac.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"),
    # Sonnet 5.6 — plain, [1m] variant, dotted and gateway ids, Bedrock global and regional profiles
    ("claude-sonnet-5-6", "claude-sonnet-5-6"),
    ("claude-sonnet-5-6[1m]", "claude-sonnet-5-6"),
    ("claude-sonnet-5.6", "claude-sonnet-5-6"),
    ("anthropic/claude-sonnet-5-6", "claude-sonnet-5-6"),
    ("anthropic/claude-sonnet-5.6", "claude-sonnet-5-6"),
    ("global.anthropic.claude-sonnet-5-6", "claude-sonnet-5-6"),
    ("us.anthropic.claude-sonnet-5-6", "claude-sonnet-5-6"),
    ("in.anthropic.claude-sonnet-5-6", "claude-sonnet-5-6"),
    # Fable 5.2 — OpenRouter's dotted slug and Bedrock's global profile
    ("anthropic/claude-fable-5.2", "claude-fable-5-2"),
    ("global.anthropic.claude-fable-5-2", "claude-fable-5-2"),
    ("us.anthropic.claude-fable-5-2", "claude-fable-5-2"),
    ("eu.anthropic.claude-fable-5-2", "claude-fable-5-2"),
    # Mythos 5.2 — bare, gateway slug and Bedrock global ids
    ("claude-mythos-5-2", "claude-mythos-5-2"),
    ("claude-mythos-5-2[1m]", "claude-mythos-5-2"),
    ("anthropic/claude-mythos-5-2", "claude-mythos-5-2"),
    ("global.anthropic.claude-mythos-5-2", "claude-mythos-5-2"),
    ("us.anthropic.claude-mythos-5-2", "claude-mythos-5-2"),
    ("eu.anthropic.claude-mythos-5-2", "claude-mythos-5-2"),
    # Fast mode on Opus 4.7 — separately priced at 6x standard (not 4.8's 2x)
    ("anthropic/claude-opus-4.7-fast", "claude-opus-4-7-fast"),
    ("claude-opus-4-7-fast", "claude-opus-4-7-fast"),
    # Dot notation on legacy 3.x first-party ids
    ("anthropic/claude-3.5-sonnet", "claude-3-5-sonnet"),
    ("claude-3.5-haiku", "claude-3-5-haiku"),
]


CLAUDE_MYTHOS_5_2_NON_MATCHES = [
    ("claude-mythos-5-2", "claude-mythos-5-1"),
    ("claude-mythos-5-2", "claude-mythos-5-2-fast"),
    # Bedrock bills the in-region id at 8.8 / 44, not the row's 8 / 40.
    ("claude-mythos-5-2", "anthropic.claude-mythos-5-2"),
]


class TestClaude3OpusPublishedPrices:
    """Assert the rates Anthropic published for Claude 3 Opus
    (https://www.anthropic.com/news/claude-3-family and
    https://www.anthropic.com/news/prompt-caching). The 1-hour cache write is 2x input."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "claude-3-opus")
        assert entry["prices"]["input"] == pytest.approx(1.5e-05)  # $15 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(7.5e-05)  # $75 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(1.5e-06)  # $1.50 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1.875e-05)  # $18.75 / 1M tokens
        assert entry["prices"]["cacheWrite1h"] == pytest.approx(3e-05)  # $30 / 1M tokens


class TestClaudeMythos52PublishedPrices:
    """Assert the provider-published rates directly
    (https://platform.claude.com/docs/en/about-claude/pricing)."""

    def test_published_rates(self, real_cache):
        entry = next(e for e in real_cache if e["model_name"] == "claude-mythos-5-2")
        assert entry["prices"]["input"] == pytest.approx(8e-06)  # $8 / 1M tokens
        assert entry["prices"]["output"] == pytest.approx(4e-05)  # $40 / 1M tokens
        assert entry["prices"]["cacheRead"] == pytest.approx(2e-07)  # $0.20 / 1M tokens
        assert entry["prices"]["cacheWrite"] == pytest.approx(1e-05)  # $10 / 1M tokens
        assert entry["prices"]["cacheWrite1h"] == pytest.approx(1.6e-05)  # $16 / 1M tokens

    @pytest.mark.parametrize("owner,model_id", CLAUDE_MYTHOS_5_2_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


class TestClaudeFastAndDotNotationIds:
    @pytest.mark.parametrize("model_id,expected_name", CLAUDE_FAST_AND_DOT_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)
        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    @pytest.mark.parametrize("model_id,expected_name", CLAUDE_FAST_AND_DOT_CASES)
    def test_matches_exactly_one_entry(self, real_cache, model_id, expected_name):
        matching = [
            e["model_name"]
            for e in real_cache
            if re.search(e["match_pattern"], model_id, re.IGNORECASE)
        ]
        assert matching == [expected_name], (
            f"{model_id} must match exactly the {expected_name} pattern, got {matching}"
        )

    @pytest.mark.parametrize("model_name", ["claude-opus-4-8", "claude-opus-5", "claude-opus-5-5"])
    def test_fast_prices_are_double_standard(self, real_cache, model_name):
        fast = next(e for e in real_cache if e["model_name"] == f"{model_name}-fast")
        std = next(e for e in real_cache if e["model_name"] == model_name)
        for key in ("input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"):
            assert fast["prices"][key] == pytest.approx(std["prices"][key] * 2), key

    def test_opus_4_7_fast_is_6x_not_copied_from_4_8(self, real_cache):
        fast = next(e for e in real_cache if e["model_name"] == "claude-opus-4-7-fast")
        std = next(e for e in real_cache if e["model_name"] == "claude-opus-4-7")
        assert fast["prices"]["input"] == 3e-05  # $30 / MTok
        assert fast["prices"]["output"] == 15e-05  # $150 / MTok
        for key in ("input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"):
            assert fast["prices"][key] == pytest.approx(std["prices"][key] * 6), key

    def test_opus_4_6_has_no_fast_card(self, real_cache):
        # Opus 4.6 fast bills standard upstream; a 4.6 fast entry would over-charge.
        assert all(e["model_name"] != "claude-opus-4-6-fast" for e in real_cache)


# (pattern owner, id it must not absorb): Bedrock bills the GovCloud profiles of the
# 5.5 models above the regional rate, and OpenRouter's :batch at half.
CLAUDE_5_5_NON_MATCHES = [
    ("claude-opus-5-5", "us-gov.anthropic.claude-opus-5-5"),
    ("claude-opus-5-5", "anthropic/claude-opus-5.5:batch"),
    ("claude-sonnet-5-5", "us-gov.anthropic.claude-sonnet-5-5"),
    ("claude-sonnet-5-5", "anthropic/claude-sonnet-5.5:batch"),
]


class TestClaude55Ids:
    @pytest.mark.parametrize("owner,model_id", CLAUDE_5_5_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): neighbouring versions, fast mode (2x), and the
# Bedrock ids listed at other rates (in-region, GovCloud) or sold only at the global tier (EU).
CLAUDE_OPUS_5_6_NON_MATCHES = [
    ("claude-opus-5-6", "claude-opus-5-5"),
    ("claude-opus-5-6", "claude-opus-5-60"),
    ("claude-opus-5-6", "claude-opus-5-6-fast"),
    ("claude-opus-5-6", "anthropic.claude-opus-5-6"),
    ("claude-opus-5-6", "us-gov.anthropic.claude-opus-5-6"),
    ("claude-opus-5-6", "eu.anthropic.claude-opus-5-6"),
]


class TestClaudeOpus56Model:
    """Pins the row to Anthropic's published Opus 5.6 rates.

    Source: https://platform.claude.com/docs/en/about-claude/pricing
    """

    def test_published_rates(self):
        entry = next(e for e in _standard_price_entries() if e["modelName"] == "claude-opus-5-6")
        assert entry["prices"] == pytest.approx(
            {
                "input": 4e-6,
                "output": 2e-5,
                "cacheRead": 2e-7,
                "cacheWrite": 5e-6,
                "cacheWrite1h": 8e-6,
            }
        )

    @pytest.mark.parametrize("owner,model_id", CLAUDE_OPUS_5_6_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): neighbouring versions, a -fast suffix, and the
# Bedrock ids listed at other rates (in-region, GovCloud) or sold only at the global tier (EU).
CLAUDE_SONNET_5_6_NON_MATCHES = [
    ("claude-sonnet-5-6", "claude-sonnet-5-5"),
    ("claude-sonnet-5-6", "claude-sonnet-5-60"),
    ("claude-sonnet-5-6", "claude-sonnet-5-6-fast"),
    ("claude-sonnet-5-6", "anthropic.claude-sonnet-5-6"),
    ("claude-sonnet-5-6", "us-gov.anthropic.claude-sonnet-5-6"),
    ("claude-sonnet-5-6", "eu.anthropic.claude-sonnet-5-6"),
]


class TestClaudeSonnet56Model:
    """Pins the row to Anthropic's published Sonnet 5.6 rates.

    Source: https://platform.claude.com/docs/en/about-claude/pricing
    """

    def test_published_rates(self):
        entry = next(e for e in _standard_price_entries() if e["modelName"] == "claude-sonnet-5-6")
        assert entry["prices"] == pytest.approx(
            {
                "input": 2e-6,
                "output": 1e-5,
                "cacheRead": 1e-7,
                "cacheWrite": 2.5e-6,
                "cacheWrite1h": 4e-6,
            }
        )

    @pytest.mark.parametrize("owner,model_id", CLAUDE_SONNET_5_6_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# (pattern owner, id it must not absorb): the next Mythos version, and the Bedrock
# in-region ID AWS bills 10% over the global rate.
CLAUDE_MYTHOS_5_1_NON_MATCHES = [
    ("claude-mythos-5-1", "claude-mythos-5"),
    ("claude-mythos-5-1", "claude-mythos-5-2"),
    ("claude-mythos-5-1", "claude-mythos-5-1-fast"),
    ("claude-mythos-5-1", "anthropic.claude-mythos-5-1"),
]


class TestClaudeMythos51Ids:
    @pytest.mark.parametrize("owner,model_id", CLAUDE_MYTHOS_5_1_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, owner, model_id):
        entry = next(e for e in real_cache if e["model_name"] == owner)
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the {owner} pattern must not absorb {model_id}"
        )


# ---------------------------------------------------------------------------
# TypeSafe Jev. The pattern pins a literal dotted version and allows only a
# suffix after it, so it must not spill onto other jev-* ids.
# ---------------------------------------------------------------------------


JEV_CASES = [
    ("jev-1.13.0", "jev-1.13.0"),
    ("jev-1.13.0-preview", "jev-1.13.0"),
]

# ids the jev-1.13.0 pattern must leave alone: a future major and the floating
# alias, neither of which bills at the 1.13.0 rate.
JEV_NON_MATCHES = [
    "jev-2.0",
    "jev-latest",
]


class TestJevModelIds:
    @pytest.mark.parametrize("model_id,expected_name", JEV_CASES)
    def test_matches_expected_model(self, real_cache, model_id, expected_name):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(model_id)

        assert price is not None, f"{model_id} should match a pricing entry but returned None"
        assert "input" in price and "output" in price
        assert price[MATCHED_MODEL_NAME] == expected_name, (
            f"{model_id} matched a different entry than {expected_name}"
        )

    @pytest.mark.parametrize("model_id,expected_name", JEV_CASES)
    def test_matches_exactly_one_entry(self, real_cache, model_id, expected_name):
        matching = [
            e["model_name"]
            for e in real_cache
            if re.search(e["match_pattern"], model_id, re.IGNORECASE)
        ]
        assert matching == [expected_name], (
            f"{model_id} must match exactly the {expected_name} pattern, got {matching}"
        )

    @pytest.mark.parametrize("model_id", JEV_NON_MATCHES)
    def test_pattern_does_not_absorb_neighbouring_ids(self, real_cache, model_id):
        # Asserted against the jev-1.13.0 pattern itself rather than get_model_price, so
        # the guard keeps its meaning once these ids gain priced entries of their own.
        entry = next(e for e in real_cache if e["model_name"] == "jev-1.13.0")
        assert not re.search(entry["match_pattern"], model_id, re.IGNORECASE), (
            f"the jev-1.13.0 pattern must not absorb {model_id}"
        )

    def test_absolute_rates(self):
        # The id-matching tests pass against any price table, so pin the published
        # rates. Jev returns a judgment, not text, so TypeSafe bills no output tokens.
        entry = next((e for e in _standard_price_entries() if e["modelName"] == "jev-1.13.0"), None)
        assert entry is not None, "jev-1.13.0 missing from standard-model-prices.json"
        prices = entry["prices"]
        assert prices["input"] == pytest.approx(4.2e-08)  # $0.042 / MTok
        assert prices["output"] == 0
        assert prices["cacheRead"] is None
        assert prices["cacheWrite"] is None


def test_cost_from_buckets_prices_each_bucket_once():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    prices = {
        "input": 0.000003,
        "output": 0.000015,
        "cacheRead": 0.0000003,
        "cacheWrite": 0.00000375,
    }
    buckets = TokenBuckets(input_uncached=60, output=50, cache_read=900, cache_write=40)
    expected = 60 * 0.000003 + 50 * 0.000015 + 900 * 0.0000003 + 40 * 0.00000375
    assert cost_from_buckets(prices, buckets) == pytest.approx(expected)


def test_cost_from_buckets_treats_missing_cache_rates_as_zero():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    # Model with no cache rates (e.g. OpenAI has no cacheWrite).
    prices = {"input": 0.0000025, "output": 0.00001}
    buckets = TokenBuckets(input_uncached=100, output=50, cache_read=900, cache_write=0)
    expected = 100 * 0.0000025 + 50 * 0.00001  # cache_read priced at 0 (no rate)
    assert cost_from_buckets(prices, buckets) == pytest.approx(expected)


def test_cost_from_buckets_returns_none_without_prices():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    buckets = TokenBuckets(input_uncached=100, output=50, cache_read=0, cache_write=0)
    assert cost_from_buckets(None, buckets) is None
    assert cost_from_buckets({}, buckets) is None


def test_calculate_cost_matches_cost_from_buckets_for_text_path():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import calculate_cost, cost_from_buckets

    prices = {"input": 0.0000025, "output": 0.00001}
    with patch("worker.tokens.pricing.get_model_price", return_value=prices):
        result = calculate_cost("gpt-4o", "hello world", "hi there")

    in_tok = result["input_tokens"]
    out_tok = result["output_tokens"]
    expected = cost_from_buckets(
        prices, TokenBuckets(input_uncached=in_tok, output=out_tok, cache_read=0, cache_write=0)
    )
    assert result["cost"] == pytest.approx(expected)


def test_cost_breakdown_from_buckets_sums_to_cost_from_buckets():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_breakdown_from_buckets, cost_from_buckets

    prices = {
        "input": 0.000003,
        "output": 0.000015,
        "cacheRead": 0.0000003,
        "cacheWrite": 0.00000375,
    }
    buckets = TokenBuckets(input_uncached=2000, output=1500, cache_read=6000, cache_write=2000)
    breakdown = cost_breakdown_from_buckets(prices, buckets)
    assert breakdown == {
        "input_uncached_cost": pytest.approx(2000 * 0.000003),
        "cache_read_cost": pytest.approx(6000 * 0.0000003),
        "cache_write_cost": pytest.approx(2000 * 0.00000375),
        "output_cost": pytest.approx(1500 * 0.000015),
    }
    assert sum(breakdown.values()) == pytest.approx(cost_from_buckets(prices, buckets))


def test_cost_breakdown_from_buckets_treats_missing_cache_rates_as_zero():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_breakdown_from_buckets

    prices = {"input": 0.0000025, "output": 0.00001}  # OpenAI: no cache rates
    buckets = TokenBuckets(input_uncached=4000, output=1000, cache_read=4000, cache_write=0)
    breakdown = cost_breakdown_from_buckets(prices, buckets)
    assert breakdown["cache_read_cost"] == 0.0
    assert breakdown["cache_write_cost"] == 0.0
    assert breakdown["input_uncached_cost"] == pytest.approx(4000 * 0.0000025)
    assert breakdown["output_cost"] == pytest.approx(1000 * 0.00001)


def test_cost_breakdown_from_buckets_returns_none_without_prices():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_breakdown_from_buckets

    buckets = TokenBuckets(input_uncached=100, output=50)
    assert cost_breakdown_from_buckets(None, buckets) is None
    assert cost_breakdown_from_buckets({}, buckets) is None


# ---------------------------------------------------------------------------
# Cache-write 1-hour portion pricing. The portion is a sub-partition of the
# cache_write total: the 1-hour portion at its own rate, remainder at cacheWrite.
# ---------------------------------------------------------------------------

# opus-4.x-shaped rates: cacheWrite is the 5-minute / default rate (1.25x input);
# cacheWrite1h = 2x input.
TTL_PRICES = {
    "input": 0.000005,
    "output": 0.000025,
    "cacheRead": 0.0000005,
    "cacheWrite": 0.00000625,
    "cacheWrite1h": 0.00001,
}


def test_cache_write_1h_portion_prices_at_its_own_rate():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    # 900 write tokens: 600 @1h, 300 remainder (priced at cacheWrite).
    buckets = TokenBuckets(cache_write=900, cache_write_1h=600)
    expected = 300 * 0.00000625 + 600 * 0.00001
    assert cost_from_buckets(TTL_PRICES, buckets) == pytest.approx(expected)


def test_cache_write_remainder_prices_at_combined_rate():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    # 1000 write: 200 @1h, 800 remainder (priced at cacheWrite).
    buckets = TokenBuckets(cache_write=1000, cache_write_1h=200)
    expected = 200 * 0.00001 + 800 * 0.00000625
    assert cost_from_buckets(TTL_PRICES, buckets) == pytest.approx(expected)


def test_cost_from_buckets_caps_unreconciled_1h():
    # Defense-in-depth: _bucket_cost_terms is the single source of truth, so a
    # hand-built bucket that over-reports the 1-hour portion (1h > cache_write) must
    # still price at most the write total — never double-count.
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    over = TokenBuckets(cache_write=100, cache_write_1h=180)
    capped = TokenBuckets(cache_write=100, cache_write_1h=100)
    assert cost_from_buckets(TTL_PRICES, over) == pytest.approx(
        cost_from_buckets(TTL_PRICES, capped)
    )
    # Never exceeds pricing the whole write total at the 1h rate.
    assert cost_from_buckets(TTL_PRICES, over) <= 100 * TTL_PRICES["cacheWrite1h"]


def test_negative_cache_write_total_never_prices_negative():
    # A malformed negative total must clamp to 0, never produce a negative cost
    # (the total is clamped non-negative before the split math, matching the TS helper).
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    buckets = TokenBuckets(cache_write=-500, cache_write_1h=-200)
    assert cost_from_buckets(TTL_PRICES, buckets) == pytest.approx(0.0)


def test_negative_counts_never_price_negative_matches_ts():
    # Every count is clamped non-negative before pricing, so a fully-malformed bucket
    # prices to exactly 0 — identical to the TS helper's all-negative case. Guards the
    # Python<->TS parity invariant for negative inputs.
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    buckets = TokenBuckets(
        input_uncached=-100,
        output=-50,
        cache_read=-10,
        cache_write=-900,
        cache_write_1h=-1,
    )
    assert cost_from_buckets(TTL_PRICES, buckets) == pytest.approx(0.0)


def test_cache_write_1h_rate_of_zero_falls_back_to_combined_rate():
    # An explicit cacheWrite1h of 0 is treated as unset and falls back to cacheWrite,
    # matching the TS `|| cacheWriteRate` fallback so the two cost formulas agree.
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    prices = {"input": 0.000005, "output": 0.0, "cacheWrite": 0.00000625, "cacheWrite1h": 0.0}
    buckets = TokenBuckets(cache_write=100, cache_write_1h=40)
    # 40 @1h (-> cacheWrite, since cacheWrite1h is 0) + 60 remainder @cacheWrite.
    expected = 100 * 0.00000625
    assert cost_from_buckets(prices, buckets) == pytest.approx(expected)


def test_cache_write_1h_without_ttl_rate_matches_combined():
    # A 1-hour portion present but the model has no 1h rate (e.g. non-Anthropic): it
    # falls back to cacheWrite, so cost == the pre-split formula.
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    prices = {"input": 0.000003, "output": 0.0, "cacheWrite": 0.00000375}
    split = TokenBuckets(cache_write=500, cache_write_1h=150)
    combined = TokenBuckets(cache_write=500)
    assert cost_from_buckets(prices, split) == pytest.approx(cost_from_buckets(prices, combined))


def test_cache_write_1h_absent_is_byte_identical_to_today():
    # Regression guard: with no 1-hour portion, cache_write_cost == cache_write * cacheWrite.
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_breakdown_from_buckets

    buckets = TokenBuckets(input_uncached=10, output=5, cache_read=20, cache_write=300)
    breakdown = cost_breakdown_from_buckets(TTL_PRICES, buckets)
    assert breakdown["cache_write_cost"] == pytest.approx(300 * 0.00000625)


def test_cache_write_1h_breakdown_still_sums_to_total():
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_breakdown_from_buckets, cost_from_buckets

    buckets = TokenBuckets(
        input_uncached=100,
        output=50,
        cache_read=200,
        cache_write=300,
        cache_write_1h=180,
    )
    breakdown = cost_breakdown_from_buckets(TTL_PRICES, buckets)
    assert sum(breakdown.values()) == pytest.approx(cost_from_buckets(TTL_PRICES, buckets))
    # cache_write_cost stays one canonical term: the 1-hour portion is priced inside it,
    # never added as extra keys, so the total can't double-count.
    assert set(breakdown) == {
        "input_uncached_cost",
        "cache_read_cost",
        "cache_write_cost",
        "output_cost",
    }


def test_anthropic_entries_have_2x_input_1h_cache_rate():
    # Every Anthropic entry that has a cache-write rate must carry a 1h rate equal
    # to 2x its input rate (Anthropic's platform pricing for 1-hour cache writes).
    anthropic = [e for e in _standard_price_entries() if e.get("provider") == "anthropic"]
    assert anthropic, "expected anthropic entries in the price table"
    for entry in anthropic:
        prices = entry["prices"]
        if prices.get("cacheWrite") is None:
            continue
        assert "cacheWrite1h" in prices, f"{entry['modelName']} missing cacheWrite1h"
        assert prices["cacheWrite1h"] == pytest.approx(prices["input"] * 2), entry["modelName"]


def test_the_price_check_picks_the_row_the_worker_prices_with(real_cache):
    # scripts/model_prices repeats get_model_price's row lookup to check the price file,
    # so both must pick the same row for every kind of ID.
    from scripts.model_prices.checks import lookup

    ids = [
        # Exact names, one an earlier row's pattern also matches, and one in another case.
        "gpt-5.5",
        "claude-sonnet-5-5",
        "claude-sonnet-4-5",
        "gemini-2.5-pro",
        "GPT-5.5",
        # Pattern matches: a provider prefix, a date, [1m].
        "openai/gpt-5.5",
        "gpt-5.5-2026-04-23",
        "gpt-4o-2024-08-06",
        "claude-sonnet-4-5-20250929",
        "claude-opus-4-6[1m]",
        # Dash spellings of a dotted version, and the reverse.
        "gpt-5-5",
        "claude-sonnet-5.5",
        # IDs other hosts serve a model under.
        "anthropic/claude-sonnet-4.5",
        "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        "deepseek/deepseek-v4-pro",
        "eu.anthropic.claude-sonnet-5-5",
        # An unknown ID.
        "not-a-model",
    ]
    # The worker reads rows ordered by model name.
    cache = sorted(real_cache, key=lambda entry: entry["model_name"])
    with patch("worker.tokens.pricing._load_cache", lambda: cache):
        worker = {
            model_id: (get_model_price(model_id) or {}).get(MATCHED_MODEL_NAME) for model_id in ids
        }
    rows = _standard_price_entries()
    script = {model_id: (lookup(rows, model_id) or {}).get("modelName") for model_id in ids}

    assert script == worker
    assert sum(name is not None for name in worker.values()) > len(ids) // 2


def _priced(model: str, **counts: int) -> float:
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    cost = cost_from_buckets(get_model_price(model), TokenBuckets(**counts))
    assert cost is not None
    return cost


class TestLongContextTiers:
    """Over the prompt threshold the whole request uses the long card.

    The prompt is uncached input plus cache read plus cache write. The boundary
    itself stays on the short card; one token past it switches.
    """

    def test_haiku_5_5_over_100k_is_the_published_long_rate(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced(
                "claude-haiku-5-5", input_uncached=150_000, output=2_000
            ) == pytest.approx(0.08)

    def test_haiku_5_5_boundary(self, real_cache):
        short = 0.0000001
        long = 0.0000005
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced("claude-haiku-5-5", input_uncached=100_000) == pytest.approx(
                100_000 * short
            )
            assert _priced("claude-haiku-5-5", input_uncached=100_001) == pytest.approx(
                100_001 * long
            )

    def test_a_regional_haiku_long_prompt_keeps_the_premium(self, real_cache):
        long = 0.0000005
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced(
                "us.anthropic.claude-haiku-5-5", input_uncached=150_000
            ) == pytest.approx(150_000 * long * 1.1)
            assert _priced(
                "global.anthropic.claude-haiku-5-5", input_uncached=150_000
            ) == pytest.approx(150_000 * long)

    def test_gpt_5_6_sol_over_272k_is_double_input_and_one_and_a_half_output(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            # $10/MTok input and $45/MTok output: 2x and 1.5x the $5/$30 card.
            assert _priced("gpt-5.6-sol", input_uncached=300_000, output=10_000) == pytest.approx(
                3.45
            )
            assert _priced(
                "gpt-5.6-sol", input_uncached=300_000, cache_read=1_000, cache_write=1_000
            ) == pytest.approx(300_000 * 0.00001 + 1_000 * 0.000001 + 1_000 * 0.0000125)

    @pytest.mark.parametrize(
        "model",
        ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
    )
    def test_gpt_5_6_family_boundary(self, real_cache, model):
        card = next(e for e in real_cache if e["model_name"] == model)["prices"]
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced(model, input_uncached=272_000) == pytest.approx(272_000 * card["input"])
            assert _priced(model, input_uncached=272_001) == pytest.approx(
                272_001 * card["input"] * 2
            )

    def test_gpt_5_6_cyber_has_no_long_card(self, real_cache):
        # OpenAI publishes no long-context rate and caps input at 272K tokens.
        entry = next(e for e in _standard_price_entries() if e["modelName"] == "gpt-5.6-cyber")
        assert "longContext" not in entry
        card = next(e for e in real_cache if e["model_name"] == "gpt-5.6-cyber")["prices"]
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced("gpt-5.6-cyber", input_uncached=272_001) == pytest.approx(
                272_001 * card["input"]
            )

    def test_prompt_counts_cache_tokens_toward_the_threshold(self, real_cache):
        # 90k uncached + 10k cache read is the boundary. One more cache read crosses it.
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            at = _priced("claude-haiku-5-5", input_uncached=90_000, cache_read=10_000)
            over = _priced("claude-haiku-5-5", input_uncached=90_000, cache_read=10_001)
        assert at == pytest.approx(90_000 * 0.0000001 + 10_000 * 0.00000001)
        assert over == pytest.approx(90_000 * 0.0000005 + 10_001 * 0.00000005)

    def test_cache_write_crosses_the_threshold(self, real_cache):
        # 90k uncached + 10k cache write is the boundary. One more write crosses it,
        # and the write tokens themselves move onto the long card.
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            at = _priced("claude-haiku-5-5", input_uncached=90_000, cache_write=10_000)
            over = _priced("claude-haiku-5-5", input_uncached=90_000, cache_write=10_001)
        assert at == pytest.approx(90_000 * 0.0000001 + 10_000 * 0.000000125)
        assert over == pytest.approx(90_000 * 0.0000005 + 10_001 * 0.000000625)

    def test_load_cache_nests_long_rows_and_keeps_a_zero_rate(self, monkeypatch):
        from decimal import Decimal

        rows = [
            (
                "claude-haiku-5-5",
                "(?i)^claude-haiku-5-5$",
                Decimal("1.1"),
                100_000,
                "input",
                Decimal("0.0000001"),
            ),
            (
                "claude-haiku-5-5",
                "(?i)^claude-haiku-5-5$",
                Decimal("1.1"),
                100_000,
                "input_long",
                Decimal("0"),
            ),
            ("claude-haiku-4-5", "(?i)^claude-haiku-4-5$", None, None, "output", 0.000005),
        ]

        class _Cursor:
            def execute(self, *_args, **_kwargs):
                return None

            def fetchall(self):
                return rows

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        class _Conn:
            def cursor(self):
                return _Cursor()

            def close(self):
                return None

        monkeypatch.setattr("worker.tokens.pricing.psycopg2.connect", lambda _url: _Conn())
        monkeypatch.setattr("worker.tokens.pricing._cache", None)
        from worker.tokens import pricing

        try:
            loaded = pricing._load_cache()
        finally:
            pricing._cache = None
        haiku = next(entry for entry in loaded if entry["model_name"] == "claude-haiku-5-5")
        older = next(entry for entry in loaded if entry["model_name"] == "claude-haiku-4-5")
        assert haiku["prices"]["input"] == pytest.approx(0.0000001)
        assert haiku["long_context"] == {"threshold": 100_000, "prices": {"input": 0.0}}
        assert "input_long" not in haiku["prices"]
        assert "long_context" not in older
        assert older["prices"]["output"] == pytest.approx(0.000005)

    def test_a_zero_long_rate_is_used_and_a_zero_threshold_is_real(self):
        from worker.tokens.buckets import TokenBuckets
        from worker.tokens.pricing import cost_from_buckets

        prices = {
            "input": 1e-6,
            "output": 0,
            "long": {"threshold": 0, "prices": {"input": 0}},
        }
        buckets = TokenBuckets(
            input_uncached=11,
            output=0,
            cache_read=0,
            cache_write=0,
            cache_write_1h=0,
        )
        assert cost_from_buckets(prices, buckets) == pytest.approx(0)

    def test_a_model_without_a_tier_ignores_length(self, real_cache):
        card = next(e for e in real_cache if e["model_name"] == "claude-haiku-4-5")["prices"]
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced(
                "claude-haiku-4-5", input_uncached=200_000, output=1_000
            ) == pytest.approx(200_000 * card["input"] + 1_000 * card["output"])


# $ per 1M tokens: (input, cached input, output) below 200K prompt tokens, then at or
# above it, from xAI's models page (https://docs.grok.com/developers/models).
GROK_LONG_CONTEXT_PUBLISHED_RATES = {
    "grok-4.3": ((1.25, 0.20, 2.50), (2.50, 0.40, 5.00)),
    "grok-4.5": ((2.00, 0.30, 6.00), (4.00, 0.60, 12.00)),
    "grok-4.6": ((2.00, 0.50, 6.00), (4.00, 1.00, 12.00)),
    "grok-4.7": ((2.00, 0.50, 6.00), (4.00, 1.00, 12.00)),
    "grok-4.20": ((1.25, 0.20, 2.50), (2.50, 0.40, 5.00)),
}


class TestGrokAndGemini31ProLongContext:
    """xAI bills every token of a request at the long rate once its prompt reaches 200K
    tokens, cached tokens included. Google bills gemini-3.1-pro-preview at its long rate
    only for a prompt over 200K. The long card applies above thresholdTokens, so xAI's
    rows set 199,999 and Google's 200,000."""

    @pytest.mark.parametrize("model_name,cards", GROK_LONG_CONTEXT_PUBLISHED_RATES.items())
    def test_grok_cards_are_the_published_rates(self, real_cache, model_name, cards):
        entry = next(e for e in real_cache if e["model_name"] == model_name)
        short, long = (dict(zip(("input", "cacheRead", "output"), card)) for card in cards)
        assert entry["long_context"]["threshold"] == 199_999
        for usage in short:
            assert entry["prices"][usage] == pytest.approx(short[usage] / 1e6)
            assert entry["long_context"]["prices"][usage] == pytest.approx(long[usage] / 1e6)

    def test_gemini_3_1_pro_card_is_the_published_rates(self, real_cache):
        # Paid tier, Standard, per 1M tokens: input $2.00 / $4.00, output $12.00 / $18.00,
        # context caching $0.20 / $0.40, for prompts <= 200K / > 200K
        # (https://ai.google.dev/gemini-api/docs/pricing).
        entry = next(e for e in real_cache if e["model_name"] == "gemini-3.1-pro-preview")
        assert entry["prices"]["input"] == pytest.approx(2e-6)
        assert entry["prices"]["output"] == pytest.approx(1.2e-5)
        assert entry["prices"]["cacheRead"] == pytest.approx(2e-7)
        assert entry["long_context"]["threshold"] == 200_000
        assert entry["long_context"]["prices"] == pytest.approx(
            {"input": 4e-6, "output": 1.8e-5, "cacheRead": 4e-7}
        )

    @pytest.mark.parametrize("prompt,long", [(199_999, False), (200_000, True), (200_001, True)])
    def test_grok_long_rate_starts_when_the_prompt_reaches_200k(self, real_cache, prompt, long):
        input_rate, output_rate = (4e-6, 1.2e-5) if long else (2e-6, 6e-6)
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced("grok-4.7", input_uncached=prompt, output=1_000) == pytest.approx(
                prompt * input_rate + 1_000 * output_rate
            )

    @pytest.mark.parametrize("prompt,long", [(199_999, False), (200_000, False), (200_001, True)])
    def test_gemini_3_1_pro_long_rate_starts_over_200k(self, real_cache, prompt, long):
        input_rate, output_rate = (4e-6, 1.8e-5) if long else (2e-6, 1.2e-5)
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced(
                "gemini-3.1-pro-preview", input_uncached=prompt, output=1_000
            ) == pytest.approx(prompt * input_rate + 1_000 * output_rate)

    def test_cached_tokens_count_toward_both_thresholds(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            grok_below = _priced("grok-4.7", input_uncached=150_000, cache_read=49_999)
            grok_at = _priced("grok-4.7", input_uncached=150_000, cache_read=50_000)
            gemini_at = _priced("gemini-3.1-pro-preview", input_uncached=150_000, cache_read=50_000)
            gemini_over = _priced(
                "gemini-3.1-pro-preview", input_uncached=150_000, cache_read=50_001
            )
        assert grok_below == pytest.approx(150_000 * 2e-6 + 49_999 * 5e-7)
        assert grok_at == pytest.approx(150_000 * 4e-6 + 50_000 * 1e-6)
        assert gemini_at == pytest.approx(150_000 * 2e-6 + 50_000 * 2e-7)
        assert gemini_over == pytest.approx(150_000 * 4e-6 + 50_001 * 4e-7)

    @pytest.mark.parametrize(
        "model_id,long_input_rate",
        [
            ("x-ai/grok-4.3", 2.5e-6),
            ("grok-4.5-latest", 4e-6),
            ("xai/grok-4.6", 4e-6),
            ("grok-4.7-20260921", 4e-6),
            ("grok-4.20-0309-reasoning", 2.5e-6),
            ("grok-4.20-multi-agent-0309", 2.5e-6),
            ("google/gemini-3.1-pro-preview", 4e-6),
            ("gemini-3.1-pro-preview-customtools", 4e-6),
        ],
    )
    def test_ids_the_rows_price_get_the_long_card(self, real_cache, model_id, long_input_rate):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced(model_id, input_uncached=300_000) == pytest.approx(
                300_000 * long_input_rate
            )

    @pytest.mark.parametrize(
        "model_id,premium",
        [
            ("global.xai.grok-4.6", 1.0),
            ("us.xai.grok-4.6", 1.1),
            ("global.xai.grok-4.7", 1.0),
            ("us.xai.grok-4.7", 1.1),
        ],
    )
    def test_bedrock_grok_keeps_one_rate_at_any_length(self, real_cache, model_id, premium):
        # AWS's Grok 4.6 and 4.7 model cards list one rate per token type: $2.00 input and
        # $6.00 output per 1M tokens on Global CRIS, $2.20 and $6.60 on Geo CRIS.
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced(model_id, input_uncached=300_000, output=1_000) == pytest.approx(
                (300_000 * 2e-6 + 1_000 * 6e-6) * premium
            )


# A trailing [1m] is how Claude Code and the Claude Agent SDK ask for the 1M context
# window. Claude Code 2.1.301 and older also report the session's model and its
# per-model usage under that ID, and the OpenInference Claude Agent SDK instrumentor
# names the span's model with it. Anthropic bills these models' 1M window at their own
# rates (Haiku 5.5 by prompt length, as its long card does), so the [1m] ID must price
# exactly as the ID without it: same row, same long card, same regional premium. The
# GovCloud rows of these models have their own card and take [1m] the same way.
ONE_M = r"(\[1m\])?"
ONE_M_MODELS = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-haiku-5-5")
ONE_M_GOV_ROWS = tuple(f"us-gov.anthropic.{model}" for model in ONE_M_MODELS)
ONE_M_BASE_IDS = [
    "claude-opus-5-5",
    "anthropic/claude-opus-5-5",
    "claude-opus-5.5",
    "global.anthropic.claude-opus-5-5",
    "us.anthropic.claude-opus-5-5",
    "claude-sonnet-5-5",
    "anthropic/claude-sonnet-5-5",
    "claude-sonnet-5.5",
    "global.anthropic.claude-sonnet-5-5",
    "eu.anthropic.claude-sonnet-5-5",
    "claude-sonnet-5",
    "anthropic/claude-sonnet-5",
    "us.anthropic.claude-sonnet-5-20260601-v1:0",
    "claude-haiku-5-5",
    "anthropic/claude-haiku-5-5",
    "us.anthropic.claude-haiku-5-5",
    "us-gov.anthropic.claude-opus-5-5",
    "us-gov.anthropic.claude-sonnet-5-5",
    "us-gov.anthropic.claude-sonnet-5",
    "us-gov.anthropic.claude-haiku-5-5",
]
ONE_M_PREFIXES = (
    "",
    "anthropic/",
    "anthropic.",
    "global.anthropic.",
    "us.anthropic.",
    "eu.anthropic.",
    "apac.anthropic.",
    "jp.anthropic.",
    "au.anthropic.",
    "in.anthropic.",
    "ca.anthropic.",
    "us-gov.anthropic.",
)


def _known_ids() -> set[str]:
    """Every model ID this module's routing tables name, and each row's own name with
    the prefixes other hosts add."""
    ids = set()
    for name, value in globals().items():
        if name.endswith(("_CASES", "_NON_MATCHES")) and isinstance(value, list):
            for item in value:
                if isinstance(item, tuple):
                    ids.update(part for part in item if isinstance(part, str))
    for entry in _standard_price_entries():
        for prefix in ONE_M_PREFIXES:
            ids.add(prefix + entry["modelName"])
    return ids


class TestOneMillionContextIds:
    @pytest.mark.parametrize("base", ONE_M_BASE_IDS)
    def test_a_1m_id_prices_as_the_id_without_it(self, real_cache, base):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(f"{base}[1m]")
            assert price is not None, f"{base}[1m] matched no row"
            assert price == get_model_price(base)

    def test_a_regional_1m_id_keeps_the_premium(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            regional = get_model_price("us.anthropic.claude-opus-5-5[1m]")
            card = get_model_price("claude-opus-5-5")
        assert regional["input"] == pytest.approx(card["input"] * 1.1)
        assert regional["output"] == pytest.approx(card["output"] * 1.1)

    @pytest.mark.parametrize("row", ONE_M_GOV_ROWS)
    def test_a_govcloud_1m_id_prices_at_the_govcloud_card(self, real_cache, row):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            price = get_model_price(f"{row}[1m]")
            govcloud = get_model_price(row)
            commercial = get_model_price(row.removeprefix("us-gov.anthropic."))
        assert price is not None, f"{row}[1m] matched no row"
        assert price[MATCHED_MODEL_NAME] == row
        assert price == govcloud
        assert price["input"] != pytest.approx(commercial["input"])

    def test_a_long_haiku_1m_prompt_is_billed_on_the_long_card(self, real_cache):
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            assert _priced(
                "claude-haiku-5-5[1m]", input_uncached=150_000, output=2_000
            ) == pytest.approx(0.08)

    def test_the_1m_group_adds_only_1m_ids_priced_as_their_base(self, real_cache):
        # Lookup is first-match, so a row's (\[1m\])? group can change the price of an ID
        # only where it changes whether that row matches it.
        ids = _known_ids()
        ids |= {f"{model_id}[1m]" for model_id in ids}
        rows = [entry for entry in real_cache if ONE_M in entry["match_pattern"]]
        assert {*ONE_M_MODELS, *ONE_M_GOV_ROWS} <= {entry["model_name"] for entry in rows}
        with patch("worker.tokens.pricing._load_cache", lambda: real_cache):
            for entry in rows:
                pattern = entry["match_pattern"]
                without = pattern.replace(ONE_M, "")
                added = [
                    model_id
                    for model_id in sorted(ids)
                    if re.search(pattern, model_id, re.IGNORECASE)
                    and not re.search(without, model_id, re.IGNORECASE)
                ]
                for model_id in added:
                    assert model_id.endswith("[1m]"), (entry["model_name"], model_id)
                    price = get_model_price(model_id)
                    assert price is not None
                    assert price[MATCHED_MODEL_NAME] == entry["model_name"], model_id
                    assert price == get_model_price(model_id.removesuffix("[1m]")), model_id
