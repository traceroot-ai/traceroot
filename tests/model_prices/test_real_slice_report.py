"""Reports built from the verbatim catalog slices in fixtures for a few rows shaped like
the real price file's. The first is pinned in full, so reading regionalPremium and
longContext cannot change the report of a price file that sets neither; the second shows
what setting them does to the same rows."""

import json
from pathlib import Path

import pytest

from scripts.model_prices.text import format_report
from tests.model_prices.samples import DATE, report_for

FIXTURES = Path(__file__).parent / "fixtures"
LITELLM = json.loads((FIXTURES / "litellm_slice.json").read_text(encoding="utf-8"))
MODELSDEV = json.loads((FIXTURES / "modelsdev_slice.json").read_text(encoding="utf-8"))

REGIONS = r"(eu\.|us\.|apac\.|global\.|jp\.|au\.|in\.)?"
CLAUDE = (
    r"(?i)^(anthropic\/)?(claude-{v}[.-]{p}(-[\d-]+)?"
    r"|{r}anthropic\.claude-{v}-{p}(-[\d-]+)?(-v\d+:\d+)?)$"
)


def claude(version, point, input_, output, cache_read, cache_write, cache_write_1h):
    return {
        "id": f"tr-claude-{version}-{point}",
        "modelName": f"claude-{version}-{point}",
        "matchPattern": CLAUDE.format(v=version, p=point, r=REGIONS),
        "provider": "anthropic",
        "prices": {
            "input": input_,
            "output": output,
            "cacheRead": cache_read,
            "cacheWrite": cache_write,
            "cacheWrite1h": cache_write_1h,
        },
    }


ROWS = [
    claude("sonnet-4", "5", 3e-6, 1.5e-5, 3e-7, 3.75e-6, 6e-6),
    claude("sonnet-5", "5", 2e-6, 1e-5, 1e-7, 2.5e-6, 4e-6),
    {
        "id": "tr-gpt-5.5",
        "modelName": "gpt-5.5",
        "matchPattern": r"(?i)^(openai\/)?gpt-5[.-]5(-[\d-]+)?$",
        "provider": "openai",
        "prices": {"input": 5e-6, "output": 3e-5, "cacheRead": 5e-7, "cacheWrite": None},
    },
    {
        "id": "tr-gemini-2.5-pro",
        "modelName": "gemini-2.5-pro",
        "matchPattern": r"(?i)^(google\/)?gemini-2\.5-pro$",
        "provider": "google",
        "prices": {"input": 1.25e-6, "output": 1e-5, "cacheRead": 1.25e-7, "cacheWrite": None},
    },
    {
        "id": "tr-mistral-large-latest",
        "modelName": "mistral-large-latest",
        "matchPattern": r"(?i)^(mistral\/)?mistral-large-(latest|4)(-[\d-]+)?$",
        "provider": "mistral",
        "prices": {"input": 7e-7, "output": 2.1e-6, "cacheRead": 7e-8, "cacheWrite": None},
    },
]


def host_rate(field, ours, litellm=None, modelsdev=None):
    return {"field": field, "ours": ours, "litellm": litellm, "modelsdev": modelsdev}


def test_rows_with_neither_field_get_the_pinned_report():
    report = report_for(ROWS, LITELLM, MODELSDEV)

    # Bedrock's regional profiles bill 10% over the rows' own rates, and the plain
    # anthropic.claude-sonnet-5-5 is listed only under a GovCloud route.
    assert report["host_rates"] == {
        "anthropic.claude-sonnet-5-5": {
            "row": "claude-sonnet-5-5",
            "rates": [host_rate("input", 2e-6, 2.4e-6), host_rate("output", 1e-5, 1.2e-5)],
        },
        "us.anthropic.claude-sonnet-4-5-20250929-v1:0": {
            "row": "claude-sonnet-4-5",
            "rates": [host_rate("input", 3e-6, 3.3e-6), host_rate("output", 1.5e-5, 1.65e-5)],
        },
        "us.anthropic.claude-sonnet-5-5": {
            "row": "claude-sonnet-5-5",
            "rates": [
                host_rate("input", 2e-6, modelsdev=2.2e-6),
                host_rate("output", 1e-5, modelsdev=1.1e-5),
            ],
        },
    }
    assert report["long_context"] == [
        {"model": "gpt-5.5", "provider": "openai", "above": 272_000},
        {"model": "gemini-2.5-pro", "provider": "google", "above": 200_000},
    ]
    assert [list(checked) for checked in report["rows"].values()] == [
        ["modelName", "provider", "matchPattern", "prices"]
    ] * len(ROWS)
    assert (report["flagged"], report["overlaps"], report["row_problems"]) == ([], [], [])
    assert format_report(report) == (
        f"*Model pricing audit, {DATE}*: 2 model IDs with no price, 7 models not priced\n"
        "\n"
        "*Model IDs with no price* (2): The IDs a model we price has on Bedrock, Vertex AI "
        "or OpenRouter, or with [1m], that no row matches, so their spans record no cost.\n"
        "• claude-sonnet-5-5: [1m]\n"
        "• gpt-5.5: 1 Bedrock, e.g. `openai.gpt-5.5`\n"
        "\n"
        "*Models not priced* (7): Models a catalog prices for one of our providers that no "
        "row matches at all, so spans that use them record no cost.\n"
        "• *deepseek* (2): deepseek-v3.2, deepseek-v4-pro\n"
        "• *moonshot* (1): kimi-k3\n"
        "• *openai* (1): gpt-4o\n"
        "• *xai* (2): grok-4.3, grok-4.6\n"
        "• *zai* (1): glm-4.7\n"
        "\n"
        "*Long-context rates* (2): Models a catalog charges more for above a prompt size. "
        "Their rows have no long-context rates, so longer prompts are recorded at the lower "
        "rate.\n"
        "gpt-5.5 over 272K, gemini-2.5-pro over 200K\n"
        "\n"
        "_Checked 5 of 5 rows against LiteLLM and models.dev._"
    )


def test_a_premium_and_long_context_on_the_same_rows_price_what_the_catalogs_list():
    sonnet_45, sonnet_55, gpt, gemini, mistral = ROWS
    rows = [
        {**sonnet_45, "regionalPremium": 1.1},
        {**sonnet_55, "regionalPremium": 1.1},
        # Both catalogs' rates above 272K prompt tokens.
        {
            **gpt,
            "longContext": {
                "thresholdTokens": 272_000,
                "prices": {"input": 1e-5, "output": 4.5e-5, "cacheRead": 1e-6},
            },
        },
        # Both catalogs' rates, but above 272K tokens where both say 200K.
        {
            **gemini,
            "longContext": {
                "thresholdTokens": 272_000,
                "prices": {"input": 2.5e-6, "output": 1.5e-5, "cacheRead": 2.5e-7},
            },
        },
        mistral,
    ]

    report = report_for(rows, LITELLM, MODELSDEV)

    # The plain ID is an in-region ID, billed at the premium, 2.20 / 11.00, but LiteLLM
    # lists it only under a GovCloud route, at 2.40 / 12.00.
    assert list(report["host_rates"]) == ["anthropic.claude-sonnet-5-5"]
    assert [
        (i["model"], i["field"], i["ours"], i["litellm"], i["modelsdev"])
        for i in report["long_context"]
    ] == [("gemini-2.5-pro", "thresholdTokens", 272_000, 200_000, pytest.approx(200_000))]
