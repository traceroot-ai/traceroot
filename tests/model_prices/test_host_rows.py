"""The daily price check and the host rows in the real price file (#3317).

Groq's gpt-oss rows are named groq/<model ID> and priced only for spans that name Groq.
The catalogs list the same models at other hosts' prices, under OpenAI's own listing,
OpenRouter, Bedrock and LiteLLM's groq/ keys, and none of that may turn into a finding
about the rows, or into a fix that would reprice them.
"""

import json
from pathlib import Path

from scripts.model_prices.catalogs import PRICE_PATH, validate_rows
from scripts.model_prices.checks import lookup
from tests.model_prices.samples import compare, ll_entry, md_catalog, md_model, report_for

PRICE_FILE = Path(__file__).resolve().parents[2] / PRICE_PATH
GROQ_ROWS = {"groq/openai/gpt-oss-120b", "groq/openai/gpt-oss-20b"}

# Other listings of the same models, each at a price that is not Groq's.
LITELLM = {
    "gpt-4o": ll_entry("openai", input_=2.5e-6, output=1e-5, cache_read=1.25e-6),
    "groq/openai/gpt-oss-120b": ll_entry("groq", input_=1.5e-7, output=6e-7, cache_read=7.5e-8),
    "groq/openai/gpt-oss-20b": ll_entry("groq", input_=7.5e-8, output=3e-7, cache_read=3.7e-8),
    "openai.gpt-oss-120b-1:0": ll_entry("bedrock_converse", input_=1.5e-7, output=6e-7),
    "gpt-oss-120b": ll_entry("openai", input_=1e-7, output=5e-7, cache_read=None),
}
MODELSDEV = md_catalog(
    openai={"gpt-oss-120b": md_model(input_=1e-7, output=5e-7, cache_read=None)},
    openrouter={"openai/gpt-oss-120b": md_model(input_=5e-8, output=2.5e-7, cache_read=None)},
    groq={"openai/gpt-oss-120b": md_model(input_=1.5e-7, output=6e-7)},
)


def _rows():
    rows = validate_rows(json.loads(PRICE_FILE.read_text()))
    return rows, [row for row in rows if row["modelName"] not in GROQ_ROWS]


def _names_a_groq_row(item) -> bool:
    text = json.dumps(item)
    return any(name in text for name in GROQ_ROWS)


def test_the_price_file_has_both_groq_rows():
    rows, without = _rows()

    assert {row["modelName"] for row in rows} - {row["modelName"] for row in without} == GROQ_ROWS


def test_adding_the_groq_rows_fixes_and_adds_nothing():
    rows, without = _rows()

    assert compare(without, rows, LITELLM, MODELSDEV) == {"fixes": [], "adds": []}


def test_no_finding_is_about_a_groq_row():
    rows, _ = _rows()
    report = report_for(rows, LITELLM, MODELSDEV)

    for section in (
        "flagged",
        "reviewed",
        "unpriced_ids",
        "overlaps",
        "row_problems",
        "missing",
        "long_context",
        "host_rates",
        "dash_spellings",
    ):
        assert not _names_a_groq_row(report[section]), section
    # No catalog is read for Groq, so the rows are listed as not compared, not flagged.
    assert set(report["no_match"]) >= GROQ_ROWS
    assert report["unmapped_providers"] == ["groq"]


def test_other_hosts_ids_for_the_model_are_not_priced_by_the_groq_rows():
    rows, _ = _rows()

    for model_id in ("openai/gpt-oss-120b", "gpt-oss-120b", "openai.gpt-oss-120b-1:0"):
        assert lookup(rows, model_id) is None, model_id
