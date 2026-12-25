"""Host rows in the real price file: Groq's own rows for the gpt-oss models it serves.

A host row is named <host>/<model ID> and is looked up only for a span that names the
host, so adding one must leave every other lookup as it was (#3317).
"""

from unittest.mock import patch

import pytest

from tests.fixtures.price_catalog import catalog_entries, load_cache, synced_rows
from worker.tokens.pricing import PRICE_HOSTS, get_model_price

GROQ_RATES = {
    "openai/gpt-oss-120b": {"input": 0.33e-6, "cacheRead": 0.17e-6, "output": 0.71e-6},
    "openai/gpt-oss-20b": {"input": 0.17e-6, "cacheRead": 0.09e-6, "output": 0.36e-6},
}
# The same models as other hosts and gateways name them.
OTHER_SPELLINGS = [
    "openai/gpt-oss-120b",
    "gpt-oss-120b",
    "openai/gpt-oss-20b",
    "gpt-oss-20b",
    "openrouter/openai/gpt-oss-120b",
    "openai.gpt-oss-120b-1:0",
    "us.openai.gpt-oss-120b-1:0",
    "fireworks_ai/openai/gpt-oss-120b",
]


def _host_row(entry: dict) -> bool:
    return entry["modelName"].split("/", 1)[0] in PRICE_HOSTS


@pytest.fixture(scope="module")
def caches():
    entries = catalog_entries()
    return {
        "with_host_rows": load_cache(synced_rows(entries)),
        "without_host_rows": load_cache(synced_rows([e for e in entries if not _host_row(e)])),
    }


def _price(cache, model, host=None):
    with patch("worker.tokens.pricing._load_cache", lambda: cache):
        return get_model_price(model, host)


@pytest.mark.parametrize("model", list(GROQ_RATES))
def test_groq_prices_its_gpt_oss_models_at_its_own_rates(caches, model):
    prices = _price(caches["with_host_rows"], model, "groq")

    assert prices is not None
    for key, rate in GROQ_RATES[model].items():
        assert prices[key] == pytest.approx(rate)
    assert not prices.get("cacheWrite")


@pytest.mark.parametrize("model", OTHER_SPELLINGS)
def test_the_groq_rows_price_no_model_id_without_the_host(caches, model):
    assert _price(caches["with_host_rows"], model) is None


def test_the_hosts_rows_are_named_after_the_host_and_the_model_id():
    rows = [entry for entry in catalog_entries() if _host_row(entry)]

    assert {(row["modelName"], row["provider"]) for row in rows} == {
        ("groq/openai/gpt-oss-120b", "groq"),
        ("groq/openai/gpt-oss-20b", "groq"),
    }


def test_no_other_row_matches_a_host_lookup(caches):
    # A lookup with a host is <host>/<model ID>, which no row but the host's matches.
    for entry in catalog_entries():
        if not _host_row(entry):
            for host in PRICE_HOSTS:
                assert _price(caches["with_host_rows"], entry["modelName"], host) is None


def test_every_other_lookup_is_unchanged_by_the_host_rows(caches):
    names = [e["modelName"] for e in catalog_entries() if not _host_row(e)]
    aliases = [
        f"{prefix}{name}"
        for name in names
        for prefix in ("", "openai/", "anthropic/", "us.anthropic.", "global.openai.", "azure/")
    ]
    for model in [*aliases, *OTHER_SPELLINGS, "llama-3.3-70b-versatile"]:
        assert _price(caches["with_host_rows"], model) == _price(
            caches["without_host_rows"], model
        ), model


def test_a_regional_bedrock_id_keeps_its_premium(caches):
    prices = _price(caches["with_host_rows"], "us.anthropic.claude-sonnet-5-5")

    assert prices["input"] == pytest.approx(2e-6 * 1.1)
    assert prices["output"] == pytest.approx(1e-5 * 1.1)
    # Groq has no row for it, so a Groq lookup finds nothing and ingest uses the above.
    assert _price(caches["with_host_rows"], "us.anthropic.claude-sonnet-5-5", "groq") is None


def test_a_model_id_that_already_names_groq_is_priced_by_name(caches):
    prices = _price(caches["with_host_rows"], "groq/openai/gpt-oss-120b")

    assert prices["input"] == pytest.approx(0.33e-6)
    assert prices["output"] == pytest.approx(0.71e-6)
