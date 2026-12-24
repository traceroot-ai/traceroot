"""Unit tests for Celery task logic with mocked S3 + ClickHouse."""

import copy
import json
from datetime import UTC, datetime
from unittest.mock import MagicMock

import pytest

from shared.config import AttachmentSettings, settings
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.attachment_extraction import TRUNCATION_MARKER
from worker.ingest_tasks import _task_metrics_by_trace, process_s3_traces

TRACE_HEX = "aa" * 16
SPAN_HEX = "bb" * 8


@pytest.fixture()
def mock_ch(monkeypatch):
    """Mock ClickHouse client."""
    mock = MagicMock()
    monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: mock)
    return mock


@pytest.fixture(autouse=True)
def mock_detector_enqueue(monkeypatch):
    """Mock the detector enqueue so tests never touch Postgres/Redis/BullMQ."""
    mock = MagicMock()
    monkeypatch.setattr("worker.detector_tasks.enqueue_detector_runs", mock)
    return mock


@pytest.fixture(autouse=True)
def mock_trace_activity(monkeypatch):
    """Mock the report to the web app so tests never touch Redis or HTTP."""
    mock = MagicMock()
    monkeypatch.setattr("worker.ingest_tasks.schedule_trace_activity_report", mock)
    return mock


class TestProcessS3Traces:
    def test_happy_path(self, mock_s3, mock_ch):
        """Downloads from S3, transforms, inserts traces + spans."""
        payload = make_otel_payload([make_span(TRACE_HEX, SPAN_HEX, name="test")])
        mock_s3.download_json.return_value = payload

        result = process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        mock_s3.download_json.assert_called_once_with("test/key.json")
        assert result["traces"] == 1
        assert result["spans"] == 1
        mock_ch.insert_traces_batch.assert_called_once()
        mock_ch.insert_spans_batch.assert_called_once()

    def test_empty_payload(self, mock_s3, mock_ch):
        """Empty OTEL data -> no inserts, returns zeros."""
        mock_s3.download_json.return_value = {"resourceSpans": []}

        result = process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        assert result["traces"] == 0
        assert result["spans"] == 0
        mock_ch.insert_traces_batch.assert_not_called()
        mock_ch.insert_spans_batch.assert_not_called()

    def test_s3_download_fails(self, mock_s3, mock_ch):
        """S3 error -> exception raised (Celery will retry)."""
        mock_s3.download_json.side_effect = Exception("S3 error")

        with pytest.raises(Exception, match="S3 error"):
            process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        mock_ch.insert_traces_batch.assert_not_called()

    def test_clickhouse_insert_fails(self, mock_s3, mock_ch):
        """CH insert error -> exception raised."""
        payload = make_otel_payload([make_span(TRACE_HEX, SPAN_HEX)])
        mock_s3.download_json.return_value = payload
        mock_ch.insert_traces_batch.side_effect = Exception("CH connection error")

        with pytest.raises(Exception, match="CH connection error"):
            process_s3_traces(s3_key="test/key.json", project_id="proj-1")

    def test_multiple_traces_and_spans(self, mock_s3, mock_ch):
        """Payload with multiple traces processes correctly."""
        trace1 = "aa" * 16
        trace2 = "bb" * 16
        payload = make_otel_payload(
            [
                make_span(trace1, "11" * 8, name="trace-1"),
                make_span(trace2, "22" * 8, name="trace-2"),
                make_span(trace1, "33" * 8, name="child", parent_span_id_hex="11" * 8),
            ]
        )
        mock_s3.download_json.return_value = payload

        result = process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        assert result["traces"] == 2
        assert result["spans"] == 3

    def test_detector_enqueue_gets_only_root_bearing_traces(
        self, mock_s3, mock_ch, mock_detector_enqueue
    ):
        """Enqueue receives only the traces whose root span arrived in this batch."""
        root_trace = "aa" * 16
        late_trace = "bb" * 16
        payload = make_otel_payload(
            [
                make_span(root_trace, "11" * 8, name="root"),
                # Child-only span for another trace — no root in this batch.
                make_span(late_trace, "22" * 8, name="child", parent_span_id_hex="33" * 8),
            ]
        )
        mock_s3.download_json.return_value = payload
        mock_ch.query.return_value = MagicMock(result_rows=[])

        process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        mock_detector_enqueue.assert_called_once()
        project_id, traces_with_root = mock_detector_enqueue.call_args[0]
        assert project_id == "proj-1"
        # Only the root-bearing trace is passed; the child-only late_trace is not.
        assert traces_with_root == {root_trace}

    def test_missing_root_probe_is_scoped_to_the_project(self, mock_s3, mock_ch):
        """The probe names project_id, the sort-key prefix it needs to prune on."""
        late_trace = "cc" * 16
        mock_s3.download_json.return_value = make_otel_payload(
            [make_span(late_trace, "44" * 8, name="child", parent_span_id_hex="55" * 8)]
        )
        mock_ch.query.return_value = MagicMock(result_rows=[])

        process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        args, kwargs = mock_ch.query.call_args
        assert "project_id" in args[0]
        assert kwargs["parameters"]["project_id"] == "proj-1"

    def test_detector_enqueue_not_called_for_empty_batch(
        self, mock_s3, mock_ch, mock_detector_enqueue
    ):
        mock_s3.download_json.return_value = {"resourceSpans": []}

        process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        mock_detector_enqueue.assert_not_called()


class TestProcessS3TracesReportsTraceActivity:
    def test_reports_the_project_after_its_spans_are_written(
        self, mock_s3, mock_ch, mock_trace_activity
    ):
        order = []
        mock_ch.insert_spans_batch.side_effect = lambda *a: order.append("spans written")
        mock_trace_activity.side_effect = lambda project_id, received_at: order.append(
            f"report {project_id}"
        )
        mock_s3.download_json.return_value = make_otel_payload([make_span(TRACE_HEX, SPAN_HEX)])

        process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        assert order == ["spans written", "report proj-1"]

    def test_reports_the_time_the_api_received_the_batch(
        self, mock_s3, mock_ch, mock_trace_activity
    ):
        # Received just before midnight, processed after it: the report is for the
        # day the traces arrived.
        mock_s3.download_json.return_value = make_otel_payload([make_span(TRACE_HEX, SPAN_HEX)])

        process_s3_traces(
            s3_key="test/key.json", project_id="proj-1", received_at="2026-11-17T23:59:50+00:00"
        )

        mock_trace_activity.assert_called_once_with(
            "proj-1", datetime(2026, 11, 17, 23, 59, 50, tzinfo=UTC)
        )

    def test_a_batch_queued_without_a_receive_time_is_reported_without_one(
        self, mock_s3, mock_ch, mock_trace_activity
    ):
        mock_s3.download_json.return_value = make_otel_payload([make_span(TRACE_HEX, SPAN_HEX)])

        process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        mock_trace_activity.assert_called_once_with("proj-1", None)

    def test_no_report_for_a_batch_without_spans(self, mock_s3, mock_ch, mock_trace_activity):
        mock_s3.download_json.return_value = {"resourceSpans": []}

        process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        mock_trace_activity.assert_not_called()

    def test_no_report_when_writing_the_spans_fails(self, mock_s3, mock_ch, mock_trace_activity):
        mock_s3.download_json.return_value = make_otel_payload([make_span(TRACE_HEX, SPAN_HEX)])
        mock_ch.insert_spans_batch.side_effect = Exception("CH connection error")

        with pytest.raises(Exception, match="CH connection error"):
            process_s3_traces(s3_key="test/key.json", project_id="proj-1")

        mock_trace_activity.assert_not_called()


class TestProcessS3TracesRedaction:
    """Every write path of a customer batch carries the transform's credential
    redaction: the ClickHouse rows, the live Redis publish, and the attachment
    step that cuts oversized rows."""

    # Built at runtime so no literal here is a credential to a secret scanner.
    API_KEY = "sk-" + "ant-" + "x" * 40
    DB_PASSWORD = "hunter2" + "pass"
    DB_URL = "postgres://u:" + DB_PASSWORD + "@db/app"
    BEARER_TOKEN = "abcDEF123" * 4
    RAW = (API_KEY, DB_PASSWORD, BEARER_TOKEN, "x" * 40)
    SPAN_LIMIT = 256
    ROOT_HEX = "11" * 8
    CHILD_HEX = "22" * 8

    @pytest.fixture()
    def redis_client(self, monkeypatch):
        """The client `_publish_live_spans` connects, so the real JSON it sends is visible."""
        client = MagicMock()
        monkeypatch.setattr("redis.from_url", lambda *args, **kwargs: client)
        return client

    @pytest.fixture()
    def extraction_input(self, monkeypatch):
        """Copies of the rows attachment extraction is handed, taken before it runs."""
        import worker.attachment_extraction as extraction

        monkeypatch.setattr(
            settings,
            "attachments",
            AttachmentSettings(enabled=True, project_ids="", max_span_bytes=self.SPAN_LIMIT),
        )
        seen: dict[str, list[dict]] = {}
        real = extraction.extract_attachments

        def spy(s3_service, project_id, traces, spans, *args, **kwargs):
            seen["traces"], seen["spans"] = copy.deepcopy(traces), copy.deepcopy(spans)
            return real(s3_service, project_id, traces, spans, *args, **kwargs)

        monkeypatch.setattr(extraction, "extract_attachments", spy)
        return seen

    def _payload(self) -> dict:
        child = make_span(
            TRACE_HEX,
            self.CHILD_HEX,
            name="llm-call",
            parent_span_id_hex=self.ROOT_HEX,
            attributes=[
                make_attr("http.request.header.authorization", f"Bearer {self.BEARER_TOKEN}")
            ],
            status_code=2,
        )
        child["status"]["message"] = f"401 for key {self.API_KEY}"
        return make_otel_payload(
            [
                make_span(
                    TRACE_HEX,
                    self.ROOT_HEX,
                    name="agent",
                    attributes=[
                        make_attr(
                            "traceroot.span.input", json.dumps({"prompt": f"use {self.API_KEY}"})
                        ),
                        # Over SPAN_LIMIT, so the attachment step cuts it.
                        make_attr(
                            "traceroot.span.output", f"connected to {self.DB_URL} " + "o" * 600
                        ),
                        make_attr("traceroot.trace.metadata", json.dumps({"dsn": self.DB_URL})),
                    ],
                ),
                child,
            ]
        )

    def _assert_no_raw_credential(self, text: str) -> None:
        for raw in self.RAW:
            assert raw not in text

    def _run(self, mock_s3) -> dict:
        mock_s3.download_json.return_value = self._payload()
        return process_s3_traces(s3_key="test/key.json", project_id="proj-1")

    def test_inserted_span_and_trace_rows_are_redacted(
        self, mock_s3, mock_ch, redis_client, extraction_input
    ):
        result = self._run(mock_s3)
        assert (result["traces"], result["spans"]) == (1, 2)

        spans = mock_ch.insert_spans_batch.call_args.args[0]
        (trace,) = mock_ch.insert_traces_batch.call_args.args[0]
        self._assert_no_raw_credential(json.dumps([*spans, trace], default=str))

        root, child = sorted(spans, key=lambda s: s["span_id"])
        assert json.loads(root["input"]) == {"prompt": "use sk-ant-[REDACTED]"}
        assert root["output"].startswith("connected to postgres://u:[REDACTED]@db/app ")
        assert json.loads(child["metadata"]) == {
            "http.request.header.authorization": "Bearer [REDACTED]"
        }
        assert child["status_message"] == "401 for key sk-ant-[REDACTED]"
        assert json.loads(trace["input"]) == {"prompt": "use sk-ant-[REDACTED]"}
        assert json.loads(trace["metadata"]) == {"dsn": "postgres://u:[REDACTED]@db/app"}
        # Ids, names and times are not text the redaction touches.
        assert [(s["trace_id"], s["span_id"], s["parent_span_id"], s["name"]) for s in spans] == [
            (TRACE_HEX, self.ROOT_HEX, None, "agent"),
            (TRACE_HEX, self.CHILD_HEX, self.ROOT_HEX, "llm-call"),
        ]
        assert root["span_start_time"] == datetime(2024, 1, 15, 12, 0)
        assert (trace["trace_id"], trace["name"]) == (TRACE_HEX, "agent")

    def test_live_redis_publish_is_redacted(self, mock_s3, mock_ch, redis_client, extraction_input):
        self._run(mock_s3)

        sent = [c.args for c in redis_client.publish.call_args_list]
        assert sent, "the batch was not published to the live view"
        assert {channel for channel, _ in sent} == {f"trace:live:proj-1:{TRACE_HEX}"}
        for _, payload in sent:
            self._assert_no_raw_credential(payload)

        (spans_message,) = [json.loads(p) for _, p in sent if json.loads(p)["type"] == "spans"]
        published = {s["span_id"]: s for s in spans_message["spans"]}
        assert json.loads(published[self.ROOT_HEX]["input"]) == {"prompt": "use sk-ant-[REDACTED]"}
        assert json.loads(published[self.CHILD_HEX]["metadata"]) == {
            "http.request.header.authorization": "Bearer [REDACTED]"
        }
        assert published[self.CHILD_HEX]["status_message"] == "401 for key sk-ant-[REDACTED]"

    def test_attachment_extraction_sees_only_redacted_text(
        self, mock_s3, mock_ch, redis_client, extraction_input
    ):
        self._run(mock_s3)

        assert extraction_input, "attachment extraction did not run"
        self._assert_no_raw_credential(
            json.dumps([*extraction_input["traces"], *extraction_input["spans"]], default=str)
        )
        seen_root = next(s for s in extraction_input["spans"] if s["span_id"] == self.ROOT_HEX)
        assert seen_root["output"].startswith("connected to postgres://u:[REDACTED]@db/app ")
        # The size cut then ran on that redacted text.
        stored = mock_ch.insert_spans_batch.call_args.args[0]
        stored_root = next(s for s in stored if s["span_id"] == self.ROOT_HEX)
        assert stored_root["output"].endswith(TRUNCATION_MARKER.format(limit=self.SPAN_LIMIT))
        assert stored_root["output"].startswith("connected to postgres://u:[REDACTED]@db/app ")


class TestTaskCostByTrace:
    """`_task_metrics_by_trace` scopes derived eval cost to the CANDIDATE TASK, excluding
    the scorer subtree (an llm_judge or a code scorer that calls an LLM shares the trace).
    Rows are the 10-column span projection; only `cost` is asserted here (the token and
    latency halves of the same fold are covered in test_eval_result_cost.py)."""

    def test_excludes_scorer_llm_cost(self):
        from worker.ingest_tasks import _task_metrics_by_trace

        rows = [
            ("t1", "root", "", "EVALUATION", None, None, None, None, None, None, {}),
            ("t1", "task", "root", "TASK", None, None, None, None, None, None, {}),
            (
                "t1",
                "task_llm",
                "task",
                "LLM",
                0.010,
                None,
                None,
                None,
                None,
                None,
                {},
            ),  # candidate cost
            ("t1", "scorer", "root", "SCORER", None, None, None, None, None, None, {}),
            (
                "t1",
                "judge_llm",
                "scorer",
                "LLM",
                0.004,
                None,
                None,
                None,
                None,
                None,
                {},
            ),  # judge cost — excluded
        ]
        assert _task_metrics_by_trace(rows)["t1"].cost == pytest.approx(0.010)

    def test_excludes_deeply_nested_scorer_descendants(self):

        # Scorer -> wrapper span -> LLM: the whole subtree is excluded, not just direct children.
        rows = [
            ("t1", "task", "root", "TASK", None, None, None, None, None, None, {}),
            ("t1", "task_llm", "task", "LLM", 0.02, None, None, None, None, None, {}),
            ("t1", "scorer", "root", "SCORER", None, None, None, None, None, None, {}),
            ("t1", "wrap", "scorer", "SPAN", None, None, None, None, None, None, {}),
            ("t1", "judge_llm", "wrap", "LLM", 0.05, None, None, None, None, None, {}),
        ]
        assert _task_metrics_by_trace(rows)["t1"].cost == pytest.approx(0.02)

    def test_no_scorer_llm_sums_all_task_cost(self):

        # A trivial code scorer (no LLM) — nothing to exclude; two task LLM calls sum.
        rows = [
            ("t1", "task", "root", "TASK", None, None, None, None, None, None, {}),
            ("t1", "llm_a", "task", "LLM", 0.003, None, None, None, None, None, {}),
            ("t1", "llm_b", "task", "LLM", 0.004, None, None, None, None, None, {}),
            ("t1", "scorer", "root", "SCORER", None, None, None, None, None, None, {}),
        ]
        assert _task_metrics_by_trace(rows)["t1"].cost == pytest.approx(0.007)

    def test_costless_trace_is_zero(self):

        rows = [
            ("t1", "root", "", "EVALUATION", None, None, None, None, None, None, {}),
            ("t1", "task", "root", "TASK", None, None, None, None, None, None, {}),
        ]
        assert _task_metrics_by_trace(rows)["t1"].cost == 0.0

    def test_multiple_traces_kept_separate(self):

        rows = [
            ("t1", "task1", "root1", "TASK", None, None, None, None, None, None, {}),
            ("t1", "llm1", "task1", "LLM", 0.01, None, None, None, None, None, {}),
            ("t2", "task2", "root2", "TASK", None, None, None, None, None, None, {}),
            ("t2", "llm2", "task2", "LLM", 0.02, None, None, None, None, None, {}),
            ("t2", "scorer2", "root2", "SCORER", None, None, None, None, None, None, {}),
            ("t2", "judge2", "scorer2", "LLM", 0.99, None, None, None, None, None, {}),
        ]
        assert _task_metrics_by_trace(rows)["t1"].cost == pytest.approx(0.01)
        assert _task_metrics_by_trace(rows)["t2"].cost == pytest.approx(0.02)


class FakeCursor:
    """Records every `execute()` call and answers `fetchall()` from a canned
    result, so a test can assert on exactly which statements were issued."""

    def __init__(self, fetchall_result):
        self._fetchall_result = fetchall_result
        self.executed: list[tuple[str, tuple]] = []

    def execute(self, sql, params=None):
        self.executed.append((sql, params))

    def fetchall(self):
        return self._fetchall_result

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


class FakeConnection:
    def __init__(self, cursor, rollback_raises=False):
        self._cursor = cursor
        self.committed = False
        self.closed = False
        self.rolled_back = False
        # A connection that has already died can raise from rollback() itself — the
        # error path must survive that and still evict the connection.
        self._rollback_raises = rollback_raises

    def cursor(self):
        return self._cursor

    def commit(self):
        self.committed = True

    def rollback(self):
        self.rolled_back = True
        if self._rollback_raises:
            raise Exception("connection already dead")

    def close(self):
        self.closed = True


class FakePool:
    """Stands in for the module-level ThreadedConnectionPool: hands out one connection
    and records how it was handed back — `returned` (putconn) and whether it was evicted
    (`close=True`, which the real pool discards instead of recycling)."""

    def __init__(self, conn):
        self._conn = conn
        self.returned = False
        self.closed_on_return = None

    def getconn(self):
        return self._conn

    def putconn(self, conn, close=False):
        assert conn is self._conn
        self.returned = True
        self.closed_on_return = close
        if close:
            conn.close()


class TestUpdateEvalResultCosts:
    """`_update_eval_result_costs` denormalizes derived cost onto `evaluation_results`.
    The write is UNCONDITIONAL — a cost-less trace is written via `NULLIF(..., 0)` (kept
    NULL, not 0) rather than skipped — and every examined row is stamped
    `cost_derived_at` so the backfill can tell derived-to-NULL from not-yet-derived."""

    def _patch_connect(self, monkeypatch, cursor):
        pool = FakePool(FakeConnection(cursor))
        monkeypatch.setattr("worker.ingest_tasks._get_pg_pool", lambda: pool)
        return pool

    def test_writes_every_eval_trace_and_nullifs_the_costless_one(self, monkeypatch):
        """The write is UNCONDITIONAL — a zero total is still written, as NULLIF.

        Skipping the write when the recomputed total is 0 would freeze a transient
        over-report permanently: under ``BatchSpanProcessor`` a scorer's LLM child can
        land in an earlier batch than the SCORER span that excludes it, so the total is
        briefly too high and only a later batch corrects it downward. See the rationale
        on ``_update_eval_result_costs``. ``NULLIF(%s, 0)`` is what keeps a genuinely
        cost-less trace's ``cost`` NULL rather than a misleading 0.
        """
        from worker.ingest_tasks import _update_eval_result_costs

        # Both traces are eval results (the scoping query returns both); only
        # "t-costed" has any non-scorer LLM cost, "t-zero" has none.
        cursor = FakeCursor(fetchall_result=[("t-costed",), ("t-zero",)])
        pool = self._patch_connect(monkeypatch, cursor)

        mock_ch = MagicMock()
        mock_ch.query.return_value = MagicMock(
            result_rows=[
                ("t-costed", "task", "root", "TASK", None, None, None, None, None, None, {}),
                (
                    "t-costed",
                    "llm",
                    "task",
                    "LLM",
                    0.02,
                    11,
                    7,
                    18,
                    None,
                    None,
                    {"cache_read_tokens": 0},
                ),
                ("t-zero", "task", "root", "TASK", None, None, None, None, None, None, {}),
            ]
        )

        _update_eval_result_costs("proj-1", {"t-costed", "t-zero"}, mock_ch)

        updates = [
            (sql, params) for sql, params in cursor.executed if sql.strip().startswith("UPDATE")
        ]
        # Two per-trace cost writes (NULLIF) ...
        cost_updates = [(sql, params) for sql, params in updates if "NULLIF" in sql]
        assert len(cost_updates) == 2
        # params: cost, prompt, completion, total, llm_calls, llm_duration_ms, project, trace
        by_trace = {params[-1]: (sql, params) for sql, params in cost_updates}
        assert set(by_trace) == {"t-costed", "t-zero"}
        for sql, _ in cost_updates:
            assert "evaluation_results" in sql
        assert by_trace["t-costed"][1] == (
            pytest.approx(0.02),
            11,
            7,
            18,
            1,
            0,
            "proj-1",
            "t-costed",
        )
        # No model call at all: every metric folds to 0 and NULLIF turns each into NULL.
        assert by_trace["t-zero"][1] == (pytest.approx(0.0), 0, 0, 0, 0, 0, "proj-1", "t-zero")
        # ... plus ONE derivation-attempted stamp covering every examined result row,
        # so the zero-cost trace settles instead of being re-swept by the backfill forever.
        marking = [(sql, params) for sql, params in updates if "cost_derived_at" in sql]
        assert len(marking) == 1
        # The same stamp sets the metrics' own marker, which a pre-metrics worker never
        # sets — that is what lets the backfill find the rows such a worker handled.
        assert "metrics_derived_at = now()" in marking[0][0]
        _, mark_params = marking[0]
        assert mark_params[0] == "proj-1"
        assert set(mark_params[1]) == {"t-costed", "t-zero"}
        assert pool._conn.committed is True
        # A clean run recycles the connection (putconn without close), never evicts it.
        assert pool.returned is True
        assert pool.closed_on_return is False
        assert pool._conn.closed is False

    def test_no_eval_trace_ids_skips_clickhouse_and_updates(self, monkeypatch):
        """The scoping query (trace_id must belong to `evaluation_results`) returning
        nothing means the batch had no eval traces at all — bail before ever calling
        ClickHouse or issuing an UPDATE."""
        from worker.ingest_tasks import _update_eval_result_costs

        cursor = FakeCursor(fetchall_result=[])
        self._patch_connect(monkeypatch, cursor)
        mock_ch = MagicMock()

        _update_eval_result_costs("proj-1", {"t-not-an-eval"}, mock_ch)

        mock_ch.query.assert_not_called()
        assert not any(sql.strip().startswith("UPDATE") for sql, _ in cursor.executed)

    def test_broken_connection_is_evicted_not_recycled(self, monkeypatch):
        """When the work fails AND rollback() itself throws (a connection that has already
        died), the error is swallowed and the poisoned connection is CLOSED on the way back
        — never recycled into the pool for the next borrower to trip over."""
        from worker.ingest_tasks import _update_eval_result_costs

        cursor = FakeCursor(fetchall_result=[("t1",)])
        conn = FakeConnection(cursor, rollback_raises=True)
        pool = FakePool(conn)
        monkeypatch.setattr("worker.ingest_tasks._get_pg_pool", lambda: pool)

        # Blow up mid-work (after the scoping query) so the except path runs.
        mock_ch = MagicMock()
        mock_ch.query.side_effect = Exception("clickhouse down")

        # A throwing rollback() must not escape this call.
        _update_eval_result_costs("proj-1", {"t1"}, mock_ch)

        assert conn.rolled_back is True  # rollback was attempted (and it raised)...
        assert pool.returned is True  # ... yet the connection was still handed back ...
        assert pool.closed_on_return is True  # ... and evicted, not recycled.
        assert conn.closed is True

    def test_backfill_reconciles_null_cost_results_grouped_by_project(self, monkeypatch):
        """The periodic sweep re-derives cost for recent null-cost results grouped by
        project — catching a result row that committed after its spans were processed and
        so was never revisited by span-ingest."""
        from worker import ingest_tasks

        cursor = FakeCursor(fetchall_result=[("p1", "t1"), ("p1", "t2"), ("p2", "t3")])
        self._patch_connect(monkeypatch, cursor)

        calls: list = []
        monkeypatch.setattr(
            ingest_tasks,
            "_update_eval_result_costs",
            lambda project_id, trace_ids, ch: calls.append((project_id, set(trace_ids))),
        )
        monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: MagicMock())

        out = ingest_tasks.backfill_eval_result_costs(batch_size=10)

        assert out == {"projects": 2, "traces": 3}
        assert dict(calls) == {"p1": {"t1", "t2"}, "p2": {"t3"}}
        select_sql = next(sql for sql, _ in cursor.executed if sql.strip().startswith("SELECT"))
        # Candidates are NOT-YET-DERIVED (cost_derived_at IS NULL), not cost IS NULL —
        # so an already-derived zero-cost row can't be re-swept forever.
        assert "cost_derived_at IS NULL" in select_sql
        assert "cost IS NULL" not in select_sql
        # Bounded window + newest-first ordering: converges, and no late row is starved.
        assert "create_time >" in select_sql
        assert "ORDER BY create_time DESC" in select_sql

    def test_backfill_also_derives_metrics_for_results_of_any_age(self, monkeypatch):
        """Results that predate the LLM metrics, or that a pre-metrics worker stamped
        `cost_derived_at` on during a deploy, are found by `metrics_derived_at IS NULL` —
        a selection with no time window, so none can age out before it is derived."""
        from worker import ingest_tasks

        class TwoQueryCursor(FakeCursor):
            def fetchall(self):
                sql = self.executed[-1][0]
                if "metrics_derived_at IS NULL" in sql:
                    return [("p1", "t-old"), ("p1", "t1")]
                return [("p1", "t1")]

        cursor = TwoQueryCursor(fetchall_result=None)
        self._patch_connect(monkeypatch, cursor)
        calls: list = []
        monkeypatch.setattr(
            ingest_tasks,
            "_update_eval_result_costs",
            lambda project_id, trace_ids, ch: calls.append((project_id, set(trace_ids))),
        )
        monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: MagicMock())

        out = ingest_tasks.backfill_eval_result_costs(batch_size=10)

        # A trace both selections return is derived once.
        assert out == {"projects": 1, "traces": 2}
        assert calls == [("p1", {"t1", "t-old"})]
        selects = [(sql, p) for sql, p in cursor.executed if sql.strip().startswith("SELECT")]
        assert len(selects) == 2
        metrics_sql, metrics_params = selects[1]
        assert "metrics_derived_at IS NULL" in metrics_sql
        assert "trace_id IS NOT NULL" in metrics_sql
        assert "create_time >" not in metrics_sql
        assert "ORDER BY create_time DESC" in metrics_sql
        assert metrics_params == (10,)

    def test_backfill_no_null_cost_results_is_a_noop(self, monkeypatch):
        from worker import ingest_tasks

        self._patch_connect(monkeypatch, FakeCursor(fetchall_result=[]))
        called: list = []
        monkeypatch.setattr(
            ingest_tasks, "_update_eval_result_costs", lambda *a, **k: called.append(1)
        )

        assert ingest_tasks.backfill_eval_result_costs() == {"projects": 0, "traces": 0}
        assert called == []
