"""pydantic-ai spans of a Claude call that writes to the 1-hour cache.

pydantic-ai sends the 1-hour part of the write as the usage detail
gen_ai.usage.details.ephemeral_1h_input_tokens. The span below has the usage attributes
pydantic-ai 2.82 set on a real Claude call, run through the real transform, buckets and pricing.
"""

from tests.fixtures.otel_payloads import make_attr, make_span
from tests.fixtures.priced_spans import MODEL, ingest, read_side_matches, stored


def chat_span(one_hour: int | None, **extra):
    # 1000 uncached, 100 read, 200 written (one_hour of them for 1 hour), 50 output.
    attrs = {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": MODEL,
        "gen_ai.usage.input_tokens": 1300,
        "gen_ai.usage.output_tokens": 50,
        "gen_ai.usage.cache_read.input_tokens": 100,
        "gen_ai.usage.cache_creation.input_tokens": 200,
        "gen_ai.usage.details.cache_read_input_tokens": 100,
        "gen_ai.usage.details.cache_creation_input_tokens": 200,
        "gen_ai.usage.details.cache_write_tokens": 200,
        **extra,
    }
    if one_hour is not None:
        attrs["gen_ai.usage.details.ephemeral_1h_input_tokens"] = one_hour
    attributes = [make_attr(k, v) for k, v in attrs.items()]
    return make_span("aa" * 16, "bb" * 8, name=f"chat {MODEL}", attributes=attributes)


def test_one_hour_cache_write_is_priced_at_its_rate():
    (record,) = ingest(chat_span(one_hour=150), scope="pydantic-ai")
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


def test_all_five_minute_write_keeps_the_default_rate():
    (record,) = ingest(chat_span(one_hour=0), scope="pydantic-ai")
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (0, 0.00453)


def test_compaction_one_hour_writes_are_added():
    # pydantic-ai counts a compaction iteration's writes in its cache-write total and sends
    # their 1-hour part separately: 100 from the request and 50 from the compaction.
    span = chat_span(
        one_hour=100, **{"gen_ai.usage.details.compaction_ephemeral_1h_input_tokens": 50}
    )
    (record,) = ingest(span, scope="pydantic-ai")
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (150, 0.0048675)
    assert read_side_matches(record)


def test_compaction_one_hour_writes_alone_are_read():
    # The request itself wrote nothing for 1 hour, so pydantic-ai leaves that detail out.
    attrs = {"gen_ai.usage.details.compaction_ephemeral_1h_input_tokens": 150}
    span = chat_span(one_hour=None, **attrs)
    (record,) = ingest(span, scope="pydantic-ai")
    assert (stored(record)["write_1h"], stored(record)["cost"]) == (150, 0.0048675)
