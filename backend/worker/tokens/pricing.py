"""Model pricing and cost calculation.

Prices are loaded from the ``standard_models`` / ``standard_model_prices``
PostgreSQL tables (synced from standard-model-prices.json by the TS services).
The in-memory cache is populated on first call and persists for the process
lifetime (prices only change on deploy/restart).
"""

from __future__ import annotations

import logging
import re
from decimal import Decimal

import psycopg2

from shared.config import settings

from .buckets import TokenBuckets, reconcile_cache_write_1h
from .usage import count_tokens

logger = logging.getLogger(__name__)

# Bedrock regional and country inference profiles. global. is the base rate.
# India and Canada sit with Japan and Australia: same kind of profile, same 10% premium.
# The catalogue patterns and the TypeScript lookup keep this same list.
_REGIONAL_PREFIXES = ("us", "eu", "apac", "jp", "au", "in", "ca")
_REGIONAL_PROFILE = re.compile(
    rf"^(?:{'|'.join(_REGIONAL_PREFIXES)})\.",
    re.IGNORECASE,
)

# Hosts with price rows of their own, for models they serve at their own prices. Such a
# row is named "<host>/<model ID>", e.g. groq/openai/gpt-oss-120b, and prices a span
# only when the span names that host. The same model ID from any other host never
# reaches it.
PRICE_HOSTS = ("groq",)

# OpenAI service tiers billed at their own rates. Responses report Fast mode as
# "priority", or as "fast" on models released after gpt-5.6, and Flex as "flex". Any
# other value, such as "default", "auto", "scale" or "ultrafast", is priced at Standard
# rates.
_SERVICE_TIERS = {"priority": "priority", "fast": "priority", "flex": "flex"}
# A tier's rate sits next to the Standard one, named with the tier as a suffix
# (inputPriority, cacheReadFlex), in a row's prices and in its long-context prices.
# These are the categories OpenAI lists per tier; the TS sync type lists the same.
_TIER_RATE_KEYS = ("input", "output", "cacheRead", "cacheWrite")
# Span metadata key where ingest records the Fast or Flex tier a response reported.
# The trace reader prices the cost breakdown with it.
SERVICE_TIER_METADATA_KEY = "traceroot.service_tier"


def normalize_service_tier(value: object) -> str | None:
    """``"priority"`` for Fast mode, ``"flex"`` for Flex, or None for Standard.

    Case and surrounding whitespace are ignored. Non-strings, empty strings and every
    other tier name are None, so they price at Standard rates.
    """
    if not isinstance(value, str):
        return None
    return _SERVICE_TIERS.get(value.strip().lower())


# ---------------------------------------------------------------------------
# In-memory cache (populated on first call)
# ---------------------------------------------------------------------------

_cache: list[dict] | None = None


def _load_cache() -> list[dict]:
    global _cache
    if _cache is not None:
        return _cache

    try:
        conn = psycopg2.connect(settings.database_url)
        try:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT m.model_name, m.match_pattern, m.regional_premium,
                           m.long_context_threshold, p.usage_type, p.price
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
    for model_name, match_pattern, regional_premium, threshold, usage_type, price in rows:
        if model_name not in by_model:
            by_model[model_name] = {
                "model_name": model_name,
                "match_pattern": match_pattern,
                "regional_premium": (
                    float(regional_premium) if regional_premium is not None else None
                ),
                "long_context_threshold": int(threshold) if threshold is not None else None,
                "prices": {},
                "long_prices": {},
            }
        rate = float(price) if isinstance(price, Decimal) else price
        if usage_type.endswith("_long"):
            by_model[model_name]["long_prices"][usage_type[: -len("_long")]] = rate
        else:
            by_model[model_name]["prices"][usage_type] = rate

    models = []
    for entry in by_model.values():
        long_prices = entry.pop("long_prices")
        threshold = entry.pop("long_context_threshold")
        if threshold is not None:
            entry["long_context"] = {"threshold": threshold, "prices": long_prices}
        models.append(entry)
    _cache = models
    return _cache


# ---------------------------------------------------------------------------
# Public API (unchanged signatures)
# ---------------------------------------------------------------------------


def _scaled(rates: dict, premium: float | None) -> dict:
    """``rates`` times ``premium``, or ``rates`` itself when there is none.

    The matched-row name rides in the card during tests, so only floats scale.
    """
    if not premium:
        return rates
    return {
        key: value * premium if isinstance(value, float) else value for key, value in rates.items()
    }


def _rates_for(entry: dict, model: str) -> dict:
    """Card for ``model``: the regional premium when due, plus the long-context tier."""
    premium = entry.get("regional_premium") if _REGIONAL_PROFILE.match(model) else None
    prices = _scaled(entry["prices"], premium)
    long = entry.get("long_context")
    if not long:
        return prices
    return {
        **prices,
        "long": {"threshold": long["threshold"], "prices": _scaled(long["prices"], premium)},
    }


def get_model_price(model: str, host: str | None = None) -> dict[str, float] | None:
    """Lookup price for model. Tries exact match, then regex fallback.

    With ``host`` (one of PRICE_HOSTS), only that host's own row for the model is
    used, looked up as ``<host>/<model>``. The regional premium is read from ``model``.

    Returns dict with keys like ``input``, ``output``, ``cacheRead``, ``cacheWrite``
    (values in USD per token), or None if not found. A row's service-tier rates ride
    along (``inputPriority``, ``cacheReadFlex``); the cost functions pick them.
    """
    cache = _load_cache()
    name = f"{host}/{model}" if host else model

    # Exact match on model_name
    for entry in cache:
        if entry["model_name"] == name:
            return _rates_for(entry, model)

    # Regex fallback using match_pattern
    for entry in cache:
        try:
            if re.search(entry["match_pattern"], name, re.IGNORECASE):
                return _rates_for(entry, model)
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


def _prompt_tokens(buckets: TokenBuckets) -> int:
    """Tokens that count toward a long-context threshold.

    Uncached input, cache read, and cache write. The 1-hour write is already
    inside ``cache_write``, so it is not added again. Output does not count.
    """
    return max(buckets.input_uncached, 0) + max(buckets.cache_read, 0) + max(buckets.cache_write, 0)


def _prices_for_prompt_length(
    prices: dict, buckets: TokenBuckets, *, long_context: bool = True
) -> dict:
    """Short card at or under the threshold, long card one token past it.

    No long card prices exactly as before. A missing long rate keeps that
    category on the short rate. A long rate of 0 is a real rate, matching
    the TypeScript ``??`` fallback, and a threshold of 0 is a real threshold.
    ``long_context=False`` stays on the short card: the counts are a sum of
    calls, not one prompt.
    """
    if not long_context:
        return prices
    long = prices.get("long")
    if not isinstance(long, dict):
        return prices
    threshold = long.get("threshold")
    if threshold is None or _prompt_tokens(buckets) <= int(threshold):
        return prices
    chosen = dict(prices)
    for key, long_rate in long.get("prices", {}).items():
        if long_rate is not None:
            chosen[key] = long_rate
    return chosen


def _on_tier(rates: dict, tier: str) -> dict:
    """``rates`` with each category on ``tier``'s rate where the row lists one.

    ``cacheWrite1h`` has no tier variant (no OpenAI row has a 1-hour write): a row's
    own ``cacheWrite1h`` is kept, and without one the 1-hour portion of a write is
    priced at the chosen ``cacheWrite`` rate, as on Standard.
    """
    suffix = tier.capitalize()  # "priority" -> inputPriority, "flex" -> inputFlex
    chosen = dict(rates)
    for key in _TIER_RATE_KEYS:
        rate = rates.get(key + suffix)
        if rate is not None:
            chosen[key] = rate
    return chosen


def _prices_for_service_tier(prices: dict, service_tier: object) -> dict:
    """The card for the service tier that served the call, short and long.

    Fast and Flex use their own rate for each category the row lists one for, on the
    short card and on the long card. A category without one keeps its Standard rate,
    and any other tier is Standard. A tier rate of 0 is a real rate, as a long rate
    of 0 is.
    """
    tier = normalize_service_tier(service_tier)
    if tier is None:
        return prices
    chosen = _on_tier(prices, tier)
    long = prices.get("long")
    if isinstance(long, dict):
        chosen["long"] = {**long, "prices": _on_tier(long.get("prices", {}), tier)}
    return chosen


def _bucket_cost_terms(
    prices: dict[str, float] | None,
    buckets: TokenBuckets,
    *,
    long_context: bool = True,
    service_tier: object = None,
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
    """
    if not prices:
        return None

    prices = _prices_for_service_tier(prices, service_tier)
    prices = _prices_for_prompt_length(prices, buckets, long_context=long_context)

    # Reconcile the 1-hour portion here too — this is the single source of truth for
    # the cost formula, so it must price each write token once for ANY TokenBuckets,
    # not only ones built through normalize_token_usage. The total is clamped
    # non-negative first (mirrors the TS helper) so a malformed negative total can
    # never produce a negative cost; remainder = the cache-write tokens with no 1-hour
    # attribution, priced at the combined cacheWrite rate.
    cache_write_total = max(buckets.cache_write, 0)
    cache_write_1h = reconcile_cache_write_1h(cache_write_total, buckets.cache_write_1h)
    cache_write_remainder = cache_write_total - cache_write_1h
    cache_write_cost = Decimal(cache_write_remainder) * _rate(prices, "cacheWrite") + Decimal(
        cache_write_1h
    ) * _rate(prices, "cacheWrite1h", "cacheWrite")

    return {
        "input_uncached_cost": Decimal(max(buckets.input_uncached, 0)) * _rate(prices, "input"),
        "cache_read_cost": Decimal(max(buckets.cache_read, 0)) * _rate(prices, "cacheRead"),
        "cache_write_cost": cache_write_cost,
        "output_cost": Decimal(max(buckets.output, 0)) * _rate(prices, "output"),
    }


def cost_from_buckets(
    prices: dict[str, float] | None,
    buckets: TokenBuckets,
    *,
    long_context: bool = True,
    service_tier: object = None,
) -> float | None:
    """Price DISJOINT token buckets — the single source of truth for total cost.

    Returns None when no prices are known, so callers can leave cost unset rather
    than recording $0. Both the inline ingest path (otel_transform.py) and
    calculate_cost() call this, so the cost formula lives in exactly one place.
    ``long_context=False`` keeps a summed span on the short card. ``service_tier``
    is the tier OpenAI says served the call (see _prices_for_service_tier).
    """
    terms = _bucket_cost_terms(
        prices, buckets, long_context=long_context, service_tier=service_tier
    )
    if terms is None:
        return None
    return float(sum(terms.values()))


def cost_breakdown_from_buckets(
    prices: dict[str, float] | None,
    buckets: TokenBuckets,
    *,
    long_context: bool = True,
    service_tier: object = None,
) -> dict[str, float] | None:
    """Per-category dollar breakdown behind a span's single `cost`.

    Returns a dict keyed input_uncached_cost / cache_read_cost / cache_write_cost /
    output_cost, or None when no prices are known (same contract as
    cost_from_buckets). Summing the values reproduces cost_from_buckets with the same
    ``long_context`` and ``service_tier``. Display-only.
    """
    terms = _bucket_cost_terms(
        prices, buckets, long_context=long_context, service_tier=service_tier
    )
    if terms is None:
        return None
    return {key: float(value) for key, value in terms.items()}


def estimated_cost(
    model: str,
    input_tokens: int,
    output_tokens: int,
    *,
    host: str | None = None,
    service_tier: object = None,
) -> float | None:
    """The catalog price of token counts estimated from text, or None for an unlisted model.

    Text estimation has no cache visibility, so cache buckets are zero. Routing through
    cost_from_buckets keeps one cost formula across paths. ``host`` is passed to
    get_model_price, and ``service_tier`` to cost_from_buckets.
    """
    return cost_from_buckets(
        get_model_price(model, host),
        TokenBuckets(input_uncached=input_tokens, output=output_tokens),
        service_tier=service_tier,
    )


def calculate_cost(
    model: str,
    input_text: str | None,
    output_text: str | None,
    host: str | None = None,
    service_tier: object = None,
) -> dict[str, int | float | None]:
    """Calculate token usage and cost.

    ``host`` is passed to get_model_price, and ``service_tier`` to cost_from_buckets.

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

    result["cost"] = estimated_cost(
        model, input_tokens, output_tokens, host=host, service_tier=service_tier
    )

    return result
