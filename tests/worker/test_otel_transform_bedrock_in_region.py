"""Bedrock in-region model IDs, which carry only the vendor (openai.gpt-6-sol), priced
end to end at the regional premium AWS bills them at, or at their GovCloud rate when the
span says AWS GovCloud served the call.

Each span runs through the real ingest transform with the worker's price cache built from
the real standard-model-prices.json, the way the price sync writes it. No price lookup is
mocked. The stored record then goes through the trace reader's cost breakdown, which has
only the stored model, tokens and cost to work from.
"""

import json
from pathlib import Path
from unittest.mock import patch

import pytest

from rest.services.trace_reader import span_cost_details
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse

PRICES_JSON = (
    Path(__file__).resolve().parents[2]
    / "frontend"
    / "packages"
    / "core"
    / "src"
    / "standard-model-prices.json"
)

# 1200 prompt tokens, 200 of them read from the cache and 100 written to it, and 100
# completion tokens.
PROMPT, READ, WRITE, COMPLETION = 1200, 200, 100, 100
UNCACHED = PROMPT - READ - WRITE


def _price_cache() -> list[dict]:
    """The worker's price cache as _load_cache builds it from the synced tables: rows in
    model_name order, null rates left out."""
    cache = []
    for row in json.loads(PRICES_JSON.read_text()):
        entry = {
            "model_name": row["modelName"],
            "match_pattern": row["matchPattern"],
            "regional_premium": row.get("regionalPremium"),
            "prices": {k: v for k, v in row["prices"].items() if v is not None},
        }
        long = row.get("longContext") or {}
        if long.get("thresholdTokens") is not None:
            entry["long_context"] = {
                "threshold": long["thresholdTokens"],
                "prices": {k: v for k, v in long["prices"].items() if v is not None},
            }
        cache.append(entry)
    return sorted(cache, key=lambda entry: entry["model_name"])


@pytest.fixture(autouse=True)
def real_prices():
    cache = _price_cache()
    with patch("worker.tokens.pricing._load_cache", lambda: cache):
        yield


def _ingest(model_id: str, endpoint: dict | None = None) -> dict:
    """An LLM span with reported usage, plus the endpoint attributes given."""
    attributes = [
        make_attr("openinference.span.kind", "LLM"),
        make_attr("llm.model_name", model_id),
        make_attr("llm.token_count.prompt", PROMPT),
        make_attr("llm.token_count.completion", COMPLETION),
        make_attr("llm.token_count.prompt_details.cache_read", READ),
        make_attr("llm.token_count.prompt_details.cache_write", WRITE),
        *(make_attr(key, value) for key, value in (endpoint or {}).items()),
    ]
    span = make_span("aa" * 16, "bb" * 8, name="bedrock.converse", attributes=attributes)
    _, records = transform_otel_to_clickhouse(make_otel_payload([span]), "proj-1")
    (record,) = records
    return record


def _breakdown(record: dict) -> dict[str, float]:
    return span_cost_details(
        record["model_name"],
        record["input_tokens"],
        record["output_tokens"],
        record["usage_details"],
        record.get("cost"),
    )


def _expected(input_, output, cache_read, cache_write):
    """Each category's cost at these USD-per-1M rates."""
    return {
        "input_uncached_cost": UNCACHED * input_ / 1e6,
        "cache_read_cost": READ * cache_read / 1e6,
        "cache_write_cost": WRITE * cache_write / 1e6,
        "output_cost": COMPLETION * output / 1e6,
    }


@pytest.mark.parametrize(
    "model_id,rates",
    [
        # AWS's Bedrock Price List, us-east-1, in-region standard tier, USD per 1M tokens
        # on 2026-12-22: input, output, cache read, cache write. Each is the row's x1.1.
        ("openai.gpt-6-sol", (2.2, 11.0, 0.22, 2.75)),
        ("anthropic.claude-opus-4-6-v1", (5.5, 27.5, 0.55, 6.875)),
        # Matched on main too, at the row's own rates.
        ("anthropic.claude-sonnet-5-5", (2.2, 11.0, 0.11, 2.75)),
        # The row has no cache-write rate, and AWS lists none.
        ("xai.grok-4.6", (2.2, 6.6, 0.55, 0.0)),
    ],
)
def test_in_region_span_is_priced_at_the_regional_premium(model_id, rates):
    record = _ingest(model_id)
    expected = _expected(*rates)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


@pytest.mark.parametrize(
    "model_id,rates",
    [
        # Bedrock's global profile is the row's own rates.
        ("global.openai.gpt-6-sol", (2.0, 10.0, 0.2, 2.5)),
        # A row with no regionalPremium: AWS bills Opus 4.1 in-region at its own rates.
        ("anthropic.claude-opus-4-1-20250805-v1:0", (15.0, 75.0, 1.5, 18.75)),
    ],
)
def test_global_and_no_premium_spans_keep_the_rows_own_rates(model_id, rates):
    record = _ingest(model_id)
    expected = _expected(*rates)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


@pytest.mark.parametrize(
    "model_id",
    [
        "openai.gpt-5.6-cyber",
        "xai.grok-4.3",
        # AWS serves these only through a us. or global. profile (model cards, 2026-12-23).
        "xai.grok-4.7",
        "anthropic.claude-sonnet-5-6",
    ],
)
def test_in_region_ids_aws_does_not_confirm_record_no_cost(model_id):
    record = _ingest(model_id)

    assert record.get("cost") is None
    assert record["input_tokens"] == PROMPT
    assert _breakdown(record) == {}


# ---------------------------------------------------------------------------
# An in-region ID called in AWS GovCloud (US). AWS bills it at its GovCloud rate, not
# the commercial premium: GPT-5.4's model card lists in-region (bedrock-mantle) at 2.75 /
# 0.275 / 16.50 per 1M in commercial regions and 3.375 / 0.3375 / 20.25 in us-gov-west-1.
# ---------------------------------------------------------------------------

# Shaped like the price file's us-gov. rows: the ID as an anchored pattern, no premium.
GOVCLOUD_ROWS = [
    {
        "model_name": "us-gov.openai.gpt-5.4",
        "match_pattern": r"(?i)^us-gov\.openai\.gpt-5\.4$",
        "regional_premium": None,
        "prices": {"input": 3.375e-6, "output": 2.025e-5, "cacheRead": 3.375e-7},
    },
]
GPT_54_GOVCLOUD = (3.375, 20.25, 0.3375, 0.0)
GPT_54_COMMERCIAL = (2.75, 16.5, 0.275, 0.0)

GOVCLOUD_MANTLE = "bedrock-mantle.us-gov-west-1.api.aws"


@pytest.fixture
def govcloud_rows():
    cache = sorted(_price_cache() + GOVCLOUD_ROWS, key=lambda entry: entry["model_name"])
    with patch("worker.tokens.pricing._load_cache", lambda: cache):
        yield


@pytest.mark.parametrize(
    "endpoint",
    [
        # An OpenAI client on bedrock-mantle: OTel's openai-v2 and OpenInference's OpenAI
        # instrumentations record the base URL's host.
        {"server.address": GOVCLOUD_MANTLE},
        {"server.address": "BEDROCK-MANTLE.US-GOV-WEST-1.API.AWS"},
        {"server.address": f"{GOVCLOUD_MANTLE}:443"},
        # Some OpenAI client instrumentations record the whole base URL.
        {"gen_ai.openai.api_base": f"https://{GOVCLOUD_MANTLE}/openai/v1/"},
        # OTel's botocore instrumentation records the call's region and endpoint host.
        {
            "cloud.region": "us-gov-west-1",
            "server.address": "bedrock-runtime.us-gov-west-1.amazonaws.com",
        },
        {"cloud.region": "us-gov-east-1"},
        # AWS's FIPS endpoints, and a VPC endpoint's own name for bedrock-runtime.
        {"server.address": "bedrock-runtime-fips.us-gov-west-1.amazonaws.com"},
        {"server.address": "bedrock-fips.us-gov-east-1.amazonaws.com"},
        {"server.address": "vpce-0a1b2c3d-e5f6.bedrock-runtime.us-gov-west-1.vpce.amazonaws.com"},
        {"gen_ai.openai.api_base": f"https://{GOVCLOUD_MANTLE}./openai/v1"},
        # Base URLs that URL parsing, as a JavaScript client's request does, reads as the
        # GovCloud host: one slash, none, backslashes or three slashes after the scheme.
        {"gen_ai.openai.api_base": f"https:/{GOVCLOUD_MANTLE}/openai/v1"},
        {"gen_ai.openai.api_base": f"https:{GOVCLOUD_MANTLE}/openai/v1"},
        {"gen_ai.openai.api_base": f"https:\\\\{GOVCLOUD_MANTLE}/openai/v1"},
        {"gen_ai.openai.api_base": f"https:///{GOVCLOUD_MANTLE}/openai/v1"},
        # The Bedrock endpoint says where the call was served, whatever cloud.region says.
        {"cloud.region": "us-east-1", "server.address": GOVCLOUD_MANTLE},
    ],
)
def test_a_govcloud_span_prices_an_in_region_id_from_its_govcloud_row(govcloud_rows, endpoint):
    record = _ingest("openai.gpt-5.4", endpoint)
    expected = _expected(*GPT_54_GOVCLOUD)

    assert record["model_name"] == "openai.gpt-5.4"
    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


@pytest.mark.parametrize(
    "endpoint",
    [
        {},
        {"server.address": "bedrock-mantle.us-east-1.api.aws"},
        {"server.address": "bedrock-mantle.us-west-2.api.aws"},
        {"cloud.region": "us-east-1", "server.address": "bedrock-runtime.us-east-1.amazonaws.com"},
        # A gateway's host says nothing about the region behind it.
        {"server.address": "llm-gateway.example.com"},
        {"server.address": "us-gov-west-1-proxy.example.com"},
        {"server.address": 443},
        {"server.address": "[not-a-host"},
        {"gen_ai.openai.api_base": "http://[not-a-host/v1"},
    ],
)
def test_other_spans_keep_the_commercial_in_region_rate(govcloud_rows, endpoint):
    record = _ingest("openai.gpt-5.4", endpoint)
    expected = _expected(*GPT_54_COMMERCIAL)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


@pytest.mark.parametrize(
    "endpoint",
    [
        # An API Gateway runs in GovCloud, but its integration picks the backend, which
        # can be commercial bedrock-mantle.
        {"server.address": "example.execute-api.us-gov-west-1.amazonaws.com"},
        {"gen_ai.openai.api_base": "https://example.execute-api.us-gov-west-1.amazonaws.com/v1"},
        # A GovCloud region as a whole label of a host that isn't Bedrock's.
        {"server.address": "us-gov-west-1.proxy.example.com"},
        {"gen_ai.openai.api_base": "https://llm.us-gov-west-1.example.com/v1"},
        {"server.address": "bedrock-mantle.us-gov-west-1.example.com"},
        # A backslash ends the host, so the request went to proxy.example.com.
        {"gen_ai.openai.api_base": f"https://proxy.example.com\\@{GOVCLOUD_MANTLE}/v1"},
    ],
)
def test_a_host_that_is_not_bedrocks_names_no_govcloud_region(govcloud_rows, endpoint):
    record = _ingest("openai.gpt-5.4", endpoint)
    expected = _expected(*GPT_54_COMMERCIAL)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


@pytest.mark.parametrize(
    "endpoint",
    [
        {"cloud.region": "us-gov-west-1", "server.address": "bedrock-mantle.us-east-1.api.aws"},
        {
            "cloud.region": "us-gov-east-1",
            "gen_ai.openai.api_base": "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1",
        },
    ],
)
def test_a_commercial_bedrock_endpoint_beats_a_govcloud_cloud_region(govcloud_rows, endpoint):
    # cloud.region can be the resource's region copied onto the span, not the endpoint's.
    record = _ingest("openai.gpt-5.4", endpoint)
    expected = _expected(*GPT_54_COMMERCIAL)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


def test_a_govcloud_span_with_no_govcloud_row_records_no_cost(govcloud_rows):
    # No us-gov. row for GPT-6 Sol (AWS sells it in-region only in us-east-1), so the
    # call is priced like us-gov.openai.gpt-6-sol: not at all, never at the commercial x1.1.
    record = _ingest("openai.gpt-6-sol", {"server.address": GOVCLOUD_MANTLE})

    assert record.get("cost") is None
    assert record["input_tokens"] == PROMPT
    assert _breakdown(record) == {}


def test_a_govcloud_span_of_a_model_with_no_govcloud_price_records_no_cost():
    # The real price file. AWS serves Haiku 4.5 in-region in us-gov-west-1 but lists no
    # GovCloud price for it, so the file has no us-gov. row for it: no cost, and not the
    # commercial premium the same ID is priced at elsewhere.
    commercial = _ingest(
        "anthropic.claude-haiku-4-5", {"server.address": "bedrock-mantle.us-east-1.api.aws"}
    )
    record = _ingest("anthropic.claude-haiku-4-5", {"server.address": GOVCLOUD_MANTLE})

    assert commercial["cost"] == pytest.approx(sum(_expected(1.1, 5.5, 0.11, 1.375).values()))
    assert record.get("cost") is None
    assert _breakdown(record) == {}


@pytest.mark.parametrize(
    "model_id,rates",
    [
        # A profile ID already names where it runs and is priced as sent.
        ("us-gov.openai.gpt-5.4", GPT_54_GOVCLOUD),
        ("global.openai.gpt-6-sol", (2.0, 10.0, 0.2, 2.5)),
    ],
)
def test_a_profile_id_on_a_govcloud_span_is_priced_as_sent(govcloud_rows, model_id, rates):
    record = _ingest(model_id, {"server.address": GOVCLOUD_MANTLE})
    expected = _expected(*rates)

    assert record["cost"] == pytest.approx(sum(expected.values()))
    assert _breakdown(record) == pytest.approx(expected)


def _ingest_text(model_id: str, endpoint: dict) -> dict:
    """An LLM span with no reported usage, so its tokens are estimated from the text."""
    attributes = [
        make_attr("openinference.span.kind", "LLM"),
        make_attr("llm.model_name", model_id),
        make_attr("input.value", "What does Amazon Bedrock offer in GovCloud? " * 20),
        make_attr("output.value", "It offers in-region and geo inference. " * 5),
        *(make_attr(key, value) for key, value in endpoint.items()),
    ]
    span = make_span("cc" * 16, "dd" * 8, name="chat", attributes=attributes)
    _, records = transform_otel_to_clickhouse(make_otel_payload([span]), "proj-1")
    (record,) = records
    return record


def test_an_estimated_govcloud_span_is_priced_from_its_govcloud_row(govcloud_rows):
    commercial_mantle = {"server.address": "bedrock-mantle.us-east-1.api.aws"}
    commercial = _ingest_text("openai.gpt-5.4", commercial_mantle)
    govcloud = _ingest_text("openai.gpt-5.4", {"server.address": GOVCLOUD_MANTLE})

    # The same token estimate, priced 3.375 / 2.75 higher: GovCloud's rates are the
    # OpenAI card x1.35 on input and output, against x1.1.
    assert govcloud["input_tokens"] == commercial["input_tokens"] > 0
    assert govcloud["output_tokens"] == commercial["output_tokens"] > 0
    assert govcloud["cost"] == pytest.approx(commercial["cost"] * 1.35 / 1.1)
