"""Tests for a row's regionalPremium: the worker bills Bedrock's regional profile IDs at
the row's rates times it, so they are compared with their host at that price, and
--baseline and --track judge a premium change by what it does to those IDs."""

import pytest

from scripts.model_prices.checks import REGIONAL_PREFIXES, billed_for, find_row_problems
from tests.model_prices.samples import (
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

# Bedrock lists claude-k-5's regional profiles 10% above the model's own rates, and its
# global and GovCloud profiles at their own rates.
PATTERN = r"(?i)^(((us|eu|apac|jp|au|in|global|us-gov)\.)?anthropic\.)?claude-k-5$"
LITELLM = {
    "claude-k-5": ll_entry("anthropic", input_=2e-6, output=1e-5),
    "us.anthropic.claude-k-5": ll_entry("bedrock_converse", input_=2.2e-6, output=1.1e-5),
    "global.anthropic.claude-k-5": ll_entry("bedrock_converse", input_=2e-6, output=1e-5),
    "us-gov.anthropic.claude-k-5": ll_entry("bedrock_converse", input_=2.4e-6, output=1.2e-5),
}
BEDROCK = {"eu.anthropic.claude-k-5": md_model(input_=2.2e-6, output=1.1e-5)}
MODELSDEV = md_catalog(**{"amazon-bedrock": BEDROCK})


@pytest.fixture
def run(tmp_path, monkeypatch):
    """Run main() against sample data, as runner describes."""
    return runner(tmp_path, monkeypatch)


def claude(premium=None, name="claude-k-5", pattern=PATTERN):
    found = row(name, "anthropic", input_=2e-6, output=1e-5, pattern=pattern)
    return found if premium is None else {**found, "regionalPremium": premium}


def test_regional_ids_are_compared_at_the_rows_rates_times_its_premium():
    without = report_for([claude()], LITELLM, MODELSDEV)["host_rates"]
    priced = report_for([claude(1.1)], LITELLM, MODELSDEV)["host_rates"]

    assert sorted(without) == [
        "eu.anthropic.claude-k-5",
        "us-gov.anthropic.claude-k-5",
        "us.anthropic.claude-k-5",
    ]
    # us-gov. is not a regional profile: the worker bills GovCloud at the row's own rates.
    assert priced == {"us-gov.anthropic.claude-k-5": without["us-gov.anthropic.claude-k-5"]}


def test_a_regional_id_at_a_premium_its_host_disagrees_with_is_listed_at_that_premium():
    found = report_for([claude(1.3)], LITELLM, MODELSDEV)["host_rates"]["us.anthropic.claude-k-5"]

    assert found == {
        "row": "claude-k-5",
        "rates": [
            {"field": "input", "ours": pytest.approx(2.6e-6), "litellm": 2.2e-6, "modelsdev": None},
            {
                "field": "output",
                "ours": pytest.approx(1.3e-5),
                "litellm": 1.1e-5,
                "modelsdev": None,
            },
        ],
        "premium": 1.3,
    }


@pytest.mark.parametrize("prefix", [*REGIONAL_PREFIXES, "US", "Apac"])
def test_every_regional_prefix_bills_every_rate_at_the_premium(prefix):
    priced = claude(1.1)
    priced["prices"] = {**priced["prices"], "cacheRead": 2e-7, "cacheWrite": 2.5e-6}

    assert billed_for(priced, f"{prefix}.anthropic.claude-k-5") == {
        "input": pytest.approx(2.2e-6),
        "output": pytest.approx(1.1e-5),
        "cacheRead": pytest.approx(2.2e-7),
        "cacheWrite": pytest.approx(2.75e-6),
        # No 1-hour rate of its own: billed at the cache write rate, premium included.
        "cacheWrite1h": pytest.approx(2.75e-6),
    }


@pytest.mark.parametrize(
    "model_id",
    [
        "claude-k-5",
        "global.anthropic.claude-k-5",
        "us-gov.anthropic.claude-k-5",
        "anthropic/claude-k-5",
    ],
)
def test_global_govcloud_and_bare_ids_bill_the_rows_own_rates(model_id):
    assert billed_for(claude(1.1), model_id) == billed_for(claude(), model_id)


@pytest.mark.parametrize("vendor", ["anthropic", "openai", "xai", "Anthropic"])
def test_an_in_region_id_bills_every_rate_at_the_premium(vendor):
    # Bedrock's in-region IDs carry only the vendor; AWS bills them like a regional
    # profile. A row with no premium bills them at its own rates, like the worker.
    priced = claude(1.1)
    priced["prices"] = {**priced["prices"], "cacheRead": 2e-7, "cacheWrite": 2.5e-6}
    model_id = f"{vendor}.claude-k-5"

    assert billed_for(priced, model_id) == {
        "input": pytest.approx(2.2e-6),
        "output": pytest.approx(1.1e-5),
        "cacheRead": pytest.approx(2.2e-7),
        "cacheWrite": pytest.approx(2.75e-6),
        "cacheWrite1h": pytest.approx(2.75e-6),
    }
    assert billed_for(claude(), model_id) == billed_for(claude(), "claude-k-5")


def test_an_in_region_id_the_host_lists_at_the_premium_is_fixed_by_the_premium():
    litellm = {
        **LITELLM,
        "anthropic.claude-k-5": ll_entry("bedrock_converse", input_=2.2e-6, output=1.1e-5),
    }

    assert "anthropic.claude-k-5" in report_for([claude()], litellm, MODELSDEV)["host_rates"]
    assert "anthropic.claude-k-5" not in report_for([claude(1.1)], litellm, MODELSDEV)["host_rates"]


def test_a_row_given_the_premium_its_host_charges_fixes_rather_than_adds(run, tmp_path):
    baseline = tmp_path / "before.json"
    baseline_for(run, baseline, [claude()], LITELLM, MODELSDEV)

    code, _, report = run(
        [claude(1.1)], LITELLM, MODELSDEV, "--min-compared", "1", "--baseline", str(baseline)
    )

    assert code == 0
    assert report["baseline"] == {"fixes": [], "adds": []}
    assert list(report["host_rates"]) == ["us-gov.anthropic.claude-k-5"]
    assert report["rows"]["claude-k-5"]["regionalPremium"] == 1.1
    [pr] = _track_prs([claude()], LITELLM, {7: [claude(1.1)]}, MODELSDEV)["pull_requests"]
    assert (pr["fixes"], pr["adds"]) == ([], [])


@pytest.mark.parametrize("before", [None, 1.1], ids=["no-premium", "the-hosts-premium"])
def test_a_premium_changed_to_one_the_host_disagrees_with_is_added(before):
    adds = [
        f"{prefix}.anthropic.claude-k-5 priced at claude-k-5's rates times 1.3, but the host "
        "lists input 2.20 (ours 2.60) and output 11.00 (ours 13.00)"
        for prefix in ("eu", "us")
    ]

    assert compare([claude(before)], [claude(1.3)], LITELLM, MODELSDEV) == {
        "fixes": [],
        "adds": adds,
    }
    [pr] = _track_prs([claude(before)], LITELLM, {7: [claude(1.3)]}, MODELSDEV)["pull_requests"]
    assert (pr["fixes"], pr["adds"]) == ([], adds)


def test_a_premium_removed_from_a_row_is_added():
    assert compare([claude(1.1)], [claude()], LITELLM, MODELSDEV)["adds"] == [
        f"{prefix}.anthropic.claude-k-5 priced at claude-k-5's rates, but the host lists "
        "input 2.20 (ours 2.00) and output 11.00 (ours 10.00)"
        for prefix in ("eu", "us")
    ]


def test_a_premium_change_no_regional_id_shows_is_listed_by_baseline_only():
    # No catalog lists claude-j's regional profiles, and claude-k-5's moves by less than
    # the tolerance, so no finding or host rate says whether either premium is right.
    litellm = {**LITELLM, "claude-j": ll_entry("anthropic", input_=2e-6, output=1e-5)}
    before = [claude(name="claude-j", pattern=None), claude(1.1)]
    after = [claude(1.1, name="claude-j", pattern=None), claude(1.11)]

    assert compare(before, after, litellm, MODELSDEV) == {
        "fixes": [],
        "adds": [
            "claude-j regionalPremium changed with no finding to fix (ours none → 1.1)",
            "claude-k-5 regionalPremium changed with no finding to fix (ours 1.1 → 1.11)",
        ],
    }
    [pr] = _track_prs(before, litellm, {7: after}, MODELSDEV)["pull_requests"]
    assert (pr["fixes"], pr["adds"]) == ([], [])


def test_a_regional_id_another_row_prices_without_the_premium_is_priced_as_that_row():
    # claude-k sorts first, and its pattern also takes claude-k-5's US profile: at the
    # same rates, but without the premium claude-k-5's row bills that profile at.
    litellm = {**LITELLM, "claude-k": ll_entry("anthropic", input_=2e-6, output=1e-5)}
    broad = claude(name="claude-k", pattern=r"(?i)^((us\.)?anthropic\.)?claude-k(-5)?$")

    plain = report_for([broad, claude()], litellm, MODELSDEV)
    priced = report_for([broad, claude(1.1)], litellm, MODELSDEV)

    assert (plain["unpriced_ids"], plain["overlaps"]) == ([], [])
    assert [(i["model"], i["priced_as"]) for i in priced["unpriced_ids"]] == [
        ("us.anthropic.claude-k-5", "claude-k")
    ]
    assert priced["overlaps"] == [
        {"model": "us.anthropic.claude-k-5", "rows": ["claude-k", "claude-k-5"]}
    ]


@pytest.mark.parametrize(
    ("premium", "problem"),
    [
        (1.1, False),
        (2, False),
        (None, False),
        (1, True),
        (0, True),
        (0.9, True),
        (2.5, True),
        ("1.1", True),
        (True, True),
    ],
)
def test_a_premium_not_above_1_and_up_to_2_is_a_row_problem(premium, problem):
    found = find_row_problems([{**claude(), "regionalPremium": premium}])

    assert (
        found
        == [
            {
                "row": "claude-k-5",
                "problem": "regionalPremium is not a number above 1 and up to 2",
                "fields": ["regionalPremium"],
            }
        ]
        * problem
    )


def test_a_premium_row_problem_explains_the_premium_change():
    litellm = {"claude-j": ll_entry("anthropic", input_=2e-6, output=1e-5)}
    before = [claude(1.1, name="claude-j", pattern=None)]
    after = [claude(2.5, name="claude-j", pattern=None)]

    assert compare(before, after, litellm, md_catalog()) == {
        "fixes": [],
        "adds": ["claude-j: regionalPremium is not a number above 1 and up to 2"],
    }
