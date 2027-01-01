"""Ingest prices an OpenAI span at the service tier its response reports.

The tier comes from openai.response.service_tier, or the older
gen_ai.openai.response.service_tier. A Fast or Flex span keeps the tier it was priced
at in its metadata, under traceroot.service_tier, so the read side's cost breakdown
uses the same rates. Each test runs raw OTLP through the real transform and the real
catalog, loaded the way production loads it.
"""

import json
from unittest.mock import patch

import pytest

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from tests.fixtures.price_catalog import catalog_cache
from worker.otel_transform import transform_otel_to_clickhouse

M = 1_000_000
NEW = "openai.response.service_tier"
OLD = "gen_ai.openai.response.service_tier"
KEY = "traceroot.service_tier"
SCOPE = "opentelemetry.instrumentation.openai_v2"


@pytest.fixture(scope="module")
def cache():
    return catalog_cache()


@pytest.fixture
def ingest(cache):
    """Transform spans built from attribute dicts; returns their stored records."""

    def run(*attr_sets, scope=SCOPE):
        spans = [
            make_span(
                "ab" * 16,
                f"{index + 1:016x}",
                name=f"call-{index}",
                attributes=[make_attr(key, value) for key, value in attrs.items()],
            )
            for index, attrs in enumerate(attr_sets)
        ]
        with patch("worker.tokens.pricing._load_cache", lambda: cache):
            _, records = transform_otel_to_clickhouse(make_otel_payload(spans, scope), "proj")
        return records

    return run


def call(model="gpt-5.4-mini", input_tokens=M, output_tokens=M, **extra):
    return {
        "gen_ai.request.model": model,
        "gen_ai.usage.input_tokens": input_tokens,
        "gen_ai.usage.output_tokens": output_tokens,
        **extra,
    }


def metadata(record):
    return json.loads(record.get("metadata") or "{}")


def read_side(record, cache, service_tier):
    from rest.services.trace_reader import span_cost_details

    with patch("worker.tokens.pricing._load_cache", lambda: cache):
        return span_cost_details(
            record["model_name"],
            record["input_tokens"],
            record["output_tokens"],
            record["usage_details"],
            record["cost"],
            service_tier,
        )


class TestTierFromTheResponse:
    @pytest.mark.parametrize(
        "attrs, cost",
        [
            ({}, 0.75 + 4.50),
            ({NEW: "default"}, 0.75 + 4.50),
            ({NEW: "priority"}, 1.50 + 9.00),
            ({NEW: "fast"}, 1.50 + 9.00),
            ({NEW: "flex"}, 0.375 + 2.25),
            ({OLD: "priority"}, 1.50 + 9.00),
            ({OLD: "flex"}, 0.375 + 2.25),
            ({NEW: " Flex "}, 0.375 + 2.25),
            ({NEW: "scale"}, 0.75 + 4.50),
            ({NEW: "ultrafast"}, 0.75 + 4.50),
            ({NEW: ""}, 0.75 + 4.50),
            ({NEW: 2}, 0.75 + 4.50),
        ],
    )
    def test_cost(self, ingest, attrs, cost):
        (record,) = ingest(call(**attrs))
        assert record["cost"] == pytest.approx(cost)

    def test_the_current_attribute_wins_over_the_older_one(self, ingest):
        (record,) = ingest(call(**{NEW: "flex", OLD: "priority"}))
        assert record["cost"] == pytest.approx(0.375 + 2.25)

    def test_an_openinference_span_is_priced_on_its_tier(self, ingest):
        attrs = {
            "llm.model_name": "gpt-5.6-terra",
            "openinference.span.kind": "LLM",
            "llm.token_count.prompt": 2_000,
            "llm.token_count.prompt_details.cache_read": 1_000,
            "llm.token_count.completion": 500,
            NEW: "priority",
        }
        (record,) = ingest(attrs, scope="openinference.instrumentation.openai")
        assert record["cost"] == pytest.approx((1_000 * 4 + 1_000 * 0.40 + 500 * 24) / M)

    def test_a_fast_call_over_272k_uses_the_long_fast_rates(self, ingest):
        (record,) = ingest(call("gpt-5.6-sol", 300_000, 10_000, **{NEW: "priority"}))
        assert record["cost"] == pytest.approx(0.3 * 20 + 0.01 * 90)

    def test_text_estimation_uses_the_tier(self, ingest):
        def estimated(**extra):
            (record,) = ingest(
                {
                    "llm.model_name": "gpt-5.4-mini",
                    "openinference.span.kind": "LLM",
                    "input.value": "What is the capital of France?",
                    "output.value": "Paris is the capital of France.",
                    **extra,
                },
                scope="openinference.instrumentation.openai",
            )
            return record

        standard, fast = estimated(), estimated(**{NEW: "priority"})
        assert fast["input_tokens"] == standard["input_tokens"] > 0
        # Fast is exactly twice Standard for gpt-5.4-mini input and output.
        assert fast["cost"] == pytest.approx(2 * standard["cost"])
        assert metadata(fast)[KEY] == "priority"

    def test_a_reported_cost_still_wins(self, ingest):
        (record,) = ingest(call(**{NEW: "priority", "llm.cost.total": 1.23}))
        assert record["cost"] == pytest.approx(1.23)


class TestTheIssueExample:
    """A gpt-5-mini call served in Fast mode was stored at its Standard cost ($2.25 for
    1M input and 1M output). OpenAI's Fast mode page lists $0.45 and $3.60 per 1M."""

    def test_one_million_tokens_each_way(self, ingest):
        (standard,) = ingest(call("gpt-5-mini"))
        (fast,) = ingest(call("gpt-5-mini", **{NEW: "priority"}))
        assert standard["cost"] == pytest.approx(2.25)
        assert fast["cost"] == pytest.approx(4.05)

    def test_one_thousand_tokens_each_way(self, ingest):
        (record,) = ingest(call("gpt-5-mini", 1_000, 1_000, **{NEW: "priority"}))
        assert record["cost"] == pytest.approx(0.00405)

    @pytest.mark.parametrize(
        "model, cost",
        [("gpt-5", 2.50 + 20), ("o3", 3.50 + 14), ("o4-mini", 2 + 8), ("gpt-4o-2024-05-13", 35)],
    )
    def test_other_rows_only_the_fast_mode_page_lists(self, ingest, model, cost):
        (record,) = ingest(call(model, **{NEW: "priority"}))
        assert record["cost"] == pytest.approx(cost)


class TestStoredTier:
    @pytest.mark.parametrize(
        "value, stored", [("priority", "priority"), ("fast", "priority"), ("FLEX", "flex")]
    )
    def test_fast_and_flex_spans_keep_the_tier(self, ingest, value, stored):
        (record,) = ingest(call(**{NEW: value}))
        assert metadata(record)[KEY] == stored

    @pytest.mark.parametrize("attrs", [{}, {NEW: "default"}, {NEW: "scale"}, {OLD: "auto"}])
    def test_standard_spans_get_no_entry(self, ingest, attrs):
        (record,) = ingest(call(**attrs))
        assert KEY not in metadata(record)

    def test_usage_details_holds_only_token_counts(self, ingest):
        (record,) = ingest(call(**{NEW: "flex"}))
        assert record["usage_details"] == {
            "cache_read_tokens": 0,
            "cache_write_tokens": 0,
            "reasoning_tokens": 0,
        }

    def test_the_tier_rides_along_with_explicit_metadata(self, ingest):
        explicit = json.dumps({"team": "search", KEY: "flex"})
        (record,) = ingest(call(**{NEW: "priority", "traceroot.span.metadata": explicit}))
        assert metadata(record) == {"team": "search", KEY: "priority"}

    def test_a_copy_the_span_sends_is_never_stored_or_priced(self, ingest):
        explicit = json.dumps({"team": "search", KEY: "flex"})
        (in_metadata,) = ingest(call(**{"traceroot.span.metadata": explicit}))
        assert metadata(in_metadata) == {"team": "search"}
        assert in_metadata["cost"] == pytest.approx(0.75 + 4.50)

        (as_attribute,) = ingest(call(**{KEY: "flex"}))
        assert KEY not in metadata(as_attribute)
        assert as_attribute["cost"] == pytest.approx(0.75 + 4.50)


class TestReadSideBreakdown:
    @pytest.mark.parametrize("tier", ["priority", "flex"])
    def test_the_breakdown_adds_up_for_fast_and_flex(self, ingest, cache, tier):
        # A 200K prompt (150K uncached + 50K cache read), on the short card.
        attrs = call(
            "gpt-6.1-sol",
            200_000,
            30_000,
            **{NEW: tier, "gen_ai.usage.cache_read.input_tokens": 50_000},
        )
        (record,) = ingest(attrs)
        details = read_side(record, cache, metadata(record).get(KEY))
        assert details
        assert sum(details.values()) == pytest.approx(record["cost"])
        rates = {"priority": (4, 0.20), "flex": (1, 0.05)}[tier]
        assert details["input_uncached_cost"] == pytest.approx(0.15 * rates[0])
        assert details["cache_read_cost"] == pytest.approx(0.05 * rates[1])

    def test_the_long_fast_breakdown_adds_up(self, ingest, cache):
        (record,) = ingest(call("gpt-5.6-luna", 400_000, 20_000, **{NEW: "priority"}))
        details = read_side(record, cache, metadata(record)[KEY])
        assert sum(details.values()) == pytest.approx(record["cost"])
        assert details["output_cost"] == pytest.approx(0.02 * 3.60)

    def test_a_summed_span_breakdown_keeps_the_tier_on_the_short_card(self, ingest, cache):
        # Summed-usage scopes store their spans on the short card even past 272K, so
        # the reader's long card misses and its short-card retry must keep the tier.
        attrs = call("gpt-5.6-sol", 300_000, 10_000, **{NEW: "priority"})
        (record,) = ingest(attrs, scope="traceroot-mastra")
        assert record["cost"] == pytest.approx(0.3 * 10 + 0.01 * 60)
        details = read_side(record, cache, metadata(record)[KEY])
        assert sum(details.values()) == pytest.approx(record["cost"])
        assert details["input_uncached_cost"] == pytest.approx(0.3 * 10)

    def test_a_stored_tier_is_not_second_guessed(self, ingest, cache):
        # With a tier recorded, only that tier is tried: a Fast cost read as Flex shows
        # no breakdown rather than one priced on another tier.
        (record,) = ingest(call(**{NEW: "priority"}))
        assert read_side(record, cache, "flex") == {}

    def test_standard_spans_are_unchanged(self, ingest, cache):
        (record,) = ingest(call())
        details = read_side(record, cache, None)
        assert details["input_uncached_cost"] == pytest.approx(0.75)
        assert sum(details.values()) == pytest.approx(record["cost"])


def tier_the_reader_sees(record):
    """What the trace reader's spans query returns for the stored row's tier: the
    top-level `traceroot.service_tier` string of missing metadata or a JSON object
    ('' if absent), else TIER_NOT_RECORDABLE (not an object, or withheld)."""
    from rest.services.trace_reader import TIER_NOT_RECORDABLE
    from shared.secret_redaction import METADATA_WITHHELD_KEY

    if record.get("metadata") is None:
        return ""
    try:
        parsed = json.loads(record["metadata"])
    except ValueError:
        return TIER_NOT_RECORDABLE
    if not isinstance(parsed, dict) or METADATA_WITHHELD_KEY in parsed:
        return TIER_NOT_RECORDABLE
    value = parsed.get(KEY)
    return value if isinstance(value, str) else ""


class TestMetadataThatIsNotAnObject:
    """Free text, a list or a number is stored as sent, so it cannot carry the tier.

    The reader then tries Standard, Fast and Flex, and shows the breakdown when every
    card that adds up to the stored cost splits it the same way.
    """

    @pytest.mark.parametrize("explicit", ["training run", "[1, 2]", "123"])
    @pytest.mark.parametrize(
        "tier, input_rate, output_rate", [("priority", 1.50, 9.00), ("flex", 0.375, 2.25)]
    )
    def test_the_breakdown_still_adds_up(
        self, ingest, cache, explicit, tier, input_rate, output_rate
    ):
        from rest.services.trace_reader import TIER_NOT_RECORDABLE

        (record,) = ingest(call(**{NEW: tier, "traceroot.span.metadata": explicit}))
        assert record["metadata"] == explicit
        assert record["cost"] == pytest.approx(input_rate + output_rate)
        assert tier_the_reader_sees(record) == TIER_NOT_RECORDABLE
        details = read_side(record, cache, tier_the_reader_sees(record))
        assert sum(details.values()) == pytest.approx(record["cost"])
        assert details["input_uncached_cost"] == pytest.approx(input_rate)
        assert details["output_cost"] == pytest.approx(output_rate)

    def test_a_long_fast_call_finds_the_long_fast_card(self, ingest, cache):
        attrs = call("gpt-6.2-sol", 300_000, 0, **{NEW: "priority"})
        (record,) = ingest({**attrs, "traceroot.span.metadata": "training run"})
        assert record["cost"] == pytest.approx(2.40)
        details = read_side(record, cache, tier_the_reader_sees(record))
        assert details["input_uncached_cost"] == pytest.approx(2.40)

    def test_a_standard_span_with_free_text_keeps_its_standard_breakdown(self, ingest, cache):
        (record,) = ingest(call(**{"traceroot.span.metadata": "training run"}))
        assert record["cost"] == pytest.approx(0.75 + 4.50)
        details = read_side(record, cache, tier_the_reader_sees(record))
        assert details["input_uncached_cost"] == pytest.approx(0.75)
        assert details["output_cost"] == pytest.approx(4.50)

    def test_a_reported_cost_that_no_tier_explains_shows_no_breakdown(self, ingest, cache):
        attrs = call(**{NEW: "priority", "llm.cost.total": 1.23})
        (record,) = ingest({**attrs, "traceroot.span.metadata": "training run"})
        assert read_side(record, cache, tier_the_reader_sees(record)) == {}


class TestAmbiguousSplit:
    """A summed-usage gpt-6.2-sol-healthcare Fast span: 300K gross input including 10K
    cache writes, and 5K output, stored on the short Fast card at $1.285.

    The Standard long card adds up to the same $1.285 with another split (write
    $0.05, output $0.075 instead of $0.025 and $0.10).
    """

    def _span(self, ingest, metadata):
        attrs = call(
            "gpt-6.2-sol-healthcare",
            300_000,
            5_000,
            **{
                NEW: "priority",
                "gen_ai.usage.cache_creation.input_tokens": 10_000,
                "traceroot.span.metadata": metadata,
            },
        )
        (record,) = ingest(attrs, scope="traceroot-mastra")
        assert record["cost"] == pytest.approx(1.285)
        return record

    def test_with_the_recorded_tier_the_fast_split_is_shown(self, ingest, cache):
        record = self._span(ingest, json.dumps({"team": "search"}))
        details = read_side(record, cache, tier_the_reader_sees(record))
        assert details["cache_write_cost"] == pytest.approx(0.025)
        assert details["output_cost"] == pytest.approx(0.10)

    def test_without_it_no_split_is_shown(self, ingest, cache):
        record = self._span(ingest, "run note")
        # Both the Fast short card and the Standard long card add up to $1.285.
        assert read_side(record, cache, "priority")["cache_write_cost"] == pytest.approx(0.025)
        assert read_side(record, cache, None)["cache_write_cost"] == pytest.approx(0.05)
        assert read_side(record, cache, tier_the_reader_sees(record)) == {}

    def test_a_model_without_tier_rates_keeps_its_split(self, ingest, cache):
        # Every tier is the Standard card here, so the cards agree.
        attrs = call("gpt-5-nano", 100_000, 1_000, **{NEW: "priority"})
        (record,) = ingest({**attrs, "traceroot.span.metadata": "run note"})
        details = read_side(record, cache, tier_the_reader_sees(record))
        assert details["input_uncached_cost"] == pytest.approx(0.1 * 0.05)
        assert sum(details.values()) == pytest.approx(record["cost"])


def test_withheld_metadata_is_read_as_an_unknown_tier(ingest, cache, monkeypatch):
    """Metadata whose redaction failed is replaced by an object without the tier, so
    the reader treats the tier as unknown and finds the one card that adds up."""
    from rest.services.trace_reader import TIER_NOT_RECORDABLE
    from shared import secret_redaction

    def boom(text):
        raise RuntimeError("redaction failed")

    monkeypatch.setattr(secret_redaction, "redact_text", boom)
    (record,) = ingest(call(**{NEW: "priority"}))
    assert secret_redaction.METADATA_WITHHELD_KEY in metadata(record)
    assert KEY not in metadata(record)
    assert tier_the_reader_sees(record) == TIER_NOT_RECORDABLE
    details = read_side(record, cache, tier_the_reader_sees(record))
    assert details["input_uncached_cost"] == pytest.approx(1.50)
    assert details["output_cost"] == pytest.approx(9.00)
