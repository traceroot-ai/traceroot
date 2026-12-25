"""OpenAI Fast and Flex calls are priced at their service tier's rates.

OpenAI reports the tier that served a call: "priority" for Fast mode (newer models
may say "fast") and "flex" for Flex. The catalog keeps each tier's rate next to the
Standard one, as inputPriority, cacheReadFlex and so on. A category a tier does not
list, and every other tier name, is priced at the Standard rate.

The catalog tests read the real standard-model-prices.json through the same loader
production uses (see tests/fixtures/price_catalog.py).
"""

from unittest.mock import patch

import pytest

from tests.fixtures.price_catalog import catalog_cache, catalog_entries, load_cache
from worker.tokens.buckets import TokenBuckets
from worker.tokens.pricing import (
    calculate_cost,
    cost_breakdown_from_buckets,
    cost_from_buckets,
    get_model_price,
    normalize_service_tier,
)

M = 1_000_000
FAST, FLEX = "Priority", "Flex"
STANDARD_KEYS = {"input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"}
TIER_KEYS = {
    f"{key}{tier}"
    for key in ("input", "output", "cacheRead", "cacheWrite")
    for tier in (FAST, FLEX)
}


def card(tier, input_, output, cache_read=None, cache_write=None):
    """A tier's rates in $ per 1M tokens, as OpenAI's pricing page lists them, keyed
    the way the catalog stores them, in $ per token."""
    rates = {"input": input_, "output": output, "cacheRead": cache_read, "cacheWrite": cache_write}
    return {f"{key}{tier}": rate / M for key, rate in rates.items() if rate is not None}


# Every catalog row with Fast or Flex rates, from
# https://developers.openai.com/api/docs/pricing (read 2026-12-20): input, output,
# cached input and 30-minute cache write. Rows whose Standard prices are the same
# (gpt-6.3-astra, gpt-6.2-astra and their -healthcare rows; the gpt-6 sol rows) differ
# here, so a rate moved to a neighbouring row fails.
#
# The two pages disagree on gpt-5.6-sol Fast: $10 / $60 / $1 here, $8 / $40 / $0.80
# on the Fast mode page. These are the pricing page's.
EXPECTED = {
    "gpt-6.3-astra": card(FAST, 16, 80, 0.80, 20),
    "gpt-6.2-astra": card(FAST, 16, 80, 0.80, 20),
    "gpt-6.3-astra-healthcare": card(FAST, 16, 80, 0.80),
    "gpt-6.2-astra-healthcare": card(FAST, 16, 80, 0.80),
    "gpt-6-astra": card(FAST, 20, 100, 2, 25) | card(FLEX, 5, 25, 0.50, 6.25),
    "gpt-6-astra-healthcare": card(FAST, 20, 100, 2),
    "gpt-6.2-sol": card(FAST, 4, 20, 0.20, 5),
    "gpt-6.2-sol-healthcare": card(FAST, 4, 20, 0.20),
    "gpt-6.1-sol": card(FAST, 4, 20, 0.20, 5) | card(FLEX, 1, 5, 0.05, 1.25),
    "gpt-6.1-sol-healthcare": card(FAST, 4, 20, 0.20),
    "gpt-6-sol": card(FAST, 4, 20, 0.40, 5) | card(FLEX, 1, 5, 0.10, 1.25),
    "gpt-6.1-terra": card(FAST, 2, 10, 0.10, 2.50) | card(FLEX, 0.50, 2.50, 0.025, 0.625),
    "gpt-6.1-terra-healthcare": card(FAST, 2, 10, 0.10),
    "gpt-6-luna": card(FAST, 0.20, 1, 0.02, 0.25) | card(FLEX, 0.05, 0.25, 0.005, 0.0625),
    "gpt-6-luna-healthcare": card(FAST, 0.20, 1, 0.02),
    "gpt-5.6-sol": card(FAST, 10, 60, 1, 12.50) | card(FLEX, 2.50, 15, 0.25, 3.125),
    "gpt-5.6-terra": card(FAST, 4, 24, 0.40, 5) | card(FLEX, 1, 6, 0.10, 1.25),
    "gpt-5.6-luna": card(FAST, 0.40, 2.40, 0.04, 0.50) | card(FLEX, 0.10, 0.60, 0.01, 0.125),
    "gpt-5.5": card(FAST, 12.50, 75, 1.25) | card(FLEX, 2.50, 15, 0.25),
    "gpt-5.5-pro": card(FLEX, 15, 90),
    "gpt-5.4": card(FAST, 5, 30, 0.50) | card(FLEX, 1.25, 7.50, 0.13),
    "gpt-5.4-mini": card(FAST, 1.50, 9, 0.15) | card(FLEX, 0.375, 2.25, 0.0375),
    "gpt-5.4-nano": card(FLEX, 0.10, 0.625, 0.01),
    "gpt-5.4-pro": card(FLEX, 15, 90),
    "gpt-5.3-codex": card(FAST, 3.50, 28, 0.35),
    "gpt-5.2": card(FAST, 3.50, 28, 0.35) | card(FLEX, 0.875, 7, 0.0875),
    "gpt-5.1": card(FAST, 2.50, 20, 0.25) | card(FLEX, 0.625, 5, 0.0625),
    "gpt-4.1": card(FAST, 3.50, 14, 0.875),
    "gpt-4.1-mini": card(FAST, 0.70, 2.80, 0.175),
    "gpt-4o": card(FAST, 4.25, 17, 2.125),
    "gpt-4o-mini": card(FAST, 0.25, 1, 0.125),
    # Rows only OpenAI's Fast mode page lists (https://openai.com/api-fast-mode/, read
    # 2026-12-23): input, output and cached input. It lists no cache write, no cached
    # rate for gpt-4o-2024-05-13, and no Flex rates.
    "gpt-5": card(FAST, 2.50, 20, 0.25),
    "gpt-5-mini": card(FAST, 0.45, 3.60, 0.045),
    "gpt-5-codex": card(FAST, 2.50, 20, 0.25),
    "gpt-5.1-codex": card(FAST, 2.50, 20, 0.25),
    "gpt-4.1-nano": card(FAST, 0.20, 0.80, 0.05),
    "gpt-4o-2024-05-13": card(FAST, 8.75, 26.25),
    "o3": card(FAST, 3.50, 14, 0.875),
    "o4-mini": card(FAST, 2, 8, 0.50),
}
# The same page's long-context columns (prompts over 272,000 input tokens, the only
# threshold the page states): Standard, Fast and Flex, for every OpenAI row the page
# lists long rates for. Only these rows are checked against the page: a row the page
# doesn't list, such as a GovCloud copy with its own long card, isn't.
STANDARD = ""
EXPECTED_LONG = {
    "gpt-6.3-astra": card(STANDARD, 16, 60, 0.80, 20) | card(FAST, 32, 120, 1.60, 40),
    "gpt-6.2-astra": card(STANDARD, 16, 60, 0.80, 20) | card(FAST, 32, 120, 1.60, 40),
    "gpt-6.3-astra-healthcare": card(STANDARD, 16, 60, 0.80, 20) | card(FAST, 32, 120, 1.60),
    "gpt-6.2-astra-healthcare": card(STANDARD, 16, 60, 0.80, 20) | card(FAST, 32, 120, 1.60),
    "gpt-6-astra": card(STANDARD, 20, 75, 2, 25)
    | card(FAST, 40, 150, 4, 50)
    | card(FLEX, 10, 37.50, 1, 12.50),
    "gpt-6-astra-healthcare": card(STANDARD, 20, 75, 2) | card(FAST, 40, 150, 4),
    "gpt-6.2-sol": card(STANDARD, 4, 15, 0.20, 5) | card(FAST, 8, 30, 0.40, 10),
    "gpt-6.2-sol-healthcare": card(STANDARD, 4, 15, 0.20, 5) | card(FAST, 8, 30, 0.40),
    "gpt-6.1-sol": card(STANDARD, 4, 15, 0.20, 5)
    | card(FAST, 8, 30, 0.40, 10)
    | card(FLEX, 2, 7.50, 0.10, 2.50),
    "gpt-6.1-sol-healthcare": card(STANDARD, 4, 15, 0.20) | card(FAST, 8, 30, 0.40),
    "gpt-6-sol": card(STANDARD, 4, 15, 0.40, 5)
    | card(FAST, 8, 30, 0.80, 10)
    | card(FLEX, 2, 7.50, 0.20, 2.50),
    "gpt-6.1-terra": card(STANDARD, 2, 7.50, 0.10, 2.50)
    | card(FAST, 4, 15, 0.20, 5)
    | card(FLEX, 1, 3.75, 0.05, 1.25),
    "gpt-6.1-terra-healthcare": card(STANDARD, 2, 7.50, 0.10, 2.50) | card(FAST, 4, 15, 0.20),
    "gpt-6-luna": card(STANDARD, 0.20, 0.75, 0.02, 0.25)
    | card(FAST, 0.40, 1.50, 0.04, 0.50)
    | card(FLEX, 0.10, 0.375, 0.01, 0.125),
    "gpt-6-luna-healthcare": card(STANDARD, 0.20, 0.75, 0.02, 0.25) | card(FAST, 0.40, 1.50, 0.04),
    "gpt-5.6-sol": card(STANDARD, 10, 45, 1, 12.50)
    | card(FAST, 20, 90, 2, 25)
    | card(FLEX, 5, 22.50, 0.50, 6.25),
    "gpt-5.6-terra": card(STANDARD, 4, 18, 0.40, 5)
    | card(FAST, 8, 36, 0.80, 10)
    | card(FLEX, 2, 9, 0.20, 2.50),
    "gpt-5.6-luna": card(STANDARD, 0.40, 1.80, 0.04, 0.50)
    | card(FAST, 0.80, 3.60, 0.08, 1)
    | card(FLEX, 0.20, 0.90, 0.02, 0.25),
    # The page lists no long Fast rate for gpt-5.5 or gpt-5.4, nor a long Flex rate
    # for gpt-5.5-pro.
    "gpt-5.5": card(STANDARD, 10, 45, 1) | card(FLEX, 5, 22.50, 0.50),
    "gpt-5.5-pro": card(STANDARD, 60, 270),
    "gpt-5.4": card(STANDARD, 5, 22.50, 0.50) | card(FLEX, 2.50, 11.25, 0.25),
    "gpt-5.4-pro": card(STANDARD, 60, 270) | card(FLEX, 30, 135),
    "gpt-6-cyber": card(STANDARD, 40, 150, 4, 50),
    "gpt-6-rosalind": card(STANDARD, 20, 75, 2, 25),
    "gpt-6.2-astra-law": card(STANDARD, 16, 60, 0.80, 20),
    "gpt-6-astra-law": card(STANDARD, 20, 75, 2),
}
ENTRIES = catalog_entries()
ENTRIES_BY_NAME = {entry["modelName"]: entry for entry in ENTRIES}


def _tier_rates(prices: dict) -> dict:
    return {key: rate for key, rate in prices.items() if key in TIER_KEYS}


@pytest.fixture(scope="module")
def cache():
    return catalog_cache()


@pytest.fixture
def priced(cache):
    """Cost of one call of ``model`` on ``tier``, priced from the real catalog."""

    def price(model, tier=None, **counts):
        with patch("worker.tokens.pricing._load_cache", lambda: cache):
            prices = get_model_price(model)
        cost = cost_from_buckets(prices, TokenBuckets(**counts), service_tier=tier)
        assert cost is not None
        return cost

    return price


class TestServiceTierValue:
    @pytest.mark.parametrize(
        "value, tier",
        [
            ("priority", "priority"),
            ("fast", "priority"),
            ("flex", "flex"),
            (" Priority ", "priority"),
            ("FAST", "priority"),
            ("Flex\n", "flex"),
        ],
    )
    def test_fast_and_flex(self, value, tier):
        assert normalize_service_tier(value) == tier

    @pytest.mark.parametrize(
        "value",
        [
            "default",
            "auto",
            "scale",
            "ultrafast",
            "standard",
            "batch",
            "priority-processing",
            "",
            "   ",
            None,
            0,
            1,
            True,
            ["priority"],
            {"tier": "flex"},
            b"flex",
        ],
    )
    def test_everything_else_is_standard(self, value):
        assert normalize_service_tier(value) is None


class TestCatalogTierRates:
    @pytest.mark.parametrize("entry", ENTRIES, ids=[e["modelName"] for e in ENTRIES])
    def test_each_row_has_exactly_its_own_tier_rates(self, entry):
        expected = EXPECTED.get(entry["modelName"], {})
        assert _tier_rates(entry["prices"]) == pytest.approx(expected)
        long = (entry.get("longContext") or {}).get("prices", {})
        expected_long = EXPECTED_LONG.get(entry["modelName"], {})
        assert _tier_rates(long) == pytest.approx(_tier_rates(expected_long))

    @pytest.mark.parametrize("name", sorted(EXPECTED_LONG))
    def test_each_listed_long_card_is_the_page(self, name):
        # Standard and tier long rates together, at the page's 272,000-token threshold.
        assert name in ENTRIES_BY_NAME
        long = ENTRIES_BY_NAME[name].get("longContext")
        assert long is not None, f"{name} has no long-context card"
        assert long["thresholdTokens"] == 272_000
        listed = {key: rate for key, rate in long["prices"].items() if rate is not None}
        assert listed == pytest.approx(EXPECTED_LONG[name])

    @pytest.mark.parametrize("entry", ENTRIES, ids=[e["modelName"] for e in ENTRIES])
    def test_no_row_has_an_unknown_rate_key(self, entry):
        # A misspelt tier key (inputFast, flexInput) would never be priced.
        long = (entry.get("longContext") or {}).get("prices", {})
        assert set(entry["prices"]) | set(long) <= STANDARD_KEYS | TIER_KEYS

    def test_every_expected_row_is_in_the_catalog(self):
        names = {entry["modelName"] for entry in ENTRIES}
        assert set(EXPECTED) <= names
        assert set(EXPECTED_LONG) <= {e["modelName"] for e in ENTRIES if e.get("longContext")}

    def test_rows_neither_page_lists_have_no_tier_rates(self):
        # Neither the pricing page nor the Fast mode page lists these.
        by_name = {entry["modelName"]: entry for entry in ENTRIES}
        for name in (
            "gpt-5-nano",
            "gpt-5.1-codex-mini",
            "gpt-5.1-codex-max",
            "gpt-5.2-codex",
            "o3-mini",
            "o3-pro",
        ):
            assert _tier_rates(by_name[name]["prices"]) == {}


# Synthetic rows for the selection rules, as the worker's cache holds them.
TIERED_ROW = {
    "model_name": "tiered",
    "match_pattern": "(?i)^tiered$",
    "regional_premium": None,
    "prices": {
        "input": 1e-6,
        "output": 2e-6,
        "cacheRead": 1e-7,
        "cacheWrite": 1.25e-6,
        "inputPriority": 2e-6,
        "outputPriority": 4e-6,
        "cacheReadPriority": 2e-7,
        "inputFlex": 0.0,
        "outputFlex": 1e-6,
    },
}
PLAIN_ROW = {
    "model_name": "plain",
    "match_pattern": "(?i)^plain$",
    "regional_premium": None,
    "prices": {"input": 1e-6, "output": 2e-6},
}


class TestTierSelection:
    """Which rate each category uses, on a synthetic row."""

    def _rates(self, model, tier):
        """Each category's rate on ``tier``: the cost of 1M tokens in it, per token."""
        with patch("worker.tokens.pricing._load_cache", lambda: [TIERED_ROW, PLAIN_ROW]):
            prices = get_model_price(model)
        buckets = TokenBuckets(input_uncached=M, output=M, cache_read=M, cache_write=M)
        terms = cost_breakdown_from_buckets(prices, buckets, service_tier=tier)
        return tuple(
            pytest.approx(terms[f"{name}_cost"] / M)
            for name in ("input_uncached", "output", "cache_read", "cache_write")
        )

    def test_fast_uses_its_rates_and_standard_where_it_has_none(self):
        assert self._rates("tiered", "priority") == (2e-6, 4e-6, 2e-7, 1.25e-6)

    def test_fast_is_read_from_the_fast_alias_and_any_case(self):
        assert self._rates("tiered", " FAST ") == (2e-6, 4e-6, 2e-7, 1.25e-6)

    def test_flex_uses_its_rates_and_a_zero_rate_is_real(self):
        assert self._rates("tiered", "flex") == (0.0, 1e-6, 1e-7, 1.25e-6)

    @pytest.mark.parametrize("tier", [None, "default", "auto", "scale", "ultrafast", "", 3])
    def test_any_other_tier_is_standard(self, tier):
        assert self._rates("tiered", tier) == (1e-6, 2e-6, 1e-7, 1.25e-6)

    def test_a_row_without_tier_rates_stays_standard(self):
        assert self._rates("plain", "flex") == (1e-6, 2e-6, 0.0, 0.0)
        assert self._rates("plain", "priority") == (1e-6, 2e-6, 0.0, 0.0)

    def test_the_lookup_itself_is_unchanged(self):
        # The row's card is the same for every call; the tier is picked when pricing.
        with patch("worker.tokens.pricing._load_cache", lambda: [TIERED_ROW]):
            assert get_model_price("tiered") == TIERED_ROW["prices"]

    def test_the_text_estimate_uses_the_tier(self):
        with patch("worker.tokens.pricing._load_cache", lambda: [TIERED_ROW]):
            standard = calculate_cost("tiered", "hello there", "general kenobi")
            fast = calculate_cost(
                "tiered", "hello there", "general kenobi", service_tier="priority"
            )
        assert fast["input_tokens"] == standard["input_tokens"] > 0
        assert fast["cost"] == pytest.approx(
            standard["input_tokens"] * 2e-6 + standard["output_tokens"] * 4e-6
        )


class TestRealRows:
    def test_the_issue_example(self, priced):
        # 1M input + 1M output on gpt-5-mini: $2.25 Standard, $4.05 Fast.
        assert priced("gpt-5-mini", input_uncached=M, output=M) == pytest.approx(2.25)
        assert priced("gpt-5-mini", "priority", input_uncached=M, output=M) == pytest.approx(4.05)
        assert priced("gpt-5-mini", "priority", input_uncached=1_000, output=1_000) == (
            pytest.approx(0.00405)
        )
        # No Flex rate is listed for it: Standard.
        assert priced("gpt-5-mini", "flex", input_uncached=M, output=M) == pytest.approx(2.25)

    def test_issue_example_on_a_listed_row(self, priced):
        # 1M input + 1M output on gpt-5.4-mini: $5.25 Standard, $10.50 Fast, $2.625 Flex.
        assert priced("gpt-5.4-mini", input_uncached=M, output=M) == pytest.approx(5.25)
        assert priced("gpt-5.4-mini", "priority", input_uncached=M, output=M) == pytest.approx(10.5)
        assert priced("gpt-5.4-mini", "flex", input_uncached=M, output=M) == pytest.approx(2.625)

    def test_cache_reads_and_writes_use_the_tier(self, priced):
        # 50K tokens in each bucket: a 150K prompt, on the short card.
        k = 50_000
        cost = priced(
            "gpt-6.1-sol", "priority", input_uncached=k, cache_read=k, cache_write=k, output=k
        )
        assert cost == pytest.approx(0.05 * (4 + 0.20 + 5 + 20))
        cost = priced(
            "gpt-6.1-sol", "flex", input_uncached=k, cache_read=k, cache_write=k, output=k
        )
        assert cost == pytest.approx(0.05 * (1 + 0.05 + 1.25 + 5))

    def test_a_cache_write_fast_does_not_list_stays_standard(self, priced):
        # The page lists no Fast write for the healthcare rows: the Standard $10 applies,
        # and past 272K the long Standard $20.
        cost = priced(
            "gpt-6.3-astra-healthcare", "priority", input_uncached=100_000, cache_write=100_000
        )
        assert cost == pytest.approx(0.1 * 16 + 0.1 * 10)
        cost = priced(
            "gpt-6.3-astra-healthcare", "priority", input_uncached=300_000, cache_write=100_000
        )
        assert cost == pytest.approx(0.3 * 32 + 0.1 * 20)

    def test_a_model_without_flex_is_standard_on_flex(self, priced):
        # gpt-6.2-sol does not support Flex; a "flex" span is priced at Standard.
        cost = priced("gpt-6.2-sol", "flex", input_uncached=100_000, output=100_000)
        assert cost == pytest.approx(0.1 * (2 + 10))

    def test_provider_prefixed_ids_use_the_row_tier_rates(self, priced):
        assert priced("openai/gpt-5.4-mini", "flex", input_uncached=M) == pytest.approx(0.375)
        assert priced("gpt-4o-2024-08-06", "priority", output=M) == pytest.approx(17)


class TestLongContext:
    """A Fast or Flex call over the 272K threshold uses that tier's long rates."""

    def test_fast_over_the_threshold(self, priced):
        cost = priced("gpt-5.6-sol", "priority", input_uncached=300_000, output=10_000)
        assert cost == pytest.approx(0.3 * 20 + 0.01 * 90)

    def test_flex_over_the_threshold(self, priced):
        cost = priced("gpt-5.6-sol", "flex", input_uncached=300_000, output=10_000)
        assert cost == pytest.approx(0.3 * 5 + 0.01 * 22.50)

    @pytest.mark.parametrize(
        "model, short_fast, long_fast",
        [
            ("gpt-5.6-sol", 10, 20),
            ("gpt-5.6-terra", 4, 8),
            ("gpt-5.6-luna", 0.40, 0.80),
            ("gpt-6.2-sol", 4, 8),
            ("gpt-6-astra", 20, 40),
            ("gpt-6.3-astra-healthcare", 16, 32),
        ],
    )
    def test_boundary_on_fast(self, priced, model, short_fast, long_fast):
        assert priced(model, "priority", input_uncached=272_000) == pytest.approx(
            0.272 * short_fast
        )
        assert priced(model, "priority", input_uncached=272_001) == pytest.approx(
            0.272001 * long_fast
        )

    @pytest.mark.parametrize(
        "model, short_flex, long_flex",
        [("gpt-6.1-terra", 0.50, 1), ("gpt-5.4", 1.25, 2.50), ("gpt-6-luna", 0.05, 0.10)],
    )
    def test_boundary_on_flex(self, priced, model, short_flex, long_flex):
        assert priced(model, "flex", input_uncached=272_000) == pytest.approx(0.272 * short_flex)
        assert priced(model, "flex", input_uncached=272_001) == pytest.approx(0.272001 * long_flex)

    @pytest.mark.parametrize("model, short, long", [("gpt-6-sol", 2, 4), ("gpt-6-cyber", 20, 40)])
    def test_boundary_on_standard_for_the_added_cards(self, priced, model, short, long):
        assert priced(model, input_uncached=272_000) == pytest.approx(0.272 * short)
        assert priced(model, input_uncached=272_001) == pytest.approx(0.272001 * long)

    def test_the_reviewed_long_prompts(self, priced):
        # 300K input on gpt-6.2-sol Fast and gpt-6.1-terra Flex were priced at the short
        # rates ($1.20 and $0.15) before these rows had a long card.
        assert priced("gpt-6.2-sol", "priority", input_uncached=300_000) == pytest.approx(2.40)
        assert priced("gpt-6.1-terra", "flex", input_uncached=300_000) == pytest.approx(0.30)

    def test_a_fast_call_with_no_listed_long_fast_rate_uses_the_long_standard_rate(self, priced):
        # The page lists gpt-5.5 Fast only below 272K; past it, the long Standard rate.
        assert priced("gpt-5.5", "priority", input_uncached=300_000) == pytest.approx(0.3 * 10)

    def test_cache_counts_toward_the_threshold_and_price_on_the_long_tier(self, priced):
        cost = priced(
            "gpt-5.6-terra",
            "flex",
            input_uncached=270_000,
            cache_read=1_500,
            cache_write=1_000,
            output=1_000,
        )
        assert cost == pytest.approx(0.27 * 2 + 0.0015 * 0.20 + 0.001 * 2.50 + 0.001 * 9)

    def test_a_long_rate_the_tier_lacks_falls_back_to_the_long_standard_rate(self):
        row = {
            "model_name": "long-tiered",
            "match_pattern": "(?i)^long-tiered$",
            "regional_premium": None,
            "prices": {"input": 1e-6, "output": 2e-6, "inputPriority": 2e-6},
            "long_context": {"threshold": 100, "prices": {"input": 3e-6, "output": 4e-6}},
        }
        with patch("worker.tokens.pricing._load_cache", lambda: [row]):
            card = get_model_price("long-tiered")
        over = cost_from_buckets(
            card, TokenBuckets(input_uncached=101, output=1), service_tier="priority"
        )
        at = cost_from_buckets(
            card, TokenBuckets(input_uncached=100, output=1), service_tier="priority"
        )
        assert over == pytest.approx(101 * 3e-6 + 1 * 4e-6)
        assert at == pytest.approx(100 * 2e-6 + 1 * 2e-6)

    def test_a_summed_span_stays_on_the_short_tier_card(self, cache):
        # Spans that sum several calls are priced on the short card; the tier still applies.
        with patch("worker.tokens.pricing._load_cache", lambda: cache):
            prices = get_model_price("gpt-5.6-sol")
        cost = cost_from_buckets(
            prices,
            TokenBuckets(input_uncached=300_000),
            long_context=False,
            service_tier="flex",
        )
        assert cost == pytest.approx(0.3 * 2.50)


class TestRegionalPremium:
    def test_the_premium_multiplies_the_tier_rates(self, priced):
        assert priced("us.openai.gpt-5.6-sol", "priority", input_uncached=1_000) == pytest.approx(
            1_000 * 10 / M * 1.1
        )
        assert priced("us.openai.gpt-6.1-sol", "flex", output=1_000) == pytest.approx(
            1_000 * 5 / M * 1.1
        )

    def test_the_premium_multiplies_the_long_tier_rates(self, priced):
        assert priced("us.openai.gpt-5.6-sol", "priority", input_uncached=300_000) == pytest.approx(
            0.3 * 20 * 1.1
        )

    def test_global_ids_have_no_premium(self, priced):
        assert priced(
            "global.openai.gpt-5.6-sol", "priority", input_uncached=1_000
        ) == pytest.approx(1_000 * 10 / M)


class TestLoader:
    def test_tier_rows_load_into_the_short_and_long_cards(self, cache):
        sol = next(entry for entry in cache if entry["model_name"] == "gpt-5.6-sol")
        assert sol["prices"]["inputPriority"] == pytest.approx(10 / M)
        assert sol["prices"]["cacheWriteFlex"] == pytest.approx(3.125 / M)
        assert sol["long_context"]["prices"]["outputPriority"] == pytest.approx(90 / M)
        assert sol["long_context"]["prices"]["cacheReadFlex"] == pytest.approx(0.50 / M)
        assert not any(key.endswith("_long") for key in sol["prices"])

    def test_a_zero_tier_rate_survives_the_loader(self):
        from decimal import Decimal

        rows = [
            ("z", "(?i)^z$", None, None, "input", Decimal("0.000001")),
            ("z", "(?i)^z$", None, None, "inputFlex", Decimal("0")),
        ]
        (entry,) = load_cache(rows)
        assert entry["prices"]["inputFlex"] == 0.0
        with patch("worker.tokens.pricing._load_cache", lambda: [entry]):
            prices = get_model_price("z")
        assert cost_from_buckets(prices, TokenBuckets(input_uncached=1_000)) == pytest.approx(0.001)
        assert cost_from_buckets(
            prices, TokenBuckets(input_uncached=1_000), service_tier="flex"
        ) == pytest.approx(0.0)
