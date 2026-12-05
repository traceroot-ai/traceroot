"""Usage reported in traceroot.llm.usage that ingest does not use.

When the JSON has fields that are not priced, the span's metadata names them and
says why, in traceroot.ignored_usage, and the worker logs one warning naming the span
and trace. Stored counts and cost do not change, and no values are copied into the
note. Each test runs raw OTLP through the real transform, buckets and pricing.
"""

import json
import logging

import pytest

from tests.fixtures.otel_payloads import make_attr, make_span
from tests.fixtures.priced_spans import (
    ignored_usage,
    ingest,
    ingest_one,
    llm_span,
    read_side_matches,
    stored,
)

ATTRS = {"llm.token_count.prompt": 1000, "llm.token_count.completion": 50}
READ = "llm.token_count.prompt_details.cache_read"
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


def _logged(caplog):
    return "\n".join(r.getMessage() for r in caplog.records if r.name == "worker.otel_transform")


# ── which fields are named, and why ────────────────────────────────────────────


def test_cache_only_in_the_json_is_named_and_not_priced():
    record = ingest_one(ATTRS, {"cache_read_tokens": 900})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens"],
        "reason": "instrumentation_counts_used",
    }


def test_attribute_zero_cache_next_to_json_cache_is_named():
    record = ingest_one({**ATTRS, READ: 0}, {"cache_read_tokens": 900})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens"],
        "reason": "instrumentation_counts_used",
    }


def test_attribute_cache_that_differs_from_the_json_is_priced_and_named():
    record = ingest_one({**ATTRS, READ: 500}, {"cache_read_tokens": 900})
    assert stored(record)["read"] == 500
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens"],
        "reason": "instrumentation_counts_used",
    }


def test_counts_both_places_agree_on_are_quiet():
    usage = {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900}
    record = ingest_one({**ATTRS, READ: 900}, usage)
    assert stored(record)["cost"] == 0.00132  # 100 uncached, 900 read, 50 output
    assert read_side_matches(record)
    assert ignored_usage(record) is None


def test_json_count_that_repeats_an_unused_attribute_is_named():
    # With no input or output attribute, the attribute cache count is not used
    # either, so a JSON count equal to it is still not used.
    record = ingest_one({READ: 900}, {"cache_read_tokens": 900})
    assert ignored_usage(record) == {"fields": ["cache_read_tokens"], "reason": "no_input_count"}


def test_conflicting_totals_are_named():
    record = ingest_one(ATTRS, {"input_tokens": 2000, "output_tokens": 99})
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["input_tokens", "output_tokens"],
        "reason": "instrumentation_counts_used",
    }


def test_output_only_attributes_keep_their_counts():
    record = ingest_one(
        {"llm.token_count.completion": 50}, {"input_tokens": 1000, "cache_read_tokens": 900}
    )
    assert record["input_tokens"] == 0
    assert record["usage_details"]["cache_read_tokens"] == 0
    assert record["cost"] == pytest.approx(0.00075)
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens", "input_tokens"],
        "reason": "no_input_count",
    }


@pytest.mark.parametrize(
    ("attrs", "reason"),
    [
        (ATTRS, "instrumentation_counts_used"),
        ({"llm.token_count.completion": 50}, "no_input_count"),
        ({}, "no_input_count"),
    ],
    ids=["instrumented", "output-only", "no-counts"],
)
def test_reasoning_alone_is_named(attrs, reason):
    record = ingest_one(attrs, {"reasoning_tokens": 10})
    assert ignored_usage(record) == {"fields": ["reasoning_tokens"], "reason": reason}


def test_fields_sent_as_zero_are_not_named():
    record = ingest_one({}, {"cache_write_1h_tokens": 0, "reasoning_tokens": 7})
    assert ignored_usage(record) == {"fields": ["reasoning_tokens"], "reason": "no_input_count"}


def test_cache_only_json_without_any_counts_is_named():
    record = ingest_one({}, {"cache_read_tokens": 900, "reasoning_tokens": 10})
    assert ignored_usage(record) == {
        "fields": ["cache_read_tokens", "reasoning_tokens"],
        "reason": "no_input_count",
    }


def test_manual_only_usage_is_priced_and_quiet():
    record = ingest_one({}, {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 900})
    assert stored(record)["cost"] == 0.00132
    assert read_side_matches(record)
    assert ignored_usage(record) is None


# ── where the note goes ────────────────────────────────────────────────────────


def test_note_is_merged_into_explicit_metadata():
    attrs = {**ATTRS, "traceroot.span.metadata": json.dumps({"team": "search"})}
    record = ingest_one(attrs, {"reasoning_tokens": 10})
    assert json.loads(record["metadata"])["team"] == "search"
    assert read_side_matches(record)
    assert ignored_usage(record) == {
        "fields": ["reasoning_tokens"],
        "reason": "instrumentation_counts_used",
    }


def test_note_sits_next_to_other_span_attributes():
    record = ingest_one({**ATTRS, "team": "search"}, {"reasoning_tokens": 10})
    assert json.loads(record["metadata"])["team"] == "search"
    assert ignored_usage(record)["fields"] == ["reasoning_tokens"]
    assert read_side_matches(record)


SENT_NOTE = {"fields": ["reasoning_tokens"], "reason": "instrumentation_counts_used"}


@pytest.mark.parametrize(
    "attrs",
    [
        {**ATTRS, "traceroot.ignored_usage": json.dumps(SENT_NOTE)},
        {
            **ATTRS,
            "traceroot.span.metadata": json.dumps(
                {"team": "search", "traceroot.ignored_usage": SENT_NOTE}
            ),
        },
    ],
    ids=["span-attribute", "explicit-metadata"],
)
def test_a_note_the_span_sends_itself_is_not_stored(attrs):
    record = ingest_one(attrs)
    assert ignored_usage(record) is None
    assert stored(record) == UNCHANGED


def test_free_text_metadata_is_kept_and_the_warning_names_the_span(caplog):
    attrs = {**ATTRS, "traceroot.span.metadata": "free text"}
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        record = ingest_one(attrs, {"reasoning_tokens": 10})
    assert record["metadata"] == "free text"
    assert ignored_usage(record) is None
    assert read_side_matches(record)
    logged = _logged(caplog)
    assert "reasoning_tokens" in logged
    assert "instrumentation_counts_used" in logged
    assert record["span_id"] in logged
    assert record["trace_id"] in logged


def test_one_warning_per_noted_span(caplog):
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        record = ingest_one(ATTRS, {"cache_read_tokens": 900})
    notes = [line for line in _logged(caplog).splitlines() if "were not used" in line]
    assert len(notes) == 1
    assert read_side_matches(record)


def test_note_does_not_echo_values():
    record = ingest_one(ATTRS, {"reasoning_tokens": 123456, "unknown_key": "secret"})
    assert ignored_usage(record) == {
        "fields": ["reasoning_tokens"],
        "reason": "instrumentation_counts_used",
    }
    assert "123456" not in record["metadata"]
    assert "secret" not in record["metadata"]
    assert read_side_matches(record)


# ── the TypeScript SDK's own shape ─────────────────────────────────────────────


def test_typescript_sdk_shape_is_quiet(caplog):
    # applyUsage writes gross prompt + cache attributes and keeps the camelCase blob.
    attrs = {
        "llm.token_count.prompt": 1400,
        "llm.token_count.completion": 50,
        "llm.token_count.prompt_details.cache_read": 300,
        "llm.token_count.prompt_details.cache_write": 100,
    }
    blob = {"input": 1000, "output": 50, "cacheRead": 300, "cacheWrite": 100, "total": 1450}
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        record = ingest_one(attrs, blob, scope="@traceroot-ai/traceroot")
    assert stored(record)["cost"] == 0.004215
    assert read_side_matches(record)
    assert ignored_usage(record) is None
    assert _logged(caplog) == ""


def test_unknown_json_fields_next_to_attribute_counts_are_logged(caplog):
    # Only the TypeScript SDK's own keys are expected next to attribute counts.
    blob = {"input": 1000, "output": 50, "audio_tokens": 40}
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        record = ingest_one(ATTRS, blob, scope="@traceroot-ai/traceroot")
    assert "['audio_tokens'] are not recognized" in _logged(caplog)
    assert read_side_matches(record)


def test_unknown_json_keys_are_logged_cut_short(caplog):
    long_key = "k" * 100_000
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        ingest_one(ATTRS, {long_key: 1})
    logged = _logged(caplog)
    assert f"['{'k' * 64}'] are not recognized" in logged
    assert len(logged) < 1_000


def test_typescript_keys_without_attribute_counts_are_logged(caplog):
    # The TypeScript keys are only expected next to the attribute counts they copy.
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        ingest_one({}, {"input": 1000, "output": 50})
    assert "['input', 'output'] are not recognized" in _logged(caplog)


# ── spans that get no note ─────────────────────────────────────────────────────


def test_aggregate_wrapper_gets_no_note():
    attrs = {**ATTRS, "gen_ai.operation.name": "invoke_agent"}
    record = ingest_one(attrs, {"cache_read_tokens": 900})
    assert "usage_details" not in record
    assert ignored_usage(record) is None  # its usage is not read, so nothing is "not used"


def test_span_without_a_model_gets_no_note(caplog):
    span = make_span(
        "aa" * 16,
        "bb" * 8,
        attributes=[
            *[make_attr(k, v) for k, v in ATTRS.items()],
            make_attr("traceroot.llm.usage", json.dumps({"cache_read_tokens": 900})),
        ],
    )
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        (record,) = ingest(span)
    assert "usage_details" not in record
    assert ignored_usage(record) is None
    assert _logged(caplog) == ""


@pytest.mark.parametrize(
    "usage",
    [
        "not json {",
        "[1, 2]",
        {"cache_read_tokens": True},
        {"cache_read_tokens": "NaN"},
        '{"cache_read_tokens": NaN}',
        '{"cache_read_tokens": Infinity}',
        {"cache_read_tokens": -5},
    ],
    ids=["malformed", "not-object", "bool", "nan-string", "nan", "infinity", "negative"],
)
def test_unusable_json_values_add_no_note(usage):
    record = ingest_one(ATTRS, usage)
    assert stored(record) == UNCHANGED
    assert read_side_matches(record)
    assert ignored_usage(record) is None


def test_one_bad_span_does_not_spoil_the_batch():
    records = ingest(
        llm_span(ATTRS, {"cache_read_tokens": 900}, span_id="b1" * 8, name="noted"),
        llm_span(ATTRS, "[" * 50_000 + "]" * 50_000, span_id="b2" * 8, name="deep"),
        llm_span(ATTRS, {"cache_read_tokens": 10**12}, span_id="b3" * 8, name="oversized"),
    )
    by_name = {r["name"]: r for r in records}
    assert all(stored(r) == UNCHANGED for r in records)
    assert all(read_side_matches(r) for r in records)
    assert ignored_usage(by_name["noted"])["fields"] == ["cache_read_tokens"]
    assert ignored_usage(by_name["deep"]) is None
