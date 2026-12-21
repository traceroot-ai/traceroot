"""Credential redaction at the end of the OTLP transform.

Every stored text field of a span (input, output, metadata, status message) and
of a trace (input, output, metadata, git repo) leaves
``transform_otel_to_clickhouse`` with known credential formats replaced by
``[REDACTED]``. Ids, names and model names are untouched, token counts and cost
are what the original text implied, and base64 images pass byte-identical. All
keys here are fake.
"""

import json
import logging

import pytest

import shared.secret_redaction as secret_redaction
from shared.secret_redaction import METADATA_WITHHELD_KEY, REDACTED, redact_records
from shared.span_attributes import SPAN_IDS_PATH, SPAN_PATH, SPAN_STARTS_PATH
from tests.fixtures.images import data_url, make_png
from tests.fixtures.otel_payloads import (
    make_attr,
    make_exception_event,
    make_otel_payload,
    make_span,
)
from worker.detector_transform import transform_detector_traces
from worker.otel_transform import (
    _REDACTED_SPAN_FIELDS,
    _REDACTED_TRACE_FIELDS,
    transform_otel_to_clickhouse,
)

ANTHROPIC_KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE0000"
OPENAI_KEY = "sk-proj-FAKEFAKEFAKEFAKEFAKEFAKE0000"
GITHUB_TOKEN = "ghp_" + "FAKE" * 9
BEARER_TOKEN = "FAKEtoken1234567890abcdef"
REPO_PASSWORD = "FAKEpassw0rd"
SECRETS = (ANTHROPIC_KEY, OPENAI_KEY, GITHUB_TOKEN, BEARER_TOKEN, REPO_PASSWORD)

MODEL = "claude-sonnet-4-20250514"
TRACE = "0af7651916cd43dd8448eb211c80319c"
ROOT = "b7ad6b7169203331"
CHILD = "c7ad6b7169203332"
PROJECT = "proj-redact"
IMAGE = data_url(make_png(8, 8, pad=4096), "image/png")


def _array_attr(key: str, values: list[str]) -> dict:
    return {
        "key": key,
        "value": {"arrayValue": {"values": [{"stringValue": v} for v in values]}},
    }


def _tree_attrs(names: list[str], ids: list[str]) -> list[dict]:
    return [
        _array_attr(SPAN_PATH, names),
        _array_attr(SPAN_IDS_PATH, ids),
        _array_attr(SPAN_STARTS_PATH, ["1705320000000000000"] * len(ids)),
    ]


def _payload() -> dict:
    """Two spans covering every stored text field.

    The root is an LLM span with explicit metadata; the child is an ERROR span
    whose metadata comes from its extra attributes (the two metadata branches are
    exclusive, so one span cannot cover both).
    """
    root_input = json.dumps(
        [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": f"my key is {ANTHROPIC_KEY}, please check it"},
                    {"type": "image_url", "image_url": {"url": IMAGE}},
                ],
            }
        ]
    )
    root_output = json.dumps(
        [{"role": "assistant", "content": f"Send Authorization: Bearer {BEARER_TOKEN}"}]
    )
    root = make_span(
        TRACE,
        ROOT,
        name="agent-run",
        attributes=[
            make_attr("traceroot.span.type", "llm"),
            make_attr("gen_ai.request.model", MODEL),
            make_attr("gen_ai.input.messages", root_input),
            make_attr("gen_ai.output.messages", root_output),
            make_attr(
                "traceroot.span.metadata",
                json.dumps({"note": f"deploy token {GITHUB_TOKEN}", "attempt": 1}),
            ),
            make_attr(
                "traceroot.trace.metadata",
                json.dumps({"env_dump": f"OPENAI_API_KEY={OPENAI_KEY}"}),
            ),
            make_attr(
                "traceroot.git.repo",
                f"https://deploy:{REPO_PASSWORD}@github.com/acme/agent.git",
            ),
            make_attr("traceroot.git.ref", "main"),
            make_attr("traceroot.git.source_file", "agent/run.py"),
            make_attr("traceroot.git.source_line", 42),
            make_attr("traceroot.git.source_function", "run"),
            make_attr("traceroot.environment", "staging"),
            make_attr("traceroot.trace.session_id", "session-1"),
            make_attr("traceroot.trace.user_id", "user-1"),
            *_tree_attrs(["agent-run"], []),
        ],
    )
    child = make_span(
        TRACE,
        CHILD,
        name="call-tool",
        parent_span_id_hex=ROOT,
        status_code=2,
        attributes=[
            make_attr("traceroot.span.input", json.dumps({"api_key": ANTHROPIC_KEY})),
            make_attr("app.request_headers", f"Authorization: Bearer {BEARER_TOKEN}"),
            make_attr("app.retry", 3),
            *_tree_attrs(["agent-run", "call-tool"], [ROOT]),
        ],
    )
    child["status"]["message"] = f"401 from provider: invalid x-api-key {ANTHROPIC_KEY}"
    child["events"] = [make_exception_event(f"AuthError[{OPENAI_KEY}]")]
    return make_otel_payload([root, child])


def _no_secret_anywhere(records: list[dict]) -> None:
    dumped = json.dumps(records, default=str)
    for secret in SECRETS:
        assert secret not in dumped, secret


def _by_id(spans: list[dict]) -> dict[str, dict]:
    return {s["span_id"]: s for s in spans}


def _unredacted(monkeypatch) -> tuple[list[dict], list[dict]]:
    """The same payload through the transform with redaction switched off."""
    with monkeypatch.context() as m:
        m.setattr("worker.otel_transform.redact_records", lambda *a, **k: None)
        return transform_otel_to_clickhouse(_payload(), PROJECT)


def test_every_stored_text_field_is_redacted():
    traces, spans = transform_otel_to_clickhouse(_payload(), PROJECT)

    _no_secret_anywhere(traces)
    _no_secret_anywhere(spans)

    root, child = _by_id(spans)[ROOT], _by_id(spans)[CHILD]
    assert f"sk-ant-{REDACTED}" in root["input"]
    assert f"Bearer {REDACTED}" in root["output"]
    assert f"ghp_{REDACTED}" in root["metadata"]
    assert f"sk-ant-{REDACTED}" in child["input"]
    assert f"Bearer {REDACTED}" in child["metadata"]
    assert child["status_message"] == f"401 from provider: invalid x-api-key sk-ant-{REDACTED}"
    assert child["error_type"] == f"AuthError[sk-proj-{REDACTED}]"
    assert root["error_type"] == ""

    (trace,) = traces
    assert trace["input"] == root["input"]
    assert trace["output"] == root["output"]
    assert f"sk-proj-{REDACTED}" in trace["metadata"]
    assert trace["git_repo"] == f"https://deploy:{REDACTED}@github.com/acme/agent.git"

    # Redacted serialized fields still parse.
    for value in (root["input"], root["output"], root["metadata"], child["metadata"]):
        json.loads(value)
    json.loads(trace["metadata"])


# String fields the transform stores without redaction: ids, names, kinds, enums
# and short tags. A new string field must be added to one of the redacted field
# lists in otel_transform or, deliberately, here.
_UNREDACTED_SPAN_STR_FIELDS = {
    "span_id",
    "trace_id",
    "parent_span_id",
    "project_id",
    "name",
    "span_kind",
    "status",
    "model_name",
    "environment",
    "git_source_file",
    "git_source_function",
}
_UNREDACTED_TRACE_STR_FIELDS = {
    "trace_id",
    "project_id",
    "name",
    "user_id",
    "session_id",
    "environment",
    "git_ref",
}


@pytest.mark.parametrize(
    ("kind", "redacted", "unredacted"),
    [
        ("spans", _REDACTED_SPAN_FIELDS, _UNREDACTED_SPAN_STR_FIELDS),
        ("traces", _REDACTED_TRACE_FIELDS, _UNREDACTED_TRACE_STR_FIELDS),
    ],
)
def test_every_stored_string_field_is_redacted_or_known_safe(kind, redacted, unredacted):
    traces, spans = transform_otel_to_clickhouse(_payload(), PROJECT)
    rows = spans if kind == "spans" else traces

    str_fields = {k for row in rows for k, v in row.items() if isinstance(v, str)}

    assert str_fields - set(redacted) - unredacted == set()
    assert not set(redacted) & unredacted
    # The safe list holds only fields this payload really produces, so it stays exact.
    assert unredacted <= str_fields


def test_metadata_keeps_its_structure_and_span_tree_keys(monkeypatch):
    _, spans = transform_otel_to_clickhouse(_payload(), PROJECT)
    _, before = _unredacted(monkeypatch)

    for span_id in (ROOT, CHILD):
        redacted = json.loads(_by_id(spans)[span_id]["metadata"])
        original = json.loads(_by_id(before)[span_id]["metadata"])
        assert redacted.keys() == original.keys()
        for key in (SPAN_PATH, SPAN_IDS_PATH, SPAN_STARTS_PATH):
            assert redacted[key] == original[key]
    assert json.loads(_by_id(spans)[ROOT]["metadata"])["attempt"] == 1
    assert json.loads(_by_id(spans)[CHILD]["metadata"])["app.retry"] == 3


def test_ids_names_and_counts_are_untouched(monkeypatch):
    # Cost needs a price, and prices are read from Postgres, which unit tests do not have.
    monkeypatch.setattr(
        "worker.tokens.pricing.get_model_price",
        lambda model, host=None: {"input": 0.000003, "output": 0.000015},
    )
    traces, spans = transform_otel_to_clickhouse(_payload(), PROJECT)
    traces_before, spans_before = _unredacted(monkeypatch)

    untouched_span_fields = (
        "span_id",
        "trace_id",
        "parent_span_id",
        "project_id",
        "name",
        "model_name",
        "status",
        "input_tokens",
        "output_tokens",
        "total_tokens",
        "cost",
    )
    for span_id, before in _by_id(spans_before).items():
        after = _by_id(spans)[span_id]
        for field in untouched_span_fields:
            assert after.get(field) == before.get(field), field
    # Estimation ran on the root (an LLM span with a priced model and no reported usage).
    assert _by_id(spans)[ROOT]["input_tokens"] > 0
    assert _by_id(spans)[ROOT]["cost"] > 0

    (trace,), (trace_before,) = traces, traces_before
    for field in ("trace_id", "project_id", "name", "user_id", "session_id", "git_ref"):
        assert trace[field] == trace_before[field], field
    assert trace["user_id"] == "user-1"
    assert trace["session_id"] == "session-1"
    assert trace["git_ref"] == "main"


@pytest.mark.parametrize(
    ("header", "secret"),
    [
        ("Basic RkFLRTpGQUtF", "RkFLRTpGQUtF"),  # base64 of FAKE:FAKE
        # Under the 16 characters a headerless `Bearer` token needs.
        ("Bearer FAKE5678fake", "FAKE5678fake"),
    ],
)
def test_authorization_header_array_attribute_is_redacted(header, secret):
    # OpenTelemetry HTTP semconv records each request header as a string array.
    payload = make_otel_payload(
        [
            make_span(
                TRACE,
                ROOT,
                attributes=[_array_attr("http.request.header.authorization", [header])],
            )
        ]
    )

    _, (span,) = transform_otel_to_clickhouse(payload, PROJECT)

    assert secret not in span["metadata"]
    scheme = header.split()[0]
    assert json.loads(span["metadata"])["http.request.header.authorization"] == [
        f"{scheme} {REDACTED}"
    ]


def test_inline_image_passes_byte_identical():
    traces, spans = transform_otel_to_clickhouse(_payload(), PROJECT)

    assert IMAGE in _by_id(spans)[ROOT]["input"]
    assert IMAGE in traces[0]["input"]


def test_counts_are_logged_without_values(caplog):
    with caplog.at_level(logging.INFO, logger="shared.secret_redaction"):
        transform_otel_to_clickhouse(_payload(), PROJECT)

    lines = [r.getMessage() for r in caplog.records if "Redacted credentials" in r.getMessage()]
    assert len(lines) == 2  # one per record kind
    for line, kind in zip(lines, ("spans", "traces")):
        assert PROJECT in line
        assert f"kind={kind}" in line
        assert "'anthropic'" in line
        for secret in SECRETS:
            assert secret not in line


def test_nothing_is_logged_when_nothing_matched(caplog):
    payload = make_otel_payload(
        [make_span(TRACE, ROOT, attributes=[make_attr("traceroot.span.input", "hello")])]
    )
    with caplog.at_level(logging.INFO, logger="shared.secret_redaction"):
        _, spans = transform_otel_to_clickhouse(payload, PROJECT)

    assert spans[0]["input"] == "hello"
    assert not [r for r in caplog.records if "Redacted credentials" in r.getMessage()]


def test_error_span_without_message_keeps_none():
    payload = make_otel_payload([make_span(TRACE, ROOT, status_code=2)])

    _, spans = transform_otel_to_clickhouse(payload, PROJECT)

    assert spans[0]["status_message"] is None


def test_redact_records_leaves_non_string_values_alone():
    nested = {"k": ANTHROPIC_KEY}
    records = [{"input": None, "output": 7, "metadata": nested, "status_message": [ANTHROPIC_KEY]}]

    redact_records(
        records, ("input", "output", "metadata", "status_message"), project_id=PROJECT, kind="spans"
    )

    assert records == [
        {
            "input": None,
            "output": 7,
            "metadata": {"k": ANTHROPIC_KEY},
            "status_message": [ANTHROPIC_KEY],
        }
    ]
    assert records[0]["metadata"] is nested


def test_fails_closed_when_redaction_raises(monkeypatch, caplog):
    def boom(text: str) -> tuple[str, dict[str, int]]:
        raise RuntimeError(f"cannot redact {text}")

    monkeypatch.setattr(secret_redaction, "redact_text", boom)
    with caplog.at_level(logging.INFO):
        traces, spans = transform_otel_to_clickhouse(_payload(), PROJECT)

    _no_secret_anywhere(traces)
    _no_secret_anywhere(spans)
    for span in spans:
        for field in ("input", "output", "status_message", "error_type"):
            if span.get(field):
                assert span[field] == REDACTED, field
        metadata = json.loads(span["metadata"])
        assert metadata[METADATA_WITHHELD_KEY] == REDACTED
        assert set(metadata) == {SPAN_PATH, SPAN_IDS_PATH, SPAN_STARTS_PATH, METADATA_WITHHELD_KEY}
        expected_ids = [] if span["span_id"] == ROOT else [ROOT]
        assert metadata[SPAN_IDS_PATH] == expected_ids
        assert metadata[SPAN_PATH] == [REDACTED] * (len(expected_ids) + 1)
        assert metadata[SPAN_STARTS_PATH] == ["1705320000000000000"] * len(expected_ids)
    (trace,) = traces
    for field in ("input", "output", "git_repo"):
        assert trace[field] == REDACTED, field
    assert json.loads(trace["metadata"]) == {METADATA_WITHHELD_KEY: REDACTED}
    # Ids and names are not redaction's to withhold.
    assert {s["span_id"] for s in spans} == {ROOT, CHILD}
    assert trace["name"] == "agent-run"

    log = "\n".join(r.getMessage() for r in caplog.records)
    assert "Secret redaction failed" in log
    assert PROJECT in log
    for secret in SECRETS:
        assert secret not in log


@pytest.mark.parametrize("fallback", [None, PROJECT])
def test_detector_self_traces_are_redacted(fallback):
    attrs = [
        make_attr("traceroot.span.input", f"judge this: {ANTHROPIC_KEY}"),
        make_attr("traceroot.span.output", f"the trace leaked {GITHUB_TOKEN}"),
    ]
    if fallback is None:
        attrs.append(make_attr("traceroot.project_id", PROJECT))
    payload = make_otel_payload([make_span(TRACE, ROOT, name="detector-run", attributes=attrs)])

    traces, spans = transform_detector_traces(payload, fallback_project_id=fallback)

    _no_secret_anywhere(traces)
    _no_secret_anywhere(spans)
    assert spans[0]["input"] == f"judge this: sk-ant-{REDACTED}"
    assert spans[0]["output"] == f"the trace leaked ghp_{REDACTED}"
    assert traces[0]["input"] == spans[0]["input"]
    assert spans[0]["project_id"] == PROJECT
