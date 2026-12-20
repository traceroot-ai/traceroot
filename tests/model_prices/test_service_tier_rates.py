"""The price check does not compare OpenAI service-tier rates yet.

A row's Fast ("priority") and Flex rates sit next to its Standard ones, as
inputPriority, cacheReadFlex and so on, in its prices and its longContext prices. The
check reads only the Standard rates, so adding tier rates is no finding: not a row
problem, and not an unexplained change under --baseline or --track.
"""

from scripts.model_prices.catalogs import validate_rows
from scripts.model_prices.checks import find_row_problems
from tests.model_prices.samples import compare, ll_entry, md_catalog, md_model, row

TIER_RATES = {
    "inputPriority": 4e-6,
    "outputPriority": 2e-5,
    "cacheReadPriority": 4e-7,
    "cacheWritePriority": 5e-6,
    "inputFlex": 1e-6,
    "outputFlex": 5e-6,
    "cacheReadFlex": 1e-7,
    "cacheWriteFlex": 1.25e-6,
}


def _with_tiers(plain: dict) -> dict:
    tiered = {**plain, "prices": {**plain["prices"], **TIER_RATES}}
    tiered["longContext"] = {
        "thresholdTokens": 272000,
        "prices": {"input": 4e-6, "output": 1.5e-5, **TIER_RATES},
    }
    return tiered


def test_tier_rates_are_not_a_row_problem():
    rows = validate_rows([_with_tiers(row("gpt-t", "openai", input_=2e-6, output=1e-5))])
    assert find_row_problems(rows) == []


def test_adding_tier_rates_is_not_a_change_to_explain():
    plain = row("gpt-t", "openai", input_=2e-6, output=1e-5)
    plain["longContext"] = {"thresholdTokens": 272000, "prices": {"input": 4e-6, "output": 1.5e-5}}
    litellm = {"gpt-t": ll_entry("openai", input_=2e-6, output=1e-5)}
    modelsdev = md_catalog(openai={"gpt-t": md_model(input_=2e-6, output=1e-5)})

    assert compare([plain], [_with_tiers(plain)], litellm, modelsdev) == {"fixes": [], "adds": []}
