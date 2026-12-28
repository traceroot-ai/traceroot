"""resolve_usage without the transform."""

import pytest

from worker.tokens.reported_usage import IgnoredUsage, ReportedUsage, resolve_usage

ATTRS = ReportedUsage(input_tokens=1000, output_tokens=50)


def test_json_is_used_whole_without_attribute_totals():
    manual = ReportedUsage(input_tokens=10, output_tokens=5, cache_read_tokens=3)
    assert resolve_usage(ReportedUsage(), manual, None) == (manual, None)


@pytest.mark.parametrize("net", [False, True])
def test_declared_input_takes_the_json_cache_group(net):
    manual = ReportedUsage(cache_read_tokens=300, cache_write_tokens=200, cache_write_1h_tokens=100)
    counts, note = resolve_usage(ATTRS, manual, net)
    assert counts == ReportedUsage(1000, 50, 300, 200, 100)
    assert note is None


def test_fields_next_to_an_adopted_cache_group_are_named():
    manual = ReportedUsage(cache_read_tokens=300, reasoning_tokens=7)
    counts, note = resolve_usage(ATTRS, manual, False)
    assert counts.cache_read_tokens == 300
    assert note == IgnoredUsage(["reasoning_tokens"], "instrumentation_counts_used")


@pytest.mark.parametrize(
    ("attrs", "manual", "net", "reason"),
    [
        # Each case fails two checks; the earlier one names the reason.
        (
            ReportedUsage(output_tokens=50, cache_read_tokens=0),
            {"cache_read_tokens": 9},
            True,
            "no_input_count",
        ),
        (
            ReportedUsage(1000, 50, cache_read_tokens=0),
            {"output_tokens": 9, "cache_read_tokens": 9},
            True,
            "instrumentation_cache_present",
        ),
        (
            ATTRS,
            {"output_tokens": 9, "cache_write_tokens": 1, "cache_write_1h_tokens": 2},
            True,
            "usage_totals_conflict",
        ),
        (ATTRS, {"cache_write_tokens": 1, "cache_write_1h_tokens": 2}, None, "invalid_cache_group"),
        (ATTRS, {"cache_read_tokens": 2000}, None, "input_convention_unknown"),
        (ATTRS, {"cache_read_tokens": 2000}, False, "cache_exceeds_gross_input"),
        # No cache group: only the totals and the input attribute decide.
        (ReportedUsage(output_tokens=50), {"output_tokens": 9}, None, "usage_totals_conflict"),
        (ReportedUsage(output_tokens=50), {"reasoning_tokens": 9}, None, "no_input_count"),
        (ATTRS, {"reasoning_tokens": 9}, None, "instrumentation_counts_used"),
    ],
)
def test_the_first_failing_check_names_the_reason(attrs, manual, net, reason):
    counts, note = resolve_usage(attrs, ReportedUsage(**manual), net)
    assert counts == attrs
    assert note.reason == reason


def test_counts_the_attributes_repeat_are_covered():
    manual = ReportedUsage(input_tokens=1000, output_tokens=50)
    assert resolve_usage(ATTRS, manual, None) == (ATTRS, None)


def test_reported_keeps_explicit_zero_and_omits_missing_fields():
    usage = ReportedUsage(input_tokens=0, cache_write_1h_tokens=12, reasoning_tokens=0)
    assert usage.reported() == {
        "input_tokens": 0,
        "cache_write_1h_tokens": 12,
        "reasoning_tokens": 0,
    }


@pytest.mark.parametrize("attrs", [ATTRS, ReportedUsage(), ReportedUsage(cache_read_tokens=7)])
def test_empty_manual_usage_leaves_instrumentation_unchanged(attrs):
    assert resolve_usage(attrs, ReportedUsage(), None) == (attrs, None)
