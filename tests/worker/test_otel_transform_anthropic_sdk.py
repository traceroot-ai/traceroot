"""Spans from the Anthropic SDKs' own tracing (anthropic>=1.14 in Python, @anthropic-ai/sdk in TS).

Their input count includes cache, and they send the 1-hour cache write under
anthropic.usage.cache_creation.ephemeral_1h_input_tokens. Each test runs raw OTLP with
the attributes those SDKs set through the real transform, buckets and pricing.
"""

import logging

import pytest

from tests.fixtures.otel_payloads import make_attr, make_span
from tests.fixtures.priced_spans import MODEL, ingest, read_side_matches, stored
from worker.tokens import buckets

SCOPES = ["com.anthropic.sdk.python", "com.anthropic.sdk.typescript"]


def sdk_span(**usage):
    attrs = {
        "gen_ai.provider.name": "anthropic",
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": MODEL,
        "gen_ai.response.model": MODEL,
        **usage,
    }
    attributes = [make_attr(k, v) for k, v in attrs.items()]
    return make_span("aa" * 16, "bb" * 8, name="anthropic.messages.create", attributes=attributes)


@pytest.mark.parametrize("scope", SCOPES)
def test_one_hour_cache_write_is_priced_at_its_rate(scope):
    # 1000 uncached, 100 read, 200 written (50 for 5 minutes, 150 for 1 hour), 50 output.
    span = sdk_span(
        **{
            "gen_ai.usage.input_tokens": 1300,
            "gen_ai.usage.output_tokens": 50,
            "gen_ai.usage.cache_read.input_tokens": 100,
            "gen_ai.usage.cache_write.input_tokens": 200,
            "anthropic.usage.cache_creation.ephemeral_5m_input_tokens": 50,
            "anthropic.usage.cache_creation.ephemeral_1h_input_tokens": 150,
        }
    )
    (record,) = ingest(span, scope=scope)
    assert stored(record) == {
        "input": 1300,
        "output": 50,
        "total": 1350,
        "read": 100,
        "write": 200,
        "write_1h": 150,
        "cost": 0.0048675,
    }
    assert read_side_matches(record)


@pytest.mark.parametrize("scope", SCOPES)
def test_five_minute_cache_write_keeps_the_default_rate(scope):
    span = sdk_span(
        **{
            "gen_ai.usage.input_tokens": 1200,
            "gen_ai.usage.output_tokens": 50,
            "gen_ai.usage.cache_write.input_tokens": 200,
            "anthropic.usage.cache_creation.ephemeral_5m_input_tokens": 200,
            "anthropic.usage.cache_creation.ephemeral_1h_input_tokens": 0,
        }
    )
    (record,) = ingest(span, scope=scope)
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (0, 0.0045)


@pytest.mark.parametrize("scope", [*SCOPES, "com.anthropic.sdk.python.bedrock"])
def test_sdk_scopes_are_known(scope, caplog, monkeypatch):
    monkeypatch.setattr(buckets, "_warned_scopes", set())
    span = sdk_span(**{"gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5})
    with caplog.at_level(logging.WARNING):
        ingest(span, scope=scope)
    assert not any("unknown instrumentation scope" in r.message.lower() for r in caplog.records)
