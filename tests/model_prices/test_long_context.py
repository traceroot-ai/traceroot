"""Tests for long-context rates: the catalogs' rates above a prompt size, a row's
longContext compared with them, a row without one listed as a model billed at its lower
rates, and what --baseline and --track count when an edit changes either."""

import pytest

from scripts.model_prices.catalogs import index_litellm, index_modelsdev
from scripts.model_prices.checks import find_row_problems
from scripts.model_prices.page import build_html
from scripts.model_prices.slack import build_payload
from scripts.model_prices.text import _tokens, format_report
from tests.model_prices.samples import (
    DATE,
    LITELLM_FILLER,
    _block_text,
    _track_prs,
    baseline_for,
    compare,
    ll_entry,
    md_catalog,
    md_model,
    report_for,
    row,
    runner,
)

# Both catalogs bill gpt-r twice the input rate and 1.5 times the output rate above
# 272K prompt tokens.
LITELLM = {
    "gpt-r": ll_entry(
        "openai",
        input_=2e-6,
        output=8e-6,
        cache_read=2e-7,
        input_cost_per_token_above_272k_tokens=4e-6,
        output_cost_per_token_above_272k_tokens=1.2e-5,
        cache_read_input_token_cost_above_272k_tokens=4e-7,
    )
}
TIER = {
    "input": 4.0,
    "output": 12.0,
    "cache_read": 0.4,
    "tier": {"type": "context", "size": 272_000},
}
MODELSDEV = md_catalog(
    openai={"gpt-r": md_model(input_=2e-6, output=8e-6, cache_read=2e-7, cost={"tiers": [TIER]})}
)


@pytest.fixture
def run(tmp_path, monkeypatch):
    """Run main() against sample data, as runner describes."""
    return runner(tmp_path, monkeypatch)


def gpt(threshold=None, name="gpt-r", **long_prices):
    """gpt-r's row, or one named name at its rates; with a threshold, with a longContext
    at the catalogs' long rates, or at the ones given."""
    found = row(name, "openai", input_=2e-6, output=8e-6, cache_read=2e-7)
    if threshold is None:
        return found
    prices = {"input": 4e-6, "output": 1.2e-5, "cacheRead": 4e-7, **long_prices}
    return {**found, "longContext": {"thresholdTokens": threshold, "prices": prices}}


def flags(report):
    """The long-context flags in report: (part, ours, billed, LiteLLM's, models.dev's)."""
    return [
        (i["field"], i["ours"], i["billed"], i["litellm"], i["modelsdev"])
        for i in report["long_context"]
        if "field" in i
    ]


def test_catalogs_list_their_rates_above_the_long_context_threshold():
    claude = ll_entry(
        "anthropic",
        input_cost_per_token_above_100k_tokens=5e-7,
        cache_creation_input_token_cost_above_1hr_above_100k_tokens=1e-6,
        input_cost_per_token_above_100k_tokens_batches=2.5e-7,
    )
    litellm = index_litellm(
        {**LITELLM_FILLER, **LITELLM, "claude-h": claude, "gpt-a": ll_entry("openai")}
    )
    over = {"context_over_200k": {"input": 3.0, "cache_write": 3.75}}
    two = [
        {**TIER, "tier": {"type": "context", "size": 300_000}},
        {"input": 5.0, "tier": TIER["tier"]},
    ]
    modelsdev = index_modelsdev(
        md_catalog(
            openai={
                "gpt-r": MODELSDEV["openai"]["models"]["gpt-r"],
                "over": md_model(cost=over),
                "two": md_model(cost={"tiers": two}),
                "none": md_model(),
            }
        )
    )

    assert litellm[("openai", "gpt-r")]["long_rates"] == {
        "input": 4e-6,
        "output": 1.2e-5,
        "cacheRead": 4e-7,
        "cacheWrite": None,
        "cacheWrite1h": None,
    }
    # The 1-hour cache write's long rate; a batch rate is not the long rate.
    assert litellm[("anthropic", "claude-h")]["long_rates"] == {
        "input": 5e-7,
        "output": None,
        "cacheRead": None,
        "cacheWrite": None,
        "cacheWrite1h": 1e-6,
    }
    assert litellm[("openai", "gpt-a")]["long_rates"] is None
    assert modelsdev[("openai", "gpt-r")]["long_rates"]["input"] == pytest.approx(4e-6)
    assert modelsdev[("openai", "over")]["long_rates"]["cacheWrite"] == pytest.approx(3.75e-6)
    # The smallest tier's rates, at the smallest tier's size.
    assert modelsdev[("openai", "two")]["long_context"] == 272_000
    assert modelsdev[("openai", "two")]["long_rates"]["input"] == pytest.approx(5e-6)
    assert modelsdev[("openai", "none")]["long_rates"] is None


def test_a_row_without_a_long_context_is_listed_and_one_that_matches_is_not():
    assert report_for([gpt()], LITELLM, MODELSDEV)["long_context"] == [
        {"model": "gpt-r", "provider": "openai", "above": 272_000}
    ]
    assert report_for([gpt(272_000)], LITELLM, MODELSDEV)["long_context"] == []
    # A rate inside the tolerance, or one only one catalog disagrees with, is not flagged.
    close = report_for([gpt(272_000, input=4.1e-6)], LITELLM, MODELSDEV)
    litellm = {"gpt-r": {**LITELLM["gpt-r"], "input_cost_per_token_above_272k_tokens": 5e-6}}
    one = report_for([gpt(272_000)], litellm, MODELSDEV)
    assert (close["long_context"], one["long_context"]) == ([], [])


def test_each_part_of_a_long_context_the_catalogs_disagree_with_is_flagged():
    report = report_for([gpt(200_000, input=5e-6, cacheRead=None)], LITELLM, MODELSDEV)

    # A long rate the row leaves out is compared as billed: at the row's own rate.
    assert flags(report) == [
        ("thresholdTokens", 200_000, 200_000, 272_000, 272_000),
        ("input", 5e-6, 5e-6, 4e-6, pytest.approx(4e-6)),
        ("cacheRead", None, 2e-7, 4e-7, pytest.approx(4e-7)),
    ]
    assert report["long_context"][0]["above"] == 272_000


def sized(provider, threshold):
    """A row of provider's, with a longContext at threshold, and a models.dev catalog
    that names the long-context size as 200K."""
    found = row("m-long", provider, input_=2e-6, output=8e-6, cache_read=2e-7)
    long = {"input": 4e-6, "output": 1.2e-5, "cacheRead": 4e-7}
    found["longContext"] = {"thresholdTokens": threshold, "prices": long}
    tier = {**TIER, "tier": {"type": "context", "size": 200_000}}
    catalog = md_catalog(
        **{provider: {"m-long": md_model(2e-6, 8e-6, 2e-7, cost={"tiers": [tier]})}}
    )
    return report_for([found], {}, catalog)


@pytest.mark.parametrize(
    "provider,threshold,flagged",
    [
        ("google", 200_000, False),  # billed over 200K, as the catalogs name it
        ("google", 199_999, True),  # a 200K prompt would be billed on the long card
        ("openai", 200_000, False),
        ("openai", 199_999, True),
        ("xai", 199_999, False),  # billed from 200K itself, as xAI words it
        ("xai", 200_000, True),  # a prompt of exactly 200K would be billed short
        ("xai", 199_998, True),
        ("xai", 200_001, True),
    ],
)
def test_only_a_provider_that_bills_from_the_size_has_a_threshold_one_below_it(
    provider, threshold, flagged
):
    report = sized(provider, threshold)

    expected = [("thresholdTokens", threshold, threshold, None, 200_000)] if flagged else []
    assert flags(report) == expected


def test_a_long_1h_cache_write_the_row_leaves_out_is_billed_at_its_long_cache_write():
    litellm = {
        "claude-h": ll_entry(
            "anthropic",
            cache_creation_input_token_cost=1.25e-6,
            cache_creation_input_token_cost_above_1hr=2e-6,
            input_cost_per_token_above_100k_tokens=2e-6,
            cache_creation_input_token_cost_above_100k_tokens=2.5e-6,
            cache_creation_input_token_cost_above_1hr_above_100k_tokens=4e-6,
        )
    }
    claude = row("claude-h", "anthropic")
    claude["prices"] = {**claude["prices"], "cacheWrite": 1.25e-6}
    long = {"input": 2e-6, "output": 2e-6, "cacheWrite": 2.5e-6}
    claude["longContext"] = {"thresholdTokens": 100_000, "prices": long}

    report = report_for([claude], litellm, md_catalog())

    assert flags(report) == [("cacheWrite1h", None, 2.5e-6, 4e-6, None)]


def test_a_long_context_on_a_model_listed_without_one_is_flagged_and_unlisted_is_not():
    litellm = {"gpt-r": ll_entry("openai", input_=2e-6, output=8e-6, cache_read=2e-7)}
    unlisted = gpt(272_000, name="gpt-z")

    report = report_for([gpt(272_000), unlisted], litellm, md_catalog())

    assert flags(report) == [("thresholdTokens", 272_000, 272_000, None, None)]
    assert "\n• gpt-r: threshold 272K → none\n" in format_report(report)


def test_long_context_flags_are_shown_and_counted_in_every_format():
    # gpt-s has no longContext, so it is listed apart and not counted.
    litellm = {**LITELLM, "gpt-s": LITELLM["gpt-r"]}
    report = report_for([gpt(200_000, input=5e-6), gpt(name="gpt-s")], litellm, MODELSDEV)
    text = format_report(report)
    page = build_html(report)
    needs = _block_text(build_payload(report)["blocks"][1])

    assert text.startswith(
        f"*Model pricing audit, {DATE}*: 1 model with long-context rates to check\n"
    )
    assert (
        "\n*Long-context rates to check* (2): Our long-context threshold or rate → the "
        "catalogs' (rates in USD per 1M tokens), where every catalog that lists it differs" in text
    )
    assert "\n• gpt-r: threshold 200K → 272K, input 5.00 → 4.00\n" in text
    assert "\n*Long-context rates* (1): " in text
    assert "\ngpt-s over 272K\n" in text
    assert "<h2>Long-context rates to check (2)</h2>" in page
    assert '<td>gpt-r</td><td>threshold</td><td class="num">200K</td>' in page
    assert needs == (
        ":red_circle: *Needs a fix*\n"
        "• *1 model with long-context rates to check*, e.g. `gpt-r` threshold 200K → 272K"
    )


@pytest.mark.parametrize(
    ("before", "after", "fixes", "adds"),
    [
        (gpt(), gpt(272_000), ["gpt-r long-context rate"], []),
        # Given a longContext the catalogs disagree with: an add, not a fix.
        (gpt(), gpt(272_000, input=5e-6), [], ["gpt-r long-context input rate (ours 5.00)"]),
        (
            gpt(200_000, input=5e-6),
            gpt(272_000, input=5e-6),
            ["gpt-r long-context threshold (ours 200K)"],
            [],
        ),
        (
            gpt(272_000, input=5e-6),
            gpt(272_000, input=6e-6),
            [],
            ["gpt-r long-context input rate (ours 6.00)"],
        ),
        # Removing a flagged longContext lists the row as billing long prompts low again.
        (gpt(272_000, input=5e-6), gpt(), [], ["gpt-r long-context rate"]),
    ],
    ids=["covered", "covered-wrong", "one-part-fixed", "changed-wrong", "removed"],
)
def test_baseline_and_track_count_long_context_fixes_and_adds(before, after, fixes, adds):
    assert compare([before], [after], LITELLM, MODELSDEV) == {"fixes": fixes, "adds": adds}
    report = _track_prs([before], LITELLM, {7: [after]}, MODELSDEV)
    [pr] = report["pull_requests"]
    assert (pr["fixes"], pr["adds"]) == (fixes, adds)
    assert sum(item["tracked_by"] == [7] for item in report["long_context"]) == len(fixes)


def test_baseline_runs_on_a_saved_report_count_a_long_context(run, tmp_path):
    baseline = tmp_path / "before.json"
    baseline_for(run, baseline, [gpt()], LITELLM, MODELSDEV)
    args = ("--min-compared", "1", "--baseline", str(baseline))

    code, _, report = run([gpt(272_000)], LITELLM, MODELSDEV, *args)
    assert code == 0
    assert report["baseline"] == {"fixes": ["gpt-r long-context rate"], "adds": []}
    assert report["rows"]["gpt-r"]["longContext"]["thresholdTokens"] == 272_000

    code, _, report = run([gpt(272_000, output=1e-5)], LITELLM, MODELSDEV, *args)
    assert code == 3
    assert report["baseline"] == {
        "fixes": [],
        "adds": ["gpt-r long-context output rate (ours 10.00)"],
    }


def test_a_long_context_change_no_finding_shows_is_listed_by_baseline_only():
    # Inside the tolerance on a compared row, and anything on a row no catalog lists.
    before = [gpt(272_000), gpt(272_000, name="gpt-z")]
    after = [gpt(272_000, input=4.05e-6), gpt(200_000, name="gpt-z")]

    assert compare(before, after, LITELLM, MODELSDEV) == {
        "fixes": [],
        "adds": [
            "gpt-r longContext changed with no finding to fix",
            "gpt-z longContext changed with no finding to fix",
        ],
    }
    [pr] = _track_prs(before, LITELLM, {7: after}, MODELSDEV)["pull_requests"]
    assert (pr["fixes"], pr["adds"]) == ([], [])


GOOD = {"input": 4e-6, "output": 1.2e-5, "cacheRead": 4e-7}


@pytest.mark.parametrize(
    ("long", "problems"),
    [
        ({"thresholdTokens": 272_000, "prices": GOOD}, []),
        # JavaScript reads 272000.0 as the integer it is.
        ({"thresholdTokens": 272_000.0, "prices": GOOD}, []),
        (None, []),
        ({"thresholdTokens": 272_000}, ["longContext has no prices object"]),
        (5, ["longContext has no prices object"]),
        *(
            (
                {"thresholdTokens": threshold, "prices": GOOD},
                ["longContext thresholdTokens is not a whole number above 0"],
            )
            for threshold in (0, -1, 272_000.5, "272000", None, True)
        ),
        (
            {"thresholdTokens": 272_000, "prices": {"output": 1.2e-5}},
            ["long-context input rate is missing"],
        ),
        (
            {"thresholdTokens": 272_000, "prices": {**GOOD, "input": None}},
            ["long-context input rate is missing"],
        ),
        (
            {"thresholdTokens": 272_000, "prices": {**GOOD, "output": 7e-6}},
            ["long-context output rate is below the row's own"],
        ),
        (
            {"thresholdTokens": 272_000, "prices": {**GOOD, "cacheRead": -1e-7}},
            ["long-context cache read rate is outside $0-$1,000 per 1M tokens"],
        ),
        (
            {"thresholdTokens": 272_000, "prices": {**GOOD, "cacheWrite": "1e-6"}},
            ["long-context cache write rate is not a number"],
        ),
        (
            {"thresholdTokens": 272_000, "prices": {**GOOD, "input": "4e-6"}},
            ["long-context input rate is not a number"],
        ),
    ],
)
def test_a_long_context_production_cannot_bill_right_is_a_row_problem(long, problems):
    found = find_row_problems([{**gpt(), "longContext": long}])

    assert found == [
        {"row": "gpt-r", "problem": problem, "fields": ["longContext"]} for problem in problems
    ]


def test_a_long_context_row_problem_explains_the_change_and_lists_the_row_as_one_without():
    # With no prices object the worker has no long rates, so the row is listed as one
    # with none.
    broken = {**gpt(), "longContext": {"thresholdTokens": 272_000}}

    assert report_for([broken], LITELLM, MODELSDEV)["long_context"] == [
        {"model": "gpt-r", "provider": "openai", "above": 272_000}
    ]
    assert compare([gpt(272_000)], [broken], LITELLM, MODELSDEV) == {
        "fixes": [],
        "adds": ["gpt-r: longContext has no prices object", "gpt-r long-context rate"],
    }


def test_a_long_rate_the_card_leaves_out_shows_what_is_billed_instead():
    # With no long cache read rate the worker bills the row's own, 0.20, above 272K.
    report = report_for([gpt(272_000, cacheRead=None)], LITELLM, MODELSDEV)

    assert "\n• gpt-r: cache read none (billed 0.20) → 0.40\n" in format_report(report)
    assert _block_text(build_payload(report)["blocks"][1]).endswith(
        "e.g. `gpt-r` cache read none (billed 0.20) → 0.40"
    )


@pytest.mark.parametrize(
    ("count", "shown"),
    [
        (272_000, "272K"),
        (272_000.0, "272K"),
        (1_000_000, "1,000K"),
        (272_001, "272,001"),
        (1_048_576, "1,048,576"),
    ],
)
def test_a_threshold_shows_in_thousands_only_when_it_is_a_whole_number_of_them(count, shown):
    assert _tokens(count) == shown


def test_a_whole_number_threshold_written_as_a_float_is_a_whole_number():
    report = report_for([gpt(200_000.0, input=5e-6)], LITELLM, MODELSDEV)
    threshold = next(i for i in report["long_context"] if i.get("field") == "thresholdTokens")

    assert threshold["ours"] == 200_000
    assert isinstance(threshold["ours"], int)
    assert find_row_problems([gpt(272_000.0)]) == []


# Bedrock lists claude-r, which LiteLLM bills at twice its rates above 200K prompt
# tokens. claude-a's pattern matches its Bedrock ID too, and sorts first, so it prices it.
HOSTED = "us.anthropic.claude-r"
HOSTED_LITELLM = {
    "claude-r": ll_entry(
        "anthropic",
        input_cost_per_token_above_200k_tokens=2e-6,
        output_cost_per_token_above_200k_tokens=4e-6,
        cache_read_input_token_cost_above_200k_tokens=2e-7,
    ),
    "claude-a": ll_entry("anthropic"),
    HOSTED: ll_entry("bedrock_converse"),
}


def claude(name, names, threshold=None, **prices):
    """A row at 1.00 in, 2.00 out and 0.10 cache read for the model names its pattern
    takes, bare or on Bedrock; with a threshold, with a longContext at prices."""
    found = row(name, "anthropic", pattern=rf"(?i)^((us\.)?anthropic\.)?claude-({names})$")
    if threshold is None:
        return found
    return {**found, "longContext": {"thresholdTokens": threshold, "prices": prices}}


LONG = {"input": 2e-6, "output": 4e-6, "cacheRead": 2e-7}


def misses(report):
    """Whether report lists HOSTED as priced by the wrong row, and as an overlap."""
    return (
        [(i["model"], i["row"], i["priced_as"]) for i in report["unpriced_ids"]],
        [(i["model"], i["rows"]) for i in report["overlaps"]],
    )


@pytest.mark.parametrize(
    ("other", "missed"),
    [
        (claude("claude-a", "a|r"), True),
        (claude("claude-a", "a|r", 200_000, **LONG), False),
        (claude("claude-a", "a|r", 300_000, **LONG), True),
        (claude("claude-a", "a|r", 200_000, **{**LONG, "output": 5e-6}), True),
    ],
    ids=["no-card", "same-card", "other-threshold", "other-rate"],
)
def test_an_id_another_row_bills_differently_above_the_threshold_is_not_priced_by_its_row(
    other, missed
):
    # The two rows' own rates are the same, so only their long contexts can differ.
    report = report_for(
        [other, claude("claude-r", "r", 200_000, **LONG)], HOSTED_LITELLM, md_catalog()
    )

    assert misses(report) == (
        ([(HOSTED, "claude-r", "claude-a")], [(HOSTED, ["claude-a", "claude-r"])])
        if missed
        else ([], [])
    )


@pytest.mark.parametrize(
    ("left", "right"),
    [
        # A long rate left out bills the row's own.
        ({"input": 2e-6, "output": 4e-6}, {**LONG, "cacheRead": 1e-7}),
        # A null long rate is one left out.
        ({**LONG, "cacheWrite": None}, LONG),
    ],
)
def test_long_contexts_that_bill_the_same_are_the_same(left, right):
    rows = [claude("claude-a", "a|r", 200_000, **left), claude("claude-r", "r", 200_000, **right)]

    assert misses(report_for(rows, HOSTED_LITELLM, md_catalog())) == ([], [])


def test_a_long_context_that_changes_no_rate_is_the_same_as_none():
    own = {"input": 1e-6, "output": 2e-6}
    rows = [claude("claude-a", "a|r"), claude("claude-r", "r", 200_000, **own)]

    assert misses(report_for(rows, HOSTED_LITELLM, md_catalog())) == ([], [])


@pytest.mark.parametrize(("times", "missed"), [(1, True), (1.1, False)])
def test_long_rates_are_compared_times_the_regional_premium(times, missed):
    # claude-a's own rates are claude-r's times its premium, so the two bill HOSTED the
    # same below the threshold, and above it only when claude-a's long rates are too.
    scaled = {field: rate * times for field, rate in LONG.items()}
    dear = claude("claude-a", "a|r", 200_000, **scaled)
    dear["prices"] = {
        field: rate if rate is None else rate * 1.1 for field, rate in dear["prices"].items()
    }
    regional = {**claude("claude-r", "r", 200_000, **LONG), "regionalPremium": 1.1}

    wrong, _ = misses(report_for([dear, regional], HOSTED_LITELLM, md_catalog()))
    assert wrong == ([(HOSTED, "claude-r", "claude-a")] if missed else [])


def test_baseline_counts_an_id_a_new_long_context_leaves_behind():
    before = [claude("claude-a", "a|r"), claude("claude-r", "r")]
    after = [before[0], claude("claude-r", "r", 200_000, **LONG)]
    found = compare(before, after, HOSTED_LITELLM, md_catalog())

    assert found["fixes"] == ["claude-r long-context rate"]
    assert any(add.startswith(HOSTED) for add in found["adds"])
