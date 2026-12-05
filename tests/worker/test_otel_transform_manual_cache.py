"""Cache counts reported in traceroot.llm.usage next to instrumentation token counts.

A span can carry its input/output counts as attributes (llm.token_count.prompt,
gen_ai.usage.input_tokens, ...) and its cache counts only in the manual usage JSON.
The attribute counts own input and output. The JSON's cache counts are used only when
the span has no cache attributes and declares, in traceroot.llm.usage.input_is_net,
whether its input count includes cache: the two need different math, and the counts
alone cannot tell them apart. Anything else keeps the attribute counts and records why
the JSON was not used.

Each test runs raw OTLP through the real transform, buckets and pricing, and where a
cost is stored, checks that the read side's per-category breakdown sums to it.
"""

import pytest

from tests.fixtures.otel_payloads import make_attr
from tests.fixtures.priced_spans import (
    ignored_usage,
    ingest,
    ingest_one,
    llm_span,
    read_side_matches,
    stored,
)

NET = "traceroot.llm.usage.input_is_net"
ATTRS = {"llm.token_count.prompt": 1000, "llm.token_count.completion": 50}
GROSS = {**ATTRS, NET: False}
NET_ATTRS = {**ATTRS, NET: True}
# What the attribute counts alone price at: 1000 uncached input + 50 output.
UNCHANGED = {
    "input": 1000,
    "output": 50,
    "total": 1050,
    "read": 0,
    "write": 0,
    "write_1h": 0,
    "cost": 0.00375,
}


# ── cache counts only in the JSON, with the input declared ─────────────────────


def test_declared_gross_input_takes_json_cache():
    record = ingest_one(GROSS, {"cache_read_tokens": 900})
    assert stored(record) == {
        "input": 1000,
        "output": 50,
        "total": 1050,
        "read": 900,
        "write": 0,
        "write_1h": 0,
        "cost": 0.00132,  # 100 uncached, 900 read, 50 output
    }
    assert ignored_usage(record) is None
    assert read_side_matches(record)


def test_json_cache_prices_like_the_same_cache_attributes():
    from_json = ingest_one(GROSS, {"cache_read_tokens": 900, "cache_write_tokens": 50})
    attrs = {
        **ATTRS,
        "llm.token_count.prompt_details.cache_read": 900,
        "llm.token_count.prompt_details.cache_write": 50,
    }
    from_attributes = ingest_one(attrs)
    declared_attributes = ingest_one({**attrs, NET: False})
    for record in (from_attributes, declared_attributes):
        assert stored(record) == stored(from_json)
        assert record["usage_details"] == from_json["usage_details"]
    assert read_side_matches(from_json)


@pytest.mark.parametrize(
    ("cache", "expected"),
    [
        # Net input: the cache is on top of it, so nothing is subtracted.
        ({"cache_read_tokens": 300}, (1300, 300, 0.00384)),
        # Net input with more cache than input is valid, not a reason to reject.
        ({"cache_read_tokens": 1600}, (2600, 1600, 0.00423)),
    ],
)
def test_declared_net_input_adds_json_cache(cache, expected):
    gross, read, cost = expected
    record = ingest_one(NET_ATTRS, cache)
    result = stored(record)
    assert (result["input"], result["read"], result["cost"]) == (gross, read, cost)
    assert result["total"] == gross + 50
    assert read_side_matches(record)


def test_equal_input_and_cache_follow_the_declaration_not_the_counts():
    gross = ingest_one(GROSS, {"cache_read_tokens": 1000})
    net = ingest_one(NET_ATTRS, {"cache_read_tokens": 1000})
    # all 1000 were cache reads
    assert (gross["input_tokens"], stored(gross)["cost"]) == (1000, 0.00105)
    # 1000 uncached + 1000 read
    assert (net["input_tokens"], stored(net)["cost"]) == (2000, 0.00405)
    assert read_side_matches(gross)
    assert read_side_matches(net)


def test_json_write_and_one_hour_portion_are_one_group():
    usage = {"cache_read_tokens": 300, "cache_write_tokens": 200, "cache_write_1h_tokens": 100}
    record = ingest_one(GROSS, usage)
    # 500 uncached, 300 read, 100 default write, 100 one-hour write, 50 output.
    assert stored(record) == {
        "input": 1000,
        "output": 50,
        "total": 1050,
        "read": 300,
        "write": 200,
        "write_1h": 100,
        "cost": 0.003315,
    }
    assert read_side_matches(record)


def test_matching_json_totals_do_not_block_the_cache():
    usage = {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900}
    record = ingest_one(GROSS, usage)
    assert stored(record)["cost"] == 0.00132
    assert read_side_matches(record)


@pytest.mark.parametrize(
    ("json_input", "read", "reason"),
    [
        (1000, 300, None),  # the same count as the attribute: the cache is added on top
        (1300, 0, "usage_totals_conflict"),  # input plus cache: not the attribute's count
    ],
    ids=["same-as-attribute", "includes-cache"],
)
def test_json_input_on_a_span_declared_net_is_compared_as_is(json_input, read, reason):
    usage = {"input_tokens": json_input, "output_tokens": 50, "cache_read_tokens": 300}
    record = ingest_one(NET_ATTRS, usage)
    assert stored(record)["read"] == read
    assert (ignored_usage(record) or {}).get("reason") == reason
    assert read_side_matches(record)


def test_gen_ai_input_counts_work_the_same_way():
    attrs = {"gen_ai.usage.input_tokens": 1000, "gen_ai.usage.output_tokens": 50, NET: False}
    record = ingest_one(attrs, {"cache_read_tokens": 900})
    assert stored(record)["cost"] == 0.00132
    assert read_side_matches(record)


def test_reasoning_next_to_adopted_cache_is_named():
    record = ingest_one(GROSS, {"cache_read_tokens": 900, "reasoning_tokens": 10})
    assert stored(record)["read"] == 900
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["reasoning_tokens"],
        "reason": "instrumentation_counts_used",
    }


def test_reported_cost_still_wins():
    record = ingest_one({**GROSS, "llm.cost.total": 0.5}, {"cache_read_tokens": 900})
    assert record["cost"] == pytest.approx(0.5)
    assert record["usage_details"]["cache_read_tokens"] == 900


# ── without a declaration nothing is guessed ───────────────────────────────────


@pytest.mark.parametrize("read", [300, 1000, 1600])
def test_undeclared_input_keeps_attribute_counts(read):
    record = ingest_one(ATTRS, {"cache_read_tokens": read})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens"],
        "reason": "input_convention_unknown",
    }


def test_a_zero_cache_key_is_not_reported_cache():
    record = ingest_one(ATTRS, {"cache_read_tokens": 0, "reasoning_tokens": 10})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["reasoning_tokens"],
        "reason": "instrumentation_counts_used",
    }


@pytest.mark.parametrize("flag", ["yes", 1, "1"])
def test_unreadable_declaration_is_not_a_declaration(flag):
    record = ingest_one({**ATTRS, NET: flag}, {"cache_read_tokens": 300})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record)["reason"] == "input_convention_unknown"


def test_flag_inside_the_json_does_not_describe_attribute_input():
    record = ingest_one(ATTRS, {"cache_read_tokens": 300, "input_is_net": True})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record)["reason"] == "input_convention_unknown"


def test_typescript_extra_snake_case_cache_is_not_assumed_in_the_prompt():
    blob = {"input": 1000, "output": 50, "cache_read_tokens": 300}
    record = ingest_one(ATTRS, blob, scope="@traceroot-ai/traceroot")
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record)["reason"] == "input_convention_unknown"


# ── declared, but the JSON's cache cannot be used ──────────────────────────────


def test_declared_gross_input_smaller_than_its_cache_is_rejected():
    record = ingest_one(GROSS, {"cache_read_tokens": 900, "cache_write_tokens": 200})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens", "cache_write_tokens"],
        "reason": "cache_exceeds_gross_input",
    }


@pytest.mark.parametrize(
    ("attrs", "usage", "expected_cost"),
    [
        # JSON describes a different measurement than the attribute counts.
        (GROSS, {"input_tokens": 2000, "output_tokens": 99, "cache_read_tokens": 900}, 0.00375),
        # JSON totals that disagree with the attributes block the cache, zeros included.
        (
            {"llm.token_count.prompt": 0, "llm.token_count.completion": 0, NET: False},
            {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900},
            0.0,
        ),
    ],
    ids=["different-totals", "zero-call"],
)
def test_conflicting_json_totals_block_the_cache(attrs, usage, expected_cost):
    record = ingest_one(attrs, usage)
    assert record["usage_details"]["cache_read_tokens"] == 0
    assert record["cost"] == pytest.approx(expected_cost)
    assert ignored_usage(record)["reason"] == "usage_totals_conflict"
    assert "cache_read_tokens" in ignored_usage(record)["fields"]
    assert read_side_matches(record)


def test_conflicting_totals_with_a_zero_cache_key_are_named_as_such():
    attrs = {"llm.token_count.completion": 50, NET: False}
    usage = {"input_tokens": 1000, "output_tokens": 99, "cache_read_tokens": 0}
    record = ingest_one(attrs, usage)
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["input_tokens", "output_tokens"],
        "reason": "usage_totals_conflict",
    }


@pytest.mark.parametrize("net", [False, True], ids=["gross", "net"])
def test_json_output_with_no_output_attribute_blocks_the_cache(net):
    # A missing output attribute counts as 0, so the JSON's 50 is a different total.
    record = ingest_one(
        {"llm.token_count.prompt": 1000, NET: net},
        {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900},
    )
    assert stored(record) == {
        "input": 1000,
        "output": 0,
        "total": 1000,
        "read": 0,
        "write": 0,
        "write_1h": 0,
        "cost": 0.003,  # 1000 uncached input
    }
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens", "output_tokens"],
        "reason": "usage_totals_conflict",
    }


def test_zero_json_output_with_no_output_attribute_keeps_the_cache():
    record = ingest_one(
        {"llm.token_count.prompt": 1000, NET: False},
        {"input_tokens": 1000, "output_tokens": 0, "cache_read_tokens": 900},
    )
    assert stored(record)["read"] == 900
    assert stored(record)["cost"] == 0.00057  # 100 uncached, 900 read
    assert ignored_usage(record) is None
    assert read_side_matches(record)


def test_json_input_with_no_input_attribute_is_no_input_count():
    # With no input attribute, the JSON's input has nothing to be compared with.
    record = ingest_one(
        {"llm.token_count.completion": 50}, {"input_tokens": 1000, "output_tokens": 50}
    )
    assert ignored_usage(record) == {"fields": ["input_tokens"], "reason": "no_input_count"}


@pytest.mark.parametrize(
    "usage",
    [
        {"cache_write_tokens": 200, "cache_write_1h_tokens": 300},
        {"cache_read_tokens": 100, "cache_write_1h_tokens": 50},
    ],
    ids=["1h-above-write", "1h-without-write"],
)
def test_one_hour_portion_larger_than_writes_rejects_the_group(usage):
    record = ingest_one(GROSS, usage)
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record)["reason"] == "invalid_cache_group"


def test_output_only_attributes_do_not_price_json_cache():
    attrs = {"llm.token_count.completion": 50, NET: False}
    record = ingest_one(attrs, {"input_tokens": 1000, "cache_read_tokens": 900})
    assert record["input_tokens"] == 0
    assert record["usage_details"]["cache_read_tokens"] == 0
    assert record["cost"] == pytest.approx(0.00075)
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens", "input_tokens"],
        "reason": "no_input_count",
    }


READ_ATTR = "llm.token_count.prompt_details.cache_read"


@pytest.mark.parametrize(
    ("attrs", "usage", "reason"),
    [
        # Each span fails two checks; the earlier check names the reason.
        # 1 before 2: no attribute input, and a cache attribute.
        (
            {"llm.token_count.completion": 50, READ_ATTR: 0, NET: False},
            {"cache_read_tokens": 900},
            "no_input_count",
        ),
        # 1 before 3: no attribute input, and the JSON output conflicts.
        (
            {"llm.token_count.completion": 50, NET: False},
            {"output_tokens": 99, "cache_read_tokens": 900},
            "no_input_count",
        ),
        # 2 before 3: a cache attribute, and the JSON totals conflict.
        (
            {**GROSS, READ_ATTR: 0},
            {"input_tokens": 2000, "cache_read_tokens": 900},
            "instrumentation_cache_present",
        ),
        # 3 before 4: totals conflict, and the 1-hour write is larger than the write.
        (GROSS, {"input_tokens": 2000, "cache_write_1h_tokens": 50}, "usage_totals_conflict"),
        # 4 before 5: an invalid group on an undeclared span.
        (ATTRS, {"cache_write_1h_tokens": 50}, "invalid_cache_group"),
    ],
    ids=["1-2", "1-3", "2-3", "3-4", "4-5"],
)
def test_the_first_failing_check_names_the_reason(attrs, usage, reason):
    assert ignored_usage(ingest_one(attrs, usage))["reason"] == reason


# ── cache attributes stay authoritative ───────────────────────────────────────


def test_attribute_zero_cache_beats_declared_json_cache():
    attrs = {**GROSS, "llm.token_count.prompt_details.cache_read": 0}
    record = ingest_one(attrs, {"cache_read_tokens": 900})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    # A cache that shows as 0 next to a JSON count must say why the JSON was not used.
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens"],
        "reason": "instrumentation_cache_present",
    }


def test_duplicate_cache_is_not_counted_twice():
    attrs = {**GROSS, "llm.token_count.prompt_details.cache_read": 900}
    record = ingest_one(attrs, {"cache_read_tokens": 900})
    assert stored(record)["read"] == 900
    assert stored(record)["cost"] == 0.00132
    assert read_side_matches(record)
    assert ignored_usage(record) is None  # same count in both places: nothing was lost


@pytest.mark.parametrize(
    ("attrs", "usage", "expected"),
    [
        # The cache count is covered, and reasoning counts are never added.
        (
            {**ATTRS, READ_ATTR: 900},
            {
                "input_tokens": 1000,
                "output_tokens": 50,
                "cache_read_tokens": 900,
                "reasoning_tokens": 20,
            },
            {"fields": ["reasoning_tokens"], "reason": "instrumentation_counts_used"},
        ),
        # The cache count is covered, and the input leaves cache out, unlike the attribute's.
        (
            {**ATTRS, READ_ATTR: 900},
            {"input_tokens": 100, "output_tokens": 50, "cache_read_tokens": 900},
            {"fields": ["input_tokens"], "reason": "usage_totals_conflict"},
        ),
        # The cache count is covered, and the output differs from the attribute's.
        (
            {"llm.token_count.completion": 50, READ_ATTR: 900},
            {"output_tokens": 60, "cache_read_tokens": 900},
            {"fields": ["output_tokens"], "reason": "usage_totals_conflict"},
        ),
    ],
    ids=["reasoning", "input", "output-without-input-attribute"],
)
def test_a_covered_cache_count_does_not_choose_the_reason(attrs, usage, expected):
    record = ingest_one(attrs, usage)
    assert stored(record) == stored(ingest_one(attrs))
    assert ignored_usage(record) == expected


@pytest.mark.parametrize(
    ("usage", "fields"),
    [
        ({"cache_read_tokens": 800}, ["cache_read_tokens"]),
        ({"cache_read_tokens": 900, "cache_write_tokens": 200}, ["cache_write_tokens"]),
    ],
    ids=["different-count", "count-left-over"],
)
def test_a_cache_count_the_attributes_do_not_cover_is_still_named(usage, fields):
    attrs = {**ATTRS, READ_ATTR: 900}
    record = ingest_one(attrs, usage)
    assert stored(record) == stored(ingest_one(attrs))
    assert ignored_usage(record) == {"fields": fields, "reason": "instrumentation_cache_present"}


@pytest.mark.parametrize(
    ("attrs", "usage", "expected"),
    [
        (
            {**ATTRS, READ_ATTR: 900},
            {"cache_read_tokens": 0, "reasoning_tokens": 10},
            {"fields": ["reasoning_tokens"], "reason": "instrumentation_counts_used"},
        ),
        (
            {"llm.token_count.completion": 50, READ_ATTR: 900},
            {"output_tokens": 60, "cache_read_tokens": 0, "reasoning_tokens": 10},
            {"fields": ["output_tokens", "reasoning_tokens"], "reason": "usage_totals_conflict"},
        ),
    ],
    ids=["other-field", "differing-totals"],
)
def test_a_zero_cache_key_next_to_a_cache_attribute_does_not_choose_the_reason(
    attrs, usage, expected
):
    record = ingest_one(attrs, usage)
    assert read_side_matches(record)
    assert ignored_usage(record) == expected


def test_partial_cache_attributes_are_not_filled_from_json():
    attrs = {**GROSS, "llm.token_count.prompt_details.cache_read": 300}
    usage = {"cache_write_tokens": 200, "cache_write_1h_tokens": 100}
    record = ingest_one(attrs, usage)
    result = stored(record)
    assert (result["read"], result["write"], result["write_1h"]) == (300, 0, 0)
    assert result["cost"] == 0.00294  # 700 uncached, 300 read, 50 output
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_write_1h_tokens", "cache_write_tokens"],
        "reason": "instrumentation_cache_present",
    }


# ── existing gates hold for declared spans ─────────────────────────────────────


def test_aggregate_wrapper_takes_no_json_cache():
    record = ingest_one(
        {**GROSS, "gen_ai.operation.name": "invoke_agent"}, {"cache_read_tokens": 900}
    )
    assert "usage_details" not in record
    assert ignored_usage(record) is None  # a wrapper's usage is not read, so nothing is "ignored"


@pytest.mark.parametrize(
    "usage",
    [
        "not json {",
        "[1, 2]",
        {"cache_read_tokens": True},
        {"cache_read_tokens": "NaN"},
        {"cache_read_tokens": 10**12},
        {"cache_read_tokens": -5},
    ],
    ids=["malformed", "not-object", "bool", "nan", "oversized", "negative"],
)
def test_unusable_json_keeps_attribute_counts(usage):
    record = ingest_one(GROSS, usage)
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)


def test_one_bad_span_does_not_spoil_the_batch():
    odd = llm_span(ATTRS, {"cache_read_tokens": 1}, span_id="b4" * 8, name="odd")
    odd["attributes"].append(
        {"key": NET, "value": {"kvlistValue": {"values": [make_attr("x", 1)]}}}
    )
    records = ingest(
        llm_span(GROSS, {"cache_read_tokens": 900}, span_id="b1" * 8, name="good"),
        llm_span(ATTRS, {"cache_read_tokens": 900}, span_id="b2" * 8, name="undeclared"),
        llm_span(GROSS, "[" * 50_000 + "]" * 50_000, span_id="b3" * 8, name="deep"),
        odd,
    )
    by_name = {r["name"]: r for r in records}
    assert all(read_side_matches(r) for r in records)
    assert stored(by_name["good"])["cost"] == 0.00132
    assert stored(by_name["undeclared"]) == UNCHANGED
    assert stored(by_name["deep"]) == UNCHANGED
    assert stored(by_name["odd"]) == UNCHANGED
