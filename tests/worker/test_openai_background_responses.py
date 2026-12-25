"""One OpenAI background response can have many status spans but one usage report."""

import json
from itertools import pairwise
from pathlib import Path

import pytest

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker import attachment_extraction
from worker.otel_transform import transform_otel_to_clickhouse
from worker.tokens import pricing

PYTHON = ("openinference.instrumentation.openai", "Response")
TYPESCRIPT = ("@arizeai/openinference-instrumentation-openai", "OpenAI Responses")

# From a local OpenAI-compatible endpoint via OpenInference Python 0.1.80.
# Preserve the wire formatting since it affects the fallback token count.
CREATE = (
    '{"model": "gpt-5.4", "stream": false, "background": true, "input": "Classify this '
    "support ticket as Billing or Technical. I was charged twice for my monthly subscription. "
    'Return only the category.", "store": true}'
)


def _output(status, **overrides):
    response = {
        "id": "resp_poll",
        "created_at": 1797000000.0,
        "error": None,
        "incomplete_details": None,
        "model": "gpt-5.4",
        "object": "response",
        "output": [],
        "parallel_tool_calls": True,
        "temperature": 1.0,
        "tool_choice": "auto",
        "tools": [],
        "top_p": 1.0,
        "background": True,
        "status": status,
        "usage": None,
    }
    return json.dumps({**response, **overrides}, separators=(",", ":"))


def _span(output, *, sid=1, name="Response", extra=()):
    return make_span(
        "aa" * 16,
        f"{sid:016x}",
        name=name,
        attributes=[
            make_attr("openinference.span.kind", "LLM"),
            make_attr("llm.model_name", "gpt-5.4"),
            make_attr("input.value", CREATE if sid == 1 else "{}"),
            output if isinstance(output, dict) else make_attr("output.value", output),
            *extra,
        ],
    )


def _transform(spans, scope=PYTHON[0]):
    payload = make_otel_payload(spans, scope_name=scope)
    return transform_otel_to_clickhouse(payload, project_id="demo")[1]


@pytest.fixture(autouse=True)
def prices(monkeypatch):
    # Use the repository's prices instead of fetching them from PostgreSQL.
    path = (
        Path(__file__).resolve().parents[2]
        / "frontend/packages/core/src/standard-model-prices.json"
    )
    card = next(m for m in json.loads(path.read_text()) if m["modelName"] == "gpt-5.4")
    monkeypatch.setattr(
        pricing, "_cache", [{"model_name": card["modelName"], "prices": card["prices"]}]
    )
    return card["prices"]


@pytest.mark.parametrize(
    "boundaries", [(0, 12), (0, 3, 5, 7, 9, 12)], ids=["one_export", "five_exports"]
)
def test_background_polling_prices_only_the_completed_response(boundaries, prices):
    usage = (make_attr("llm.token_count.prompt", 32), make_attr("llm.token_count.completion", 128))
    spans = [_span(_output("queued"))]
    spans.extend(_span(_output("in_progress"), sid=i) for i in range(2, 12))
    completed = _output(
        "completed", usage={"input_tokens": 32, "output_tokens": 128, "total_tokens": 160}
    )
    spans.append(_span(completed, sid=12, extra=usage))
    rows = []
    for start, stop in pairwise(boundaries):
        rows.extend(_transform(spans[start:stop]))

    tokens = sum(row.get("total_tokens") or 0 for row in rows)
    cost = sum(row.get("cost") or 0 for row in rows)
    assert (tokens, round(cost, 9)) == (
        160,
        round(32 * prices["input"] + 128 * prices["output"], 9),
    )
    assert len(rows) == 12
    assert rows[-1]["total_tokens"] == 160
    assert all(row.get("cost") is None for row in rows[:-1])


@pytest.mark.parametrize(("scope", "name"), [PYTHON, TYPESCRIPT])
@pytest.mark.parametrize("status", ["queued", "in_progress"])
def test_pending_usage_is_unknown_even_if_there_is_no_final_span(scope, name, status):
    output = _output(status)
    (row,) = _transform([_span(output, name=name)], scope)
    assert row["output"] == output
    assert row["model_name"] == "gpt-5.4"
    for field in ("input_tokens", "output_tokens", "total_tokens", "cost"):
        assert row.get(field) is None


def test_pending_response_as_otlp_key_values():
    # A structured OTLP field arrives at the estimation gate as a dict.
    fields = [
        make_attr("object", "response"),
        make_attr("background", True),
        make_attr("status", "queued"),
    ]
    output = {"key": "output.value", "value": {"kvlistValue": {"values": fields}}}
    (row,) = _transform([_span(output)])
    assert json.loads(row["output"])["status"] == "queued"
    assert row.get("total_tokens") is None
    assert row.get("cost") is None


@pytest.mark.parametrize(("scope", "name"), [PYTHON, TYPESCRIPT])
def test_pending_reports_keep_explicit_counts_and_cost(scope, name):
    cost = make_attr("llm.cost.total", 0.125)
    count = make_attr("llm.token_count.prompt", 11)
    first, second = _transform(
        [
            _span(_output("queued"), name=name, extra=(cost,)),
            _span(_output("in_progress"), sid=2, name=name, extra=(cost, count)),
        ],
        scope,
    )
    assert first["cost"] == second["cost"] == 0.125
    assert first.get("total_tokens") is None
    assert second["input_tokens"] == 11


@pytest.mark.parametrize(("scope", "name"), [PYTHON, TYPESCRIPT])
def test_other_responses_still_use_text_estimation(scope, name):
    for output in (
        _output("completed"),
        _output("incomplete"),
        _output("failed"),
        _output("cancelled"),
        _output("queued", background=False),
        _output("queued", background=1),
        _output("queued", background="true"),
        _output("queued", object="other"),
        '{"background":true,"status":"queued",',
    ):
        (row,) = _transform([_span(output, name=name)], scope)
        assert row["input_tokens"] and row["output_tokens"]
    other = TYPESCRIPT if scope == PYTHON[0] else PYTHON
    (row,) = _transform([_span(_output("queued"), name=name)], other[0])
    assert row["total_tokens"] > 0


def test_pending_response_with_long_instructions_skips_estimation(monkeypatch):
    # A long string is cheap to parse. An array with many short values is not.
    (row,) = _transform([_span(_output("queued", instructions="Check the label. " * 65_536))])
    assert row.get("total_tokens") is None
    monkeypatch.setattr(attachment_extraction, "_MAX_JSON_VALUES", 100)
    (row,) = _transform([_span(_output("queued", tools=[0] * 101))])
    assert row["total_tokens"] > 0
