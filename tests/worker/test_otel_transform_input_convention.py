"""The span attribute traceroot.llm.usage.input_is_net, which says whether the span's
input count excludes cache tokens.

Gross input includes cache, so the cache is subtracted from it to get the uncached
input. Net input excludes it, so all of it is uncached. The counts alone cannot tell
the two apart. Each test runs raw OTLP through the real transform, buckets and pricing.
"""

import json
import logging

import pytest

from tests.fixtures.otel_payloads import make_attr, make_span
from tests.fixtures.priced_spans import ingest, ingest_one, llm_span, read_side_matches, stored

NET = "traceroot.llm.usage.input_is_net"
ATTRS = {"llm.token_count.prompt": 1000, "llm.token_count.completion": 50}
READ = "llm.token_count.prompt_details.cache_read"
WRITE = "llm.token_count.prompt_details.cache_write"


@pytest.mark.parametrize(
    ("read", "stored_input", "cost"),
    [
        (300, 1300, 0.00384),  # 1000 uncached + 300 read + 50 output
        (1600, 2600, 0.00423),  # more cache than input is valid for net input
    ],
)
def test_declared_net_input_with_cache_attributes(read, stored_input, cost):
    record = ingest_one({**ATTRS, NET: True, READ: read})
    assert (record["input_tokens"], stored(record)["cost"]) == (stored_input, cost)
    assert record["total_tokens"] == stored_input + 50
    assert record["usage_details"]["cache_read_tokens"] == read
    assert read_side_matches(record)


def test_declared_net_cache_writes_are_priced_in_full():
    attrs = {
        **ATTRS,
        NET: True,
        "llm.token_count.prompt_details.cache_write": 200,
        "llm.token_count.prompt_details.cache_write_1h": 100,
    }
    record = ingest_one(attrs)
    # 1000 uncached, 100 default write, 100 one-hour write, 50 output.
    assert stored(record) == {
        "input": 1200,
        "output": 50,
        "total": 1250,
        "read": 0,
        "write": 200,
        "write_1h": 100,
        "cost": 0.004725,
    }
    assert read_side_matches(record)


def test_declared_net_manual_only_usage():
    usage = {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 300}
    record = ingest_one({NET: True}, usage)
    assert (record["input_tokens"], stored(record)["cost"]) == (1300, 0.00384)
    assert read_side_matches(record)


@pytest.mark.parametrize("flag", [True, "true", "TRUE", " true "])
def test_net_declaration_forms_are_read(flag):
    record = ingest_one({**ATTRS, NET: flag, READ: 300})
    assert (record["input_tokens"], stored(record)["cost"]) == (1300, 0.00384)
    assert read_side_matches(record)


@pytest.mark.parametrize("flag", [False, "false", "False", " FALSE "])
def test_gross_declaration_prices_like_no_declaration(flag):
    attrs = {**ATTRS, READ: 900}
    record = ingest_one({**attrs, NET: flag})
    assert stored(record) == stored(ingest_one(attrs))
    assert read_side_matches(record)


def test_undeclared_input_still_includes_cache():
    record = ingest_one({**ATTRS, READ: 900})
    assert read_side_matches(record)
    assert stored(record) == {
        "input": 1000,
        "output": 50,
        "total": 1050,
        "read": 900,
        "write": 0,
        "write_1h": 0,
        "cost": 0.00132,  # 100 uncached, 900 read, 50 output
    }


@pytest.mark.parametrize(
    ("read", "write", "uncached"),
    [
        (1600, 0, 1000),  # reads don't fit, so the input excludes them
        (1001, 0, 1000),
        (0, 1600, 1000),  # writes don't fit
        (1600, 1600, 1000),
        (900, 1600, 100),  # reads fit, so the input may include them but not the writes
        (1000, 1, 0),
        (1000, 0, 0),  # all of the cache fits: read as included
        (600, 400, 0),
        (500, 400, 100),
    ],
)
def test_undeclared_input_smaller_than_its_cache(read, write, uncached):
    attrs = {**ATTRS, READ: read, WRITE: write}
    record = ingest_one(attrs)
    assert record["input_tokens"] == uncached + read + write
    assert stored(record)["cost"] == pytest.approx(
        (uncached * 3 + read * 0.3 + write * 3.75 + 50 * 15) / 1e6
    )
    assert read_side_matches(record)


def test_undeclared_manual_usage_smaller_than_its_cache():
    usage = {"input_tokens": 1000, "output_tokens": 50, "cache_read_tokens": 1600}
    assert stored(ingest_one({}, usage)) == stored(ingest_one({NET: True}, usage))


def test_gross_declaration_wins_when_the_cache_is_larger():
    record = ingest_one({**ATTRS, NET: False, READ: 1600})
    assert (record["input_tokens"], stored(record)["cost"]) == (1600, 0.00123)
    assert read_side_matches(record)


@pytest.mark.parametrize(
    "value",
    [
        {"stringValue": "yes"},
        {"stringValue": "1"},
        {"intValue": "1"},
        {"kvlistValue": {"values": [make_attr("x", 1)]}},
        {"stringValue": "x" * 10_000},
        {"bytesValue": "dHJ1ZQ=="},
        {},
    ],
    ids=["yes", "string-1", "int-1", "map", "long", "bytes", "no-value"],
)
def test_unreadable_declaration_is_no_declaration(value, caplog):
    attrs = {**ATTRS, READ: 300}
    span = llm_span(attrs)
    span["attributes"].append({"key": NET, "value": value})
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        (record,) = ingest(span)
    (warning,) = [r.getMessage() for r in caplog.records if NET in r.getMessage()]
    assert record["span_id"] in warning
    assert record["trace_id"] in warning
    assert len(warning) < 300
    assert stored(record) == stored(ingest_one(attrs))
    assert read_side_matches(record)


def test_span_without_the_declaration_logs_no_warning(caplog):
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        ingest_one({**ATTRS, READ: 300})
    assert not [r for r in caplog.records if NET in r.getMessage()]


def test_declaration_is_not_copied_to_metadata():
    record = ingest_one({**ATTRS, NET: True, "team": "search"})
    metadata = json.loads(record["metadata"])
    assert metadata["team"] == "search"
    assert NET not in metadata
    assert read_side_matches(record)


def test_reported_cost_still_wins():
    record = ingest_one({**ATTRS, NET: True, READ: 300, "llm.cost.total": 0.5})
    assert record["cost"] == pytest.approx(0.5)
    assert record["input_tokens"] == 1300


def test_aggregate_wrapper_takes_no_counts():
    attrs = {**ATTRS, NET: True, READ: 300, "gen_ai.operation.name": "invoke_agent"}
    assert "usage_details" not in ingest_one(attrs)


@pytest.mark.parametrize(
    ("wrapper", "scope"),
    [
        ({"gen_ai.operation.name": "invoke_agent"}, "acme.tracer"),
        ({"traceroot.span.type": "AGENT"}, "gen_ai"),
    ],
    ids=["operation-name", "gen_ai-scope"],
)
def test_aggregate_wrapper_does_not_read_the_declaration(wrapper, scope, caplog):
    attrs = {**ATTRS, READ: 300, **wrapper}
    with caplog.at_level(logging.WARNING, logger="worker.otel_transform"):
        record = ingest_one({**attrs, NET: "yes"}, scope=scope)
    assert not [r for r in caplog.records if NET in r.getMessage()]
    assert record == ingest_one(attrs, scope=scope)


def test_span_without_a_model_takes_no_counts():
    attrs = {**ATTRS, NET: True, READ: 300}
    span = make_span("aa" * 16, "bb" * 8, attributes=[make_attr(k, v) for k, v in attrs.items()])
    (record,) = ingest(span)
    assert "usage_details" not in record
