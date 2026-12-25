"""A user-set traceroot.span.type of task/evaluation/scorer is not an eval span.

The Python SDK's @observe(type="task") exports traceroot.span.type=task and no
traceroot.eval.* attribute. Ingest used to treat that kind alone as an offline
evaluation, which hid the trace from traces, sessions, dashboards and detectors.
The eval engine stamps traceroot.eval.* on every EVALUATION, TASK and SCORER span,
so an eval kind without any of those attributes is classified as an ordinary span.
"""

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.otel_transform import get_span_kind, transform_otel_to_clickhouse

PROJECT = "proj-user-kind"
TRACE_ID = "2b" * 16
ROOT_SPAN_ID = "0a" * 8


def _transform(attributes):
    span = make_span(TRACE_ID, ROOT_SPAN_ID, name="nightly_sync", attributes=attributes)
    return transform_otel_to_clickhouse(make_otel_payload([span]), PROJECT)


def test_observe_task_kind_without_eval_attributes_is_an_ordinary_trace():
    traces, spans = _transform([make_attr("traceroot.span.type", "task")])
    assert spans[0]["span_kind"] == "SPAN"
    assert spans[0].get("is_evaluation") is not True
    assert traces[0].get("is_evaluation") is not True


def test_user_evaluation_and_scorer_kinds_without_eval_attributes_are_ordinary():
    for kind in ("evaluation", "scorer"):
        traces, spans = _transform([make_attr("traceroot.span.type", kind)])
        assert spans[0]["span_kind"] == "SPAN"
        assert traces[0].get("is_evaluation") is not True


def test_eval_engine_task_span_stays_an_evaluation():
    traces, spans = _transform(
        [
            make_attr("traceroot.span.type", "TASK"),
            make_attr("traceroot.eval.run_name", "nightly-eval"),
        ]
    )
    assert spans[0]["span_kind"] == "TASK"
    assert spans[0]["is_evaluation"] is True
    assert traces[0]["is_evaluation"] is True


def test_eval_kind_with_another_eval_attribute_stays_an_evaluation():
    assert (
        get_span_kind(
            {"traceroot.span.type": "scorer", "traceroot.eval.scorer_name": "accuracy"},
            None,
        )
        == "SCORER"
    )


def test_user_task_kind_still_uses_other_kind_signals():
    assert (
        get_span_kind(
            {"traceroot.span.type": "task", "openinference.span.kind": "TOOL"},
            None,
        )
        == "TOOL"
    )
