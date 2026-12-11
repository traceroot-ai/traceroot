"""Model pricing and cost calculation.

Prices are loaded from the ``standard_models`` / ``standard_model_prices``
PostgreSQL tables (synced from standard-model-prices.json by the TS services).
The in-memory cache is populated on first call and persists for the process
lifetime (prices only change on deploy/restart).
"""

from __future__ import annotations

import logging
import re
from collections.abc import Mapping
from decimal import Decimal

import psycopg2

from shared.config import settings

from .buckets import TokenBuckets, reconcile_cache_write_1h
from .usage import count_tokens

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# In-memory cache (populated on first call)
# ---------------------------------------------------------------------------

_cache: list[dict] | None = None


def _load_cache() -> list[dict]:
    global _cache
    if _cache is not None:
        return _cache

    models: list[dict] = []
    try:
        conn = psycopg2.connect(settings.database_url)
        try:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT m.model_name, m.match_pattern, p.usage_type, p.price
                    FROM standard_models m
                    JOIN standard_model_prices p ON p.model_id = m.id
                    ORDER BY m.model_name, p.usage_type
                    """
                )
                rows = cur.fetchall()
        finally:
            conn.close()
    except Exception as exc:
        # DB unavailable — return empty list but do NOT cache,
        # so the next call will retry the connection.
        logger.warning(
            "Failed to load model prices from DB — costs will be None until DB is available. Error: %s",
            exc,
        )
        return []

    # Group rows by model_name
    by_model: dict[str, dict] = {}
    for model_name, match_pattern, usage_type, price in rows:
        if model_name not in by_model:
            by_model[model_name] = {
                "model_name": model_name,
                "match_pattern": match_pattern,
                "prices": {},
            }
        by_model[model_name]["prices"][usage_type] = (
            float(price) if isinstance(price, Decimal) else price
        )

    models = list(by_model.values())
    _cache = models
    return _cache


# ---------------------------------------------------------------------------
# Public API (unchanged signatures)
# ---------------------------------------------------------------------------


def get_model_price(model: str) -> dict[str, float] | None:
    """Lookup price for model. Tries exact match, then regex fallback.

    Returns dict with keys like ``input``, ``output``, ``cacheRead``, ``cacheWrite``
    (values in USD per token), or None if not found.
    """
    cache = _load_cache()

    # Exact match on model_name
    for entry in cache:
        if entry["model_name"] == model:
            return entry["prices"]

    # Regex fallback using match_pattern
    for entry in cache:
        try:
            if re.search(entry["match_pattern"], model, re.IGNORECASE):
                return entry["prices"]
        except re.error:
            continue

    return None


def _rate(prices: dict[str, float], key: str, *fallbacks: str) -> Decimal:
    """Resolve a per-token rate as an exact Decimal, trying ``key`` then fallbacks.

    A missing/null/zero rate falls through to the next key, and an absent rate is 0
    (e.g. OpenAI has no cache-write rate). Lets the per-TTL cache-write rates fall
    back to the combined ``cacheWrite`` rate when a model doesn't distinguish TTLs.
    """
    for name in (key, *fallbacks):
        value = prices.get(name)
        if value:
            return Decimal(str(value))
    return Decimal(0)


# OpenAI bills the same model at different per-token rates by service tier: Fast
# mode (called Priority until July 2026) at a premium, Flex at a discount. The tier
# that actually served a call is reported on the response, and maps here to the
# suffix of that tier's rate keys in the price file (``inputFast``, ``outputFlex``,
# ...). Any other value ("default", "scale", "auto", unknown) prices at the Standard
# rates.
_SERVICE_TIER_RATE_SUFFIX: dict[str, str] = {
    "fast": "Fast",
    "priority": "Fast",
    "flex": "Flex",
}


def service_tier_rate_suffix(service_tier: object) -> str:
    """Rate-key suffix for a served tier, or "" for the standard rates.

    ``service_tier`` comes from untrusted OTLP, so anything but a known tier name,
    a non-string included, means the standard rates.
    """
    if not isinstance(service_tier, str):
        return ""
    return _SERVICE_TIER_RATE_SUFFIX.get(service_tier.strip().lower(), "")


# The served tier is stored with the span, so the read path can rebuild the span's
# cost breakdown at the rates it was priced at. ``usage_details`` is a
# Map(String, Int64), so a Fast or Flex span carries one flag key set to 1. Spans
# priced at the Standard rates get no key, so their map is unchanged.
_SERVICE_TIER_USAGE_KEYS: dict[str, str] = {
    "Fast": "service_tier_fast",
    "Flex": "service_tier_flex",
}


def service_tier_usage_details(service_tier: object) -> dict[str, int]:
    """The ``usage_details`` entry that records a served tier: one flag key, or {}.

    ``priority`` is stored as Fast mode, since it prices the same. Any tier priced
    at the Standard rates stores nothing.
    """
    key = _SERVICE_TIER_USAGE_KEYS.get(service_tier_rate_suffix(service_tier))
    return {key: 1} if key else {}


def service_tier_from_usage_details(usage_details: Mapping[str, int]) -> str | None:
    """The served tier a span's ``usage_details`` records ("fast" or "flex"), or None."""
    for suffix, key in _SERVICE_TIER_USAGE_KEYS.items():
        if usage_details.get(key):
            return suffix.lower()
    return None


def _tier_rate(prices: dict[str, float], tier: str, key: str, *fallbacks: str) -> Decimal:
    """``_rate`` for a service tier: each key's tier rate first, then its standard rate.

    A rate the price file has no tier price for is priced at its Standard rate. With
    no tier this is ``_rate`` unchanged.
    """
    names: list[str] = []
    for name in (key, *fallbacks):
        if tier:
            names.append(f"{name}{tier}")
        names.append(name)
    return _rate(prices, *names)


def _bucket_cost_terms(
    prices: dict[str, float] | None,
    buckets: TokenBuckets,
    service_tier: str | None = None,
) -> dict[str, Decimal] | None:
    """Per-category cost terms as exact Decimals, or None when no prices are known.

    The single place the cost formula lives: each disjoint bucket priced once.
    Missing cacheRead / cacheWrite rates are treated as 0 (e.g. OpenAI has no
    cache-write rate). Both the total (cost_from_buckets) and the display-side
    breakdown (cost_breakdown_from_buckets) derive from this, so they cannot diverge.

    Every count is clamped non-negative before pricing, so the cost can never go
    negative and the formula matches the TS helper (calculateCostFromPricing) for any
    input. For real traffic (all counts already >= 0) the clamps are no-ops, so the
    result is identical to the unclamped formula.

    The cache-write term prices the optional 1-hour portion as a sub-partition of the
    write total: the 1-hour portion at its own rate (falling back to ``cacheWrite``
    when a model doesn't distinguish TTLs) and the remainder at the combined
    ``cacheWrite`` rate (which already IS the 5-minute / default write rate). When no
    1-hour portion is reported the remainder equals the whole write total, so the term
    is identical to ``cache_write * cacheWrite``. ``cache_write_cost`` stays a single
    canonical term, so the total never double-counts.

    ``service_tier`` is the tier that served the call, as the provider reported it.
    Fast and Flex calls are priced at that tier's rates where the price file has
    them, and every other rate falls back to the standard one.
    """
    if not prices:
        return None
    tier = service_tier_rate_suffix(service_tier)

    # Reconcile the 1-hour portion here too — this is the single source of truth for
    # the cost formula, so it must price each write token once for ANY TokenBuckets,
    # not only ones built through normalize_token_usage. The total is clamped
    # non-negative first (mirrors the TS helper) so a malformed negative total can
    # never produce a negative cost; remainder = the cache-write tokens with no 1-hour
    # attribution, priced at the combined cacheWrite rate.
    cache_write_total = max(buckets.cache_write, 0)
    cache_write_1h = reconcile_cache_write_1h(cache_write_total, buckets.cache_write_1h)
    cache_write_remainder = cache_write_total - cache_write_1h
    cache_write_cost = Decimal(cache_write_remainder) * _tier_rate(
        prices, tier, "cacheWrite"
    ) + Decimal(cache_write_1h) * _tier_rate(prices, tier, "cacheWrite1h", "cacheWrite")

    return {
        "input_uncached_cost": Decimal(max(buckets.input_uncached, 0))
        * _tier_rate(prices, tier, "input"),
        "cache_read_cost": Decimal(max(buckets.cache_read, 0))
        * _tier_rate(prices, tier, "cacheRead"),
        "cache_write_cost": cache_write_cost,
        "output_cost": Decimal(max(buckets.output, 0)) * _tier_rate(prices, tier, "output"),
    }


def cost_from_buckets(
    prices: dict[str, float] | None,
    buckets: TokenBuckets,
    service_tier: str | None = None,
) -> float | None:
    """Price DISJOINT token buckets — the single source of truth for total cost.

    Returns None when no prices are known, so callers can leave cost unset rather
    than recording $0. Both the inline ingest path (otel_transform.py) and
    calculate_cost() call this, so the cost formula lives in exactly one place.
    ``service_tier`` selects Fast or Flex rates where the model has them.
    """
    terms = _bucket_cost_terms(prices, buckets, service_tier)
    if terms is None:
        return None
    return float(sum(terms.values()))


def cost_breakdown_from_buckets(
    prices: dict[str, float] | None,
    buckets: TokenBuckets,
    service_tier: str | None = None,
) -> dict[str, float] | None:
    """Per-category dollar breakdown behind a span's single `cost`.

    Returns a dict keyed input_uncached_cost / cache_read_cost / cache_write_cost /
    output_cost, or None when no prices are known (same contract as
    cost_from_buckets). Summing the values reproduces cost_from_buckets for the same
    ``service_tier``. Display-only.
    """
    terms = _bucket_cost_terms(prices, buckets, service_tier)
    if terms is None:
        return None
    return {key: float(value) for key, value in terms.items()}


def calculate_cost(
    model: str,
    input_text: str | None,
    output_text: str | None,
    service_tier: str | None = None,
) -> dict[str, int | float | None]:
    """Calculate token usage and cost.

    ``service_tier`` is the tier that served the call (Fast and Flex have their own
    rates); None prices at the standard rates.

    Returns:
        Dict with input_tokens, output_tokens, total_tokens, cost.
        Returns empty values if model not found.
    """
    result: dict[str, int | float | None] = {
        "input_tokens": None,
        "output_tokens": None,
        "total_tokens": None,
        "cost": None,
    }

    if not model:
        return result

    input_tokens = count_tokens(input_text, model)
    output_tokens = count_tokens(output_text, model)
    total_tokens = input_tokens + output_tokens

    result["input_tokens"] = input_tokens
    result["output_tokens"] = output_tokens
    result["total_tokens"] = total_tokens

    prices = get_model_price(model)
    if prices:
        # Text estimation has no cache visibility, so cache buckets are zero.
        # Routing through cost_from_buckets keeps one cost formula across paths.
        result["cost"] = cost_from_buckets(
            prices,
            TokenBuckets(
                input_uncached=input_tokens,
                output=output_tokens,
                cache_read=0,
                cache_write=0,
            ),
            service_tier,
        )

    return result
