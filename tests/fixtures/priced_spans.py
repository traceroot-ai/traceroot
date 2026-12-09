"""Run LLM spans through the real transform, buckets and pricing.

get_model_price is patched with synthetic rates, so no database is needed.
"""

import json
from unittest.mock import patch

import pytest

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import transform_otel_to_clickhouse

MODEL = "synthetic-cache-model"
# $/token: input $3/M, output $15/M, cache read $0.30/M, write $3.75/M, 1-hour write $6/M.
PRICES = {
    "input": 0.000003,
    "output": 0.000015,
    "cacheRead": 0.0000003,
    "cacheWrite": 0.00000375,
    "cacheWrite1h": 0.000006,
}


def llm_span(attrs: dict, usage=None, span_id="bb" * 8, name="llm"):
    """An LLM span of MODEL with these attributes and, optionally, traceroot.llm.usage.

    ``usage`` is a dict, sent as JSON, or a string, sent as is.
    """
    attributes = [make_attr("llm.model_name", MODEL), make_attr("openinference.span.kind", "LLM")]
    attributes += [make_attr(k, v) for k, v in attrs.items()]
    if usage is not None:
        raw = usage if isinstance(usage, str) else json.dumps(usage)
        attributes.append(make_attr("traceroot.llm.usage", raw))
    return make_span("aa" * 16, span_id, name=name, attributes=attributes)


def ingest(*spans, scope="acme.tracer"):
    payload = make_otel_payload(list(spans), scope_name=scope)
    with patch("worker.tokens.pricing.get_model_price", return_value=PRICES):
        _, records = transform_otel_to_clickhouse(payload, "proj-1")
    return records


def ingest_one(attrs, usage=None, **kw):
    (record,) = ingest(llm_span(attrs, usage), **kw)
    return record


def stored(record):
    """The stored counts and cost that pricing depends on."""
    details = record.get("usage_details", {})
    return {
        "input": record.get("input_tokens"),
        "output": record.get("output_tokens"),
        "total": record.get("total_tokens"),
        "read": details.get("cache_read_tokens"),
        "write": details.get("cache_write_tokens"),
        "write_1h": details.get("cache_write_1h_tokens", 0),
        "cost": None if record.get("cost") is None else round(record["cost"], 9),
    }


def read_side_matches(record):
    """Whether the read side's per-category cost breakdown adds up to the stored cost."""
    from rest.services.trace_reader import span_cost_details

    with patch("rest.services.trace_reader.get_model_price", return_value=PRICES):
        details = span_cost_details(
            MODEL,
            record["input_tokens"],
            record["output_tokens"],
            record["usage_details"],
            record["cost"],
        )
    return bool(details) and sum(details.values()) == pytest.approx(record["cost"])


def ignored_usage(record):
    """The span's traceroot.ignored_usage metadata entry, or None."""
    try:
        metadata = json.loads(record.get("metadata") or "{}")
    except ValueError:  # metadata kept as free text
        return None
    return metadata.get("traceroot.ignored_usage") if isinstance(metadata, dict) else None
