"""An evaluation result's cost must not depend on the order its trace's batches are processed in.

Batch A carries the task's priced LLM call; batch B carries the TASK and EVALUATION spans.
Celery can run B before A (two workers, or A retried with backoff). The result row must
end up with the LLM call's cost once both batches and the backfill have run.
"""

from datetime import datetime
from unittest.mock import MagicMock

import pytest

from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from tests.worker.test_ingest_tasks import FakeConnection, FakePool, OneResultRow
from worker import ingest_tasks
from worker.ingest_tasks import backfill_eval_result_costs, process_s3_traces

TRACE = "ab" * 16
ROOT, TASK, LLM = "01" * 8, "02" * 8, "03" * 8

#: The columns of the derivation's FINAL read, in its order.
DERIVATION_COLUMNS = (
    "trace_id",
    "span_id",
    "parent_span_id",
    "span_kind",
    "cost",
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "span_start_time",
    "span_end_time",
    "usage_details",
    "model_name",
)


class FakeClickHouse:
    """Keeps inserted spans; answers the queries the worker makes."""

    def __init__(self):
        self.spans: dict[str, dict] = {}

    def insert_traces_batch(self, traces):
        pass

    def insert_spans_batch(self, spans):
        for s in spans:
            self.spans[s["span_id"]] = s

    def query(self, sql, parameters=None):
        result = MagicMock()
        ids = set((parameters or {}).get("ids", ()))
        spans = [s for s in self.spans.values() if s["trace_id"] in ids]
        if "uniqExact(span_id)" in sql:  # the backfill's span-count recheck
            counts: dict[str, set[str]] = {}
            for s in spans:
                counts.setdefault(s["trace_id"], set()).add(s["span_id"])
            result.result_rows = [(t, len(c)) for t, c in counts.items()]
        elif "FROM spans FINAL" in sql:  # the derivation's read
            result.result_rows = [
                tuple(
                    s.get(c) or ({} if c == "usage_details" else None) for c in DERIVATION_COLUMNS
                )
                for s in spans
            ]
        else:  # the "does this trace already have a record" probe
            result.result_rows = []
        return result


def _batch_a():
    """The task's LLM call, priced at $0.10."""
    return make_otel_payload(
        [
            make_span(
                TRACE,
                LLM,
                name="llm",
                parent_span_id_hex=TASK,
                attributes=[
                    make_attr("traceroot.span.type", "LLM"),
                    make_attr("llm.cost.total", 0.10),
                ],
            )
        ]
    )


def _batch_b():
    """The TASK span and the EVALUATION root."""
    return make_otel_payload(
        [
            make_span(
                TRACE,
                TASK,
                name="task",
                parent_span_id_hex=ROOT,
                attributes=[
                    make_attr("traceroot.span.type", "TASK"),
                    make_attr("traceroot.eval.run_name", "nightly-eval"),
                ],
            ),
            make_span(
                TRACE,
                ROOT,
                name="eval",
                attributes=[
                    make_attr("traceroot.span.type", "EVALUATION"),
                    make_attr("traceroot.eval.run_name", "nightly-eval"),
                ],
            ),
        ]
    )


@pytest.fixture
def stores(monkeypatch):
    ch = FakeClickHouse()
    # The evaluation_results row exists before either batch is processed. `now` is the
    # real clock, as the recheck's window and sqlglot's now() read it.
    table = OneResultRow(project_id="proj-1", trace_id=TRACE, create_time=datetime.now())
    table.now = datetime.now()
    pool = FakePool(FakeConnection(table))
    s3 = MagicMock()
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: s3)
    monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: ch)
    monkeypatch.setattr(ingest_tasks, "_get_pg_pool", lambda: pool)
    monkeypatch.setattr(ingest_tasks, "_publish_live_spans", MagicMock())
    monkeypatch.setattr(ingest_tasks, "_record_project_ingestion", MagicMock())
    monkeypatch.setattr(ingest_tasks, "schedule_trace_activity_report", MagicMock())
    monkeypatch.setattr("worker.detector_tasks.enqueue_detector_runs", MagicMock())
    return s3, ch, table


def _process(s3, payload):
    s3.download_json.return_value = payload
    process_s3_traces(s3_key="k.json", project_id="proj-1")


def test_llm_batch_first_then_task_batch(stores):
    """The order BatchSpanProcessor usually sends them in: the baseline that works."""
    s3, _ch, table = stores
    _process(s3, _batch_a())
    _process(s3, _batch_b())
    backfill_eval_result_costs()
    assert table.row["cost"] == pytest.approx(0.10)


def test_task_batch_first_then_llm_batch(stores):
    """The task batch is processed first. The LLM call must still be counted."""
    s3, ch, table = stores
    _process(s3, _batch_b())
    _process(s3, _batch_a())
    backfill_eval_result_costs()
    assert len(ch.spans) == 3, "both batches reached ClickHouse"
    assert table.row["cost"] == pytest.approx(0.10)
    assert table.row["llm_calls"] == 1


def test_a_corrected_result_settles(stores):
    """Once the backfill has re-derived over every span, later runs leave it alone."""
    s3, _ch, table = stores
    _process(s3, _batch_b())
    _process(s3, _batch_a())
    assert backfill_eval_result_costs() == {"projects": 1, "traces": 1}
    assert table.row["derived_span_count"] == 3
    assert backfill_eval_result_costs() == {"projects": 0, "traces": 0}
