"""Bedrock IDs AWS bills at rates no model row has, each priced by its own row.

Each row is named exactly the ID and holds the on-demand rates AWS's public price list
gives for it (2026-12-22), USD per 1M tokens:
https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/region_index.json
for Anthropic and OpenAI (offer 20261222103136), and .../AmazonBedrock/current/region_index.json
for xAI and Kimi (offer 20261222070400).

A GovCloud ID (us-gov.) bills the standard tier of us-gov-west-1 and us-gov-east-1,
which list the same rates for every model here. AWS sets those rates per model: 1.2x
the global card for Claude, 1.35x for OpenAI and 1.32x for Grok, so no single multiplier
gives them. The rows carry AWS's rates as they are and no regionalPremium, and us-gov.
is not a regional profile.

Kimi K3's Bedrock profiles bill a 30-minute cache write at 3.75 per 1M on the global
tier, where Moonshot's own API, the kimi-k3 row, charges 3. Their rows hold AWS's
global card, and the us. and in. rows take the 1.1 regionalPremium that gives AWS's
regional standard rate, as every other regional Bedrock ID does.
"""

import re

import pytest

from tests.fixtures.price_catalog import catalog_cache, catalog_entries
from worker.tokens.pricing import _REGIONAL_PROFILE, _rates_for, get_model_price

_KEYS = ("input", "output", "cacheRead", "cacheWrite", "cacheWrite1h")

# AWS's GovCloud standard rates per 1M tokens: input, output, cache read, cache write,
# 1-hour cache write (None where AWS lists no such rate).
GOVCLOUD_RATES = {
    "us-gov.anthropic.claude-fable-5-1": (12, 60, 0.30, 15, 24),
    "us-gov.anthropic.claude-fable-5-2": (9.6, 48, 0.24, 12, 19.2),
    "us-gov.anthropic.claude-haiku-5-5": (0.12, 0.60, 0.012, 0.15, 0.24),
    "us-gov.anthropic.claude-mythos-5-2": (9.6, 48, 0.24, 12, 19.2),
    "us-gov.anthropic.claude-opus-4-8": (6, 30, 0.60, 7.5, 12),
    "us-gov.anthropic.claude-opus-5": (6, 30, 0.60, 7.5, 12),
    "us-gov.anthropic.claude-opus-5-5": (4.8, 24, 0.24, 6, 9.6),
    "us-gov.anthropic.claude-opus-5-6": (4.8, 24, 0.24, 6, 9.6),
    "us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0": (3.6, 18, 0.36, 4.5, 7.2),
    "us-gov.anthropic.claude-sonnet-5": (2.4, 12, 0.24, 3, 4.8),
    "us-gov.anthropic.claude-sonnet-5-5": (2.4, 12, 0.12, 3, 4.8),
    "us-gov.anthropic.claude-sonnet-5-6": (2.4, 12, 0.12, 3, 4.8),
    "us-gov.openai.gpt-5.4": (3.375, 20.25, 0.3375, None, None),
    "us-gov.openai.gpt-5.6-cyber": (16.875, 101.25, 1.6875, 21.09375, None),
    "us-gov.openai.gpt-5.6-luna": (0.27, 1.62, 0.027, 0.3375, None),
    "us-gov.openai.gpt-5.6-terra": (2.70, 16.20, 0.27, 3.375, None),
    "us-gov.xai.grok-4.6": (2.64, 7.92, 0.66, None, None),
    "us-gov.xai.grok-4.7": (2.64, 7.92, 0.66, None, None),
}

# AWS's GovCloud "Long Context" rates per 1M tokens, with the model's own threshold:
# the price list names the tier but not its size, and these are the thresholds the
# model's own row already applies to its other Bedrock IDs.
GOVCLOUD_LONG = {
    "us-gov.anthropic.claude-haiku-5-5": (100_000, (0.60, 3, 0.06, 0.75, 1.2)),
    "us-gov.openai.gpt-5.6-luna": (272_000, (0.54, 2.43, 0.054, 0.675, None)),
    "us-gov.openai.gpt-5.6-terra": (272_000, (5.40, 24.30, 0.54, 6.75, None)),
}

# GovCloud rows that also take a trailing [1m], the suffix that asks Claude Code for the
# 1M context window, as their models' first-party rows do. It changes no rate.
ONE_M_GOVCLOUD = {
    "us-gov.anthropic.claude-haiku-5-5",
    "us-gov.anthropic.claude-opus-5-5",
    "us-gov.anthropic.claude-sonnet-5",
    "us-gov.anthropic.claude-sonnet-5-5",
}

# The model row each GovCloud ID belongs to: its other IDs must price as before.
BASE_ROWS = {
    model_id: re.sub(r"^us-gov\.[a-z]+\.", "", model_id).removesuffix("-20250929-v1:0")
    for model_id in GOVCLOUD_RATES
}

# GovCloud spellings AWS does not list, which no row prices. None may fall through to
# the model's own row.
UNPRICED_GOVCLOUD_IDS = [
    "us-gov.anthropic.claude-opus-5-5-v1:0",
    "us-gov.anthropic.claude-sonnet-4-5",
    "us-gov.anthropic.claude-sonnet-4-5-20250929-v2:0",
    "us-gov.xai.grok-4-6",
    "us-gov.openai.gpt-5-4",
]


def _per_token(rates):
    return {key: None if rate is None else rate / 1e6 for key, rate in zip(_KEYS, rates)}


def _billed(card: dict, key: str) -> float | None:
    """A rate on a price card, or None when the card has none."""
    return card.get(key) or None


def _approx(rate: float | None):
    return None if rate is None else pytest.approx(rate)


def _entry(model_name: str) -> dict:
    return next(entry for entry in catalog_entries() if entry["modelName"] == model_name)


@pytest.fixture(scope="module")
def real_cache():
    return catalog_cache()


@pytest.fixture
def real_prices(real_cache, monkeypatch):
    monkeypatch.setattr("worker.tokens.pricing._load_cache", lambda: real_cache)


class TestGovCloudRows:
    @pytest.mark.parametrize("model_id", GOVCLOUD_RATES)
    def test_row_holds_awss_govcloud_rates(self, model_id):
        entry = _entry(model_id)
        expected = {key: rate for key, rate in _per_token(GOVCLOUD_RATES[model_id]).items() if rate}
        stored = {key: rate for key, rate in entry["prices"].items() if rate is not None}
        assert stored == pytest.approx(expected)
        assert entry.get("regionalPremium") is None

    @pytest.mark.parametrize("model_id", GOVCLOUD_RATES)
    def test_long_context_card_is_awss(self, model_id):
        long = _entry(model_id).get("longContext")
        if model_id not in GOVCLOUD_LONG:
            assert long is None
            return
        threshold, rates = GOVCLOUD_LONG[model_id]
        assert long["thresholdTokens"] == threshold
        expected = {key: rate for key, rate in _per_token(rates).items() if rate}
        assert long["prices"] == pytest.approx(expected)

    @pytest.mark.parametrize("model_id", GOVCLOUD_RATES)
    def test_lookup_bills_the_rates_with_no_premium(self, real_prices, model_id):
        price = get_model_price(model_id)
        assert price is not None, model_id
        for key, rate in _per_token(GOVCLOUD_RATES[model_id]).items():
            assert _billed(price, key) == _approx(rate), key
        if model_id in GOVCLOUD_LONG:
            threshold, rates = GOVCLOUD_LONG[model_id]
            assert price["long"]["threshold"] == threshold
            for key, rate in _per_token(rates).items():
                assert _billed(price["long"]["prices"], key) == _approx(rate), key

    @pytest.mark.parametrize("model_id", GOVCLOUD_RATES)
    def test_case_does_not_change_the_row(self, real_prices, model_id):
        price = get_model_price(model_id)
        assert price is not None
        assert get_model_price(model_id.upper()) == price

    def test_us_gov_is_not_a_regional_profile(self):
        # A premium on a GovCloud row would still not apply: the rates are AWS's.
        assert _REGIONAL_PROFILE.match("us-gov.anthropic.claude-opus-5-5") is None
        card = {"input": 4.8e-6, "output": 2.4e-5}
        priced = _rates_for(
            {"prices": card, "regional_premium": 1.1}, "us-gov.anthropic.claude-opus-5-5"
        )
        assert priced == card


class TestGovCloudIdsMatchOnlyTheirOwnRow:
    @pytest.mark.parametrize("model_id", GOVCLOUD_RATES)
    def test_no_other_row_matches(self, model_id):
        matching = [
            entry["modelName"]
            for entry in catalog_entries()
            if re.search(entry["matchPattern"], model_id, re.IGNORECASE)
        ]
        assert matching == [model_id]

    @pytest.mark.parametrize("model_id", UNPRICED_GOVCLOUD_IDS)
    def test_unlisted_govcloud_ids_stay_unpriced(self, real_prices, model_id):
        assert get_model_price(model_id) is None

    @pytest.mark.parametrize("model_id", GOVCLOUD_RATES)
    @pytest.mark.parametrize("prefix", ["", "global.", "us.", "eu.", "gov.", "us-gov-west-1."])
    def test_a_govcloud_row_takes_no_other_profile(self, model_id, prefix):
        other = prefix + model_id.removeprefix("us-gov.")
        assert not re.search(_entry(model_id)["matchPattern"], other, re.IGNORECASE)


class TestTheModelsOtherIdsAreUnchanged:
    @pytest.mark.parametrize("model_id", GOVCLOUD_RATES)
    @pytest.mark.parametrize("prefix,premium", [("global.", None), ("us.", 1.1), ("", None)])
    def test_other_bedrock_profiles_bill_the_model_row(
        self, real_prices, model_id, prefix, premium
    ):
        base = _entry(BASE_ROWS[model_id])
        vendor = model_id.split(".")[1]
        other = f"{prefix}{vendor}.{model_id.split('.', 2)[2]}" if prefix else BASE_ROWS[model_id]
        if not re.search(base["matchPattern"], other, re.IGNORECASE):
            pytest.skip(f"{base['modelName']} does not take {other}")
        price = get_model_price(other)
        assert price is not None
        scale = premium or 1
        for key in ("input", "output", "cacheRead", "cacheWrite"):
            rate = base["prices"].get(key)
            assert _billed(price, key) == _approx(None if rate is None else rate * scale), key


# AWS's Kimi K3 rates per 1M tokens: input, output, cache read, cache write (30-minute
# TTL; AWS lists no 1-hour write). Global standard in every commercial region; regional
# standard in us-east-1, us-east-2, us-west-1 and us-west-2 (us.) and ap-south-1 and
# ap-south-2 (in.).
KIMI_K3_RATES = {
    "global.moonshotai.kimi-k3": (3, 15, 0.30, 3.75, None),
    "us.moonshotai.kimi-k3": (3.3, 16.5, 0.33, 4.125, None),
    "in.moonshotai.kimi-k3": (3.3, 16.5, 0.33, 4.125, None),
}


class TestKimiK3BedrockRows:
    @pytest.mark.parametrize("model_id", KIMI_K3_RATES)
    def test_lookup_bills_awss_rates(self, real_prices, model_id):
        price = get_model_price(model_id)
        assert price is not None
        for key, rate in _per_token(KIMI_K3_RATES[model_id]).items():
            assert _billed(price, key) == _approx(rate), key

    @pytest.mark.parametrize("model_id", KIMI_K3_RATES)
    def test_rows_hold_the_global_card(self, model_id):
        entry = _entry(model_id)
        stored = {key: rate for key, rate in entry["prices"].items() if rate is not None}
        expected = _per_token(KIMI_K3_RATES["global.moonshotai.kimi-k3"])
        assert stored == pytest.approx({key: rate for key, rate in expected.items() if rate})
        premium = None if model_id.startswith("global.") else 1.1
        assert entry.get("regionalPremium") == premium

    @pytest.mark.parametrize("model_id", KIMI_K3_RATES)
    def test_no_other_row_matches(self, model_id):
        matching = [
            entry["modelName"]
            for entry in catalog_entries()
            if re.search(entry["matchPattern"], model_id, re.IGNORECASE)
        ]
        assert matching == [model_id]

    @pytest.mark.parametrize("model_id", KIMI_K3_RATES)
    @pytest.mark.parametrize("suffix", [".1", "-0905", "-thinking", "[1m]"])
    def test_a_kimi_row_takes_no_other_model(self, model_id, suffix):
        assert not re.search(_entry(model_id)["matchPattern"], model_id + suffix, re.IGNORECASE)

    @pytest.mark.parametrize(
        "model_id",
        [
            # In-region: AWS bills it 3.30 / 16.50 / 0.33 / 4.125 in commercial regions
            # and 3.96 / 19.80 / 0.396 / 4.95 in GovCloud, so no one rate is its price.
            "moonshotai.kimi-k3",
            "us-gov.moonshotai.kimi-k3",
        ],
    )
    def test_other_bedrock_kimi_ids_stay_unpriced(self, real_prices, model_id):
        assert get_model_price(model_id) is None

    @pytest.mark.parametrize("model_id", ["kimi-k3", "moonshot/kimi-k3"])
    def test_moonshots_own_kimi_k3_keeps_its_rates(self, real_prices, model_id):
        price = get_model_price(model_id)
        own = _entry("kimi-k3")["prices"]
        assert own["cacheWrite"] == pytest.approx(3e-6)
        for key in _KEYS:
            assert price[key] == pytest.approx(own[key]), key


class TestNewRowPatterns:
    @pytest.mark.parametrize("model_id", [*GOVCLOUD_RATES, *KIMI_K3_RATES])
    def test_pattern_is_the_id_anchored_at_both_ends(self, model_id):
        # Without the ^ or the $, the row would also price longer IDs, such as a -v1:0
        # spelling or a prefix AWS bills at other rates.
        pattern = _entry(model_id)["matchPattern"]
        assert pattern.startswith("(?i)^")
        assert pattern.endswith("$")
        assert re.fullmatch(r"[a-z0-9.:-]+", model_id)
        tail = r"(\[1m\])?$" if model_id in ONE_M_GOVCLOUD else "$"
        assert pattern == "(?i)^" + model_id.replace(".", r"\.") + tail
