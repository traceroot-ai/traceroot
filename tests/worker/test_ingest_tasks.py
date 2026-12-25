"""Unit tests for Celery task logic with mocked S3 + ClickHouse."""

import copy
import json
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock

import pytest
import sqlglot
import sqlglot.expressions as exp
from sqlglot.executor import execute

from shared.config import AttachmentSettings, settings
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.attachment_extraction import TRUNCATION_MARKER
from worker.ingest_tasks import _eval_metrics_by_trace, process_s3_traces

TRACE_HEX = "aa" * 16
SPAN_HEX = "bb" * 8

SCORER_BACKFILL_INDEX = (
    Path(__file__).resolve().parents[2]
    / "frontend/packages/core/prisma/migrations"
    / "20261127020000_eval_result_scorer_backfill_index/migration.sql"
)
RECHECK_INDEX = (
    Path(__file__).resolve().parents[2]
    / "frontend/packages/core/prisma/migrations"
    / "20261225000001_eval_result_recheck_index/migration.sql"
)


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
    """`_eval_metrics_by_trace` scopes the task's derived eval cost to the CANDIDATE TASK,
    excluding the scorer subtree (an llm_judge or a code scorer that calls an LLM shares the
    trace). Rows are the 10-column span projection; only the task's `cost` is asserted here
    (the token, latency and scorer halves of the same fold are covered in
    test_eval_result_cost.py)."""

    def test_excludes_scorer_llm_cost(self):
        rows = [
            ("t1", "root", "", "EVALUATION", None, None, None, None, None, None, {}, None),
            ("t1", "task", "root", "TASK", None, None, None, None, None, None, {}, None),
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
                None,
            ),  # candidate cost
            ("t1", "scorer", "root", "SCORER", None, None, None, None, None, None, {}, None),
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
                None,
            ),  # judge cost — excluded
        ]
        assert _eval_metrics_by_trace(rows)["t1"].task.cost == pytest.approx(0.010)

    def test_excludes_deeply_nested_scorer_descendants(self):

        # Scorer -> wrapper span -> LLM: the whole subtree is excluded, not just direct children.
        rows = [
            ("t1", "task", "root", "TASK", None, None, None, None, None, None, {}, None),
            ("t1", "task_llm", "task", "LLM", 0.02, None, None, None, None, None, {}, None),
            ("t1", "scorer", "root", "SCORER", None, None, None, None, None, None, {}, None),
            ("t1", "wrap", "scorer", "SPAN", None, None, None, None, None, None, {}, None),
            ("t1", "judge_llm", "wrap", "LLM", 0.05, None, None, None, None, None, {}, None),
        ]
        assert _eval_metrics_by_trace(rows)["t1"].task.cost == pytest.approx(0.02)

    def test_no_scorer_llm_sums_all_task_cost(self):

        # A trivial code scorer (no LLM) — nothing to exclude; two task LLM calls sum.
        rows = [
            ("t1", "task", "root", "TASK", None, None, None, None, None, None, {}, None),
            ("t1", "llm_a", "task", "LLM", 0.003, None, None, None, None, None, {}, None),
            ("t1", "llm_b", "task", "LLM", 0.004, None, None, None, None, None, {}, None),
            ("t1", "scorer", "root", "SCORER", None, None, None, None, None, None, {}, None),
        ]
        assert _eval_metrics_by_trace(rows)["t1"].task.cost == pytest.approx(0.007)

    def test_costless_trace_is_zero(self):

        rows = [
            ("t1", "root", "", "EVALUATION", None, None, None, None, None, None, {}, None),
            ("t1", "task", "root", "TASK", None, None, None, None, None, None, {}, None),
        ]
        assert _eval_metrics_by_trace(rows)["t1"].task.cost == 0.0

    def test_multiple_traces_kept_separate(self):

        rows = [
            ("t1", "task1", "root1", "TASK", None, None, None, None, None, None, {}, None),
            ("t1", "llm1", "task1", "LLM", 0.01, None, None, None, None, None, {}, None),
            ("t2", "task2", "root2", "TASK", None, None, None, None, None, None, {}, None),
            ("t2", "llm2", "task2", "LLM", 0.02, None, None, None, None, None, {}, None),
            ("t2", "scorer2", "root2", "SCORER", None, None, None, None, None, None, {}, None),
            ("t2", "judge2", "scorer2", "LLM", 0.99, None, None, None, None, None, {}, None),
        ]
        assert _eval_metrics_by_trace(rows)["t1"].task.cost == pytest.approx(0.01)
        assert _eval_metrics_by_trace(rows)["t2"].task.cost == pytest.approx(0.02)


def _where(sql: str) -> str:
    """The text of the WHERE of ``sql``, up to its ORDER BY."""
    return sql.split("WHERE", 1)[1].split("ORDER BY", 1)[0]


def _null_checks(sql: str) -> dict[str, bool]:
    """``{column: must be NULL}`` for each ``column IS [NOT] NULL`` in the WHERE of ``sql``."""
    return {
        column: not negated for column, negated in re.findall(r"(\w+) IS (NOT )?NULL", _where(sql))
    }


def _selects(sql: str, row: dict) -> bool:
    """Whether the WHERE of ``sql`` selects ``row`` (column -> value).

    sqlglot evaluates the real predicate with SQL's NULL logic, so a NULL marker compares
    as unknown, never as different. Its ``now()`` is the local clock, without a zone.
    """
    query = f"SELECT trace_id FROM evaluation_results WHERE {_where(sql)}"
    return bool(execute(query, read="postgres", tables={"evaluation_results": [row]}).rows)


def _unquoted(expression: exp.Expression) -> exp.Expression:
    """``expression`` with every identifier unquoted, as Postgres reads a lower-case one."""
    return expression.transform(
        lambda node: exp.to_identifier(node.name) if isinstance(node, exp.Identifier) else node
    )


def _is_recheck(sql: str) -> bool:
    """Whether ``sql`` is the backfill's selection of recently derived results."""
    return sql.startswith("SELECT id, project_id, trace_id, derived_span_count")


class FakeCursor:
    """Records every `execute()` call and answers `fetchall()` from a canned
    result, so a test can assert on exactly which statements were issued.

    The backfill's recheck of recently derived results reads `recheck_result` instead,
    rows of ``(id, project_id, trace_id, derived_span_count, cost_derived_at)``."""

    def __init__(self, fetchall_result, recheck_result=()):
        self._fetchall_result = fetchall_result
        self._recheck_result = list(recheck_result)
        self.executed: list[tuple[str, tuple]] = []

    def execute(self, sql, params=None):
        self.executed.append((sql, params))

    def fetchall(self):
        if _is_recheck(self.executed[-1][0]):
            return self._recheck_result
        return self._fetchall_result

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


class OneResultRow(FakeCursor):
    """A cursor over one ``evaluation_results`` row that applies the UPDATEs a worker issues.

    ``now`` stands in for ``now()``. Postgres gives every statement in a transaction the
    time the transaction started, so a test sets it once per worker. The derivation's
    scoping query returns the row's trace, and a backfill selection returns the row when
    its WHERE selects it.
    """

    def __init__(self, **row):
        super().__init__(fetchall_result=None)
        self.row = row
        self.now = None

    def execute(self, sql, params=None):
        super().execute(sql, params)
        if not sql.startswith("UPDATE"):
            return
        assignments = sql.split(" SET ", 1)[1].split(" WHERE ", 1)[0]
        values = iter(params)
        for column, expr in re.findall(r"(\w+) = (NULLIF\(%s, 0\)|%s|now\(\))", assignments):
            if expr == "now()":
                self.row[column] = self.now
                continue
            value = next(values)
            self.row[column] = None if expr.startswith("NULLIF") and value == 0 else value

    def fetchall(self):
        sql = self.executed[-1][0]
        if "SELECT DISTINCT trace_id" in sql:
            return [(self.row["trace_id"],)]
        if not _selects(sql, self.row):
            return []
        if _is_recheck(sql):
            row = self.row
            count = row.get("derived_span_count")
            return [("r1", row["project_id"], row["trace_id"], count, row["cost_derived_at"])]
        return [(self.row["project_id"], self.row["trace_id"])]


# A worker without the scorer split, rewriting the result of one nested model call: its fold
# bills both spans of the call, $0.10 each. Its statements, verbatim, with the values its
# fold reaches.
PRE_SPLIT_WRITES = [
    (
        "UPDATE evaluation_results SET cost = NULLIF(%s, 0),"
        " prompt_tokens = NULLIF(%s, 0), completion_tokens = NULLIF(%s, 0),"
        " total_tokens = NULLIF(%s, 0), llm_calls = NULLIF(%s, 0),"
        " llm_duration_ms = NULLIF(%s, 0), update_time = now()"
        " WHERE project_id = %s AND trace_id = %s",
        (0.2, 11, 7, 18, 1, 0, "proj-1", "t"),
    ),
    (
        "UPDATE evaluation_results SET cost_derived_at = now(),"
        " metrics_derived_at = now()"
        " WHERE project_id = %s AND trace_id = ANY(%s)",
        ("proj-1", ["t"]),
    ),
]

# The same for a worker without the LLM metrics, which writes and stamps cost alone.
PRE_METRICS_WRITES = [
    (
        "UPDATE evaluation_results SET cost = NULLIF(%s, 0), update_time = now()"
        " WHERE project_id = %s AND trace_id = %s",
        (0.2, "proj-1", "t"),
    ),
    (
        "UPDATE evaluation_results SET cost_derived_at = now()"
        " WHERE project_id = %s AND trace_id = ANY(%s)",
        ("proj-1", ["t"]),
    ),
]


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
                ("t-costed", "task", "root", "TASK", None, None, None, None, None, None, {}, None),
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
                    None,
                ),
                ("t-zero", "task", "root", "TASK", None, None, None, None, None, None, {}, None),
            ]
        )

        _update_eval_result_costs("proj-1", {"t-costed", "t-zero"}, mock_ch)

        updates = [
            (sql, params) for sql, params in cursor.executed if sql.strip().startswith("UPDATE")
        ]
        # Two per-trace cost writes (NULLIF) ...
        cost_updates = [(sql, params) for sql, params in updates if "NULLIF" in sql]
        assert len(cost_updates) == 2
        # params: cost, prompt, completion, total, llm_calls, llm_duration_ms,
        # priced_llm_calls, scorer_cost, scorer_llm_calls, scorer_priced_llm_calls,
        # project, trace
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
            1,
            None,
            0,
            0,
            2,  # derived_span_count: the distinct spans the metrics were taken over
            "proj-1",
            "t-costed",
        )
        # No model call at all: every task metric folds to 0 and NULLIF turns each into
        # NULL. The counts are written as real zeros, and no scorer call was priced, so
        # scorer_cost is NULL.
        assert by_trace["t-zero"][1] == (
            pytest.approx(0.0),
            0,
            0,
            0,
            0,
            0,
            0,
            None,
            0,
            0,
            1,
            "proj-1",
            "t-zero",
        )
        # ... plus ONE derivation-attempted stamp covering every examined result row,
        # so the zero-cost trace settles instead of being re-swept by the backfill forever.
        marking = [(sql, params) for sql, params in updates if "cost_derived_at" in sql]
        assert len(marking) == 1
        # The same stamp sets the scorer columns' own marker, which an older worker never
        # sets — that is what lets the backfill find the rows such a worker handled.
        assert "scorer_metrics_derived_at = now()" in marking[0][0]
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

    def test_backfill_also_derives_every_result_the_scorer_split_has_not_seen(self, monkeypatch):
        """Results that a worker without the scorer split stamped during a deploy are found
        by `scorer_metrics_derived_at IS NULL` — a selection with no time window, so none can
        age out before it is derived."""
        from worker import ingest_tasks

        class TwoQueryCursor(FakeCursor):
            def fetchall(self):
                sql = self.executed[-1][0]
                if _is_recheck(sql):
                    return []
                if "scorer_metrics_derived_at IS NULL" in sql:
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
        selects = [
            (sql, p)
            for sql, p in cursor.executed
            if sql.strip().startswith("SELECT") and not _is_recheck(sql)
        ]
        assert len(selects) == 2
        scorer_sql, scorer_params = selects[1]
        assert _null_checks(scorer_sql) == {"scorer_metrics_derived_at": True, "trace_id": False}
        assert "create_time >" not in scorer_sql
        assert "ORDER BY create_time DESC" in scorer_sql
        assert scorer_params == (10,)

    def test_backfill_selects_a_row_a_worker_without_the_scorer_split_stamped(self, monkeypatch):
        """Such a worker stamps `cost_derived_at` and `metrics_derived_at` but never the
        scorer marker, whichever order the services deploy in. Each selection's WHERE is
        evaluated against the row, so a selection keyed on another marker misses it."""
        from worker import ingest_tasks

        cursor = FakeCursor(fetchall_result=[])
        self._patch_connect(monkeypatch, cursor)
        ingest_tasks.backfill_eval_result_costs(batch_size=10)
        # The selections of rows to derive for the first time or again. The recheck of
        # recently derived rows is tested on its own.
        selects = [
            sql
            for sql, _ in cursor.executed
            if sql.strip().startswith("SELECT") and not _is_recheck(sql)
        ]

        stamped = datetime(2026, 11, 27, tzinfo=UTC)
        derived = {
            "trace_id": "t",
            # Recent by the clock the cost selection's window reads.
            "create_time": datetime.now(),
            "cost_derived_at": stamped,
            "metrics_derived_at": stamped,
            "scorer_metrics_derived_at": stamped,
        }
        old_worker = {**derived, "scorer_metrics_derived_at": None}
        no_trace = dict.fromkeys(derived)

        assert any(_selects(sql, old_worker) for sql in selects)
        assert not any(_selects(sql, derived) for sql in selects)
        assert not any(_selects(sql, no_trace) for sql in selects)

    def test_backfill_leaves_a_result_from_before_the_scorer_split_alone(self, monkeypatch):
        """The split's migration marks every existing row 1970-01-01, so deploying the split
        doesn't rewrite the cost of a finished run. The cost sweep still derives a recent one
        whose cost was never worked out, and late spans still derive one from ingest."""
        from worker import ingest_tasks

        ch = MagicMock()
        ch.query.return_value.result_rows = [
            (
                "t",
                "wrapper",
                None,
                "LLM",
                0.1,
                11,
                7,
                18,
                None,
                None,
                {"cache_read_tokens": 0},
                None,
            ),
            (
                "t",
                "provider",
                "wrapper",
                "LLM",
                0.1,
                11,
                7,
                18,
                None,
                None,
                {"cache_read_tokens": 0},
                None,
            ),
        ]
        monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: ch)
        finished = {
            "project_id": "proj-1",
            "trace_id": "t",
            "create_time": datetime.now(),
            "cost": 0.2,
            "cost_derived_at": datetime(2026, 11, 26),
            "metrics_derived_at": None,
            "scorer_metrics_derived_at": datetime(1970, 1, 1),
        }
        table = OneResultRow(**finished)
        table.now = datetime(2026, 12, 1)
        self._patch_connect(monkeypatch, table)
        assert ingest_tasks.backfill_eval_result_costs(batch_size=10)["traces"] == 0
        # An older worker still running rewrites it from a late batch: still left alone.
        for sql, params in PRE_SPLIT_WRITES:
            table.execute(sql, params)
        assert ingest_tasks.backfill_eval_result_costs(batch_size=10)["traces"] == 0
        assert (table.row["cost"], table.row["scorer_metrics_derived_at"]) == (
            0.2,
            datetime(1970, 1, 1),
        )

        never_derived = OneResultRow(**{**finished, "cost": None, "cost_derived_at": None})
        never_derived.now = table.now
        self._patch_connect(monkeypatch, never_derived)
        assert ingest_tasks.backfill_eval_result_costs(batch_size=10)["traces"] == 1

        self._patch_connect(monkeypatch, table)
        ingest_tasks._update_eval_result_costs("proj-1", {"t"}, ch)
        for derived in (never_derived, table):
            assert derived.row["cost"] == pytest.approx(0.1)
            assert derived.row["scorer_metrics_derived_at"] == table.now

    @pytest.mark.parametrize(
        "older_writes", [PRE_SPLIT_WRITES, PRE_METRICS_WRITES], ids=["pre-split", "pre-metrics"]
    )
    @pytest.mark.parametrize("older_start", [-1, 1], ids=["started-before", "started-after"])
    def test_backfill_restores_a_row_an_older_worker_rewrote_after_the_split(
        self, monkeypatch, older_writes, older_start
    ):
        """A derivation with the split, then a rewrite by an older worker during a deploy.

        The older worker leaves the scorer marker set and stamps its own markers with its
        transaction's start time, which can be earlier than the derivation's even though
        it wrote last. The backfill must still select the row, and deriving it again must
        restore every column the first derivation wrote."""
        from worker import ingest_tasks

        ch = MagicMock()
        ch.query.return_value.result_rows = [
            ("t", "root", None, "EVALUATION", None, None, None, None, None, None, {}, None),
            # One model call seen by two instrumentors, so it is counted once, at $0.10.
            (
                "t",
                "wrapper",
                "root",
                "LLM",
                0.1,
                11,
                7,
                18,
                None,
                None,
                {"cache_read_tokens": 0},
                None,
            ),
            (
                "t",
                "provider",
                "wrapper",
                "LLM",
                0.1,
                11,
                7,
                18,
                None,
                None,
                {"cache_read_tokens": 0},
                None,
            ),
            ("t", "scorer", "root", "SCORER", None, None, None, None, None, None, {}, None),
            (
                "t",
                "judge",
                "scorer",
                "LLM",
                0.01,
                5,
                2,
                7,
                None,
                None,
                {"cache_read_tokens": 0},
                None,
            ),
        ]
        monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: ch)
        table = OneResultRow(project_id="proj-1", trace_id="t", create_time=datetime.now())
        self._patch_connect(monkeypatch, table)
        markers = ("cost_derived_at", "metrics_derived_at", "scorer_metrics_derived_at")

        derived_at = datetime(2026, 11, 30, 12, 0, 0)
        table.now = derived_at
        ingest_tasks._update_eval_result_costs("proj-1", {"t"}, ch)
        derived = dict(table.row)
        assert derived["cost"] == pytest.approx(0.1)
        assert derived["scorer_cost"] == pytest.approx(0.01)
        assert all(derived[m] == derived_at for m in markers)
        assert ingest_tasks.backfill_eval_result_costs(batch_size=10)["traces"] == 0

        table.now = derived_at + timedelta(seconds=older_start)
        for sql, params in older_writes:
            table.execute(sql, params)
        assert table.row["cost"] == pytest.approx(0.2)
        assert table.row["scorer_metrics_derived_at"] == derived_at

        rederived_at = derived_at + timedelta(minutes=10)
        table.now = rederived_at
        assert ingest_tasks.backfill_eval_result_costs(batch_size=10) == {
            "projects": 1,
            "traces": 1,
        }
        assert table.row == {
            **derived,
            **dict.fromkeys(markers, rederived_at),
            "update_time": rederived_at,
        }
        assert ingest_tasks.backfill_eval_result_costs(batch_size=10)["traces"] == 0

    def test_the_scorer_selection_is_its_partial_index_predicate(self, monkeypatch):
        """Postgres uses a partial index only when it can prove the query's WHERE implies
        the index predicate, and keeping the two identical guarantees the proof. The index
        is built CONCURRENTLY, which Postgres refuses inside a transaction, and Prisma runs
        a migration file of several statements as one transaction, so the file holds that
        statement alone."""
        from worker import ingest_tasks

        cursor = FakeCursor(fetchall_result=[])
        self._patch_connect(monkeypatch, cursor)
        ingest_tasks.backfill_eval_result_costs(batch_size=10)
        scorer_sql = [sql for sql, _ in cursor.executed if sql.strip().startswith("SELECT")][1]

        statements = [s for s in sqlglot.parse(SCORER_BACKFILL_INDEX.read_text(), "postgres") if s]
        assert len(statements) == 1
        index = statements[0]
        assert isinstance(index, exp.Create)
        assert index.args["concurrently"] is True
        predicate = index.this.args["params"].args["where"].this
        where = sqlglot.parse_one(f"SELECT 1 WHERE {_where(scorer_sql)}", read="postgres")
        assert _unquoted(predicate) == _unquoted(where.args["where"].this)

    def _recheck(self, monkeypatch, derived, spans_now, underived=(), batch_size=10):
        """Run the backfill with recently `derived` rows ``(project, trace, count read)`` and
        ClickHouse holding `spans_now[project][trace]` distinct spans (or raising it)."""
        from worker import ingest_tasks

        when = datetime(2026, 12, 24, 12, 0)
        recheck = [(f"r{i}", p, t, n, when) for i, (p, t, n) in enumerate(derived)]
        cursor = FakeCursor(fetchall_result=list(underived), recheck_result=recheck)
        self._patch_connect(monkeypatch, cursor)
        calls: list = []
        monkeypatch.setattr(
            ingest_tasks,
            "_update_eval_result_costs",
            lambda project_id, trace_ids, ch: calls.append((project_id, set(trace_ids))),
        )
        ch = MagicMock()

        def query(sql, parameters):
            if isinstance(spans_now, Exception):
                raise spans_now
            counts = spans_now.get(parameters["pid"], {})
            return MagicMock(result_rows=[(t, counts[t]) for t in parameters["ids"] if t in counts])

        ch.query.side_effect = query
        monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: ch)
        out = ingest_tasks.backfill_eval_result_costs(batch_size=batch_size)
        return out, dict(calls), cursor, ch

    def test_backfill_rederives_only_a_trace_that_gained_spans(self, monkeypatch):
        """A batch of LLM spans processed after the TASK batch carries no eval-kind span,
        so ingest never re-derives for it. The backfill must, and only for that trace."""
        out, calls, cursor, ch = self._recheck(
            monkeypatch,
            derived=[("p1", "t-stale", 2), ("p1", "t-settled", 3), ("p2", "t-other", 1)],
            spans_now={"p1": {"t-stale": 3, "t-settled": 3}, "p2": {"t-other": 1}},
        )
        assert calls == {"p1": {"t-stale"}}
        assert out == {"projects": 1, "traces": 1}
        # One ClickHouse read per project, scoped by project_id (the sort-key prefix).
        assert {c.kwargs["parameters"]["pid"] for c in ch.query.call_args_list} == {"p1", "p2"}
        assert all("uniqExact(span_id)" in c.args[0] for c in ch.query.call_args_list)
        (recheck_sql, recheck_params) = next(e for e in cursor.executed if _is_recheck(e[0]))
        assert "cost_derived_at > now() - interval '1 hour'" in recheck_sql
        assert "ORDER BY cost_derived_at DESC, id DESC" in recheck_sql
        assert recheck_params == (10,)

    def test_backfill_takes_the_lowest_count_of_a_traces_results(self, monkeypatch):
        """A trace with several results is re-derived if any of them read fewer spans."""
        _, calls, _, _ = self._recheck(
            monkeypatch,
            derived=[("p1", "t1", 3), ("p1", "t1", 2)],
            spans_now={"p1": {"t1": 3}},
        )
        assert calls == {"p1": {"t1"}}

    def test_backfill_treats_a_count_from_before_the_column_as_zero(self, monkeypatch):
        """A row derived before `derived_span_count` existed reads NULL, so a trace with any
        spans is re-derived once and then settles."""
        _, calls, _, _ = self._recheck(
            monkeypatch,
            derived=[("p1", "t1", None), ("p1", "t-empty", None)],
            spans_now={"p1": {"t1": 4}},
        )
        assert calls == {"p1": {"t1"}}

    def test_backfill_merges_underived_and_stale_traces_of_a_project(self, monkeypatch):
        out, calls, _, _ = self._recheck(
            monkeypatch,
            underived=[("p1", "t-new")],
            derived=[("p1", "t-stale", 1)],
            spans_now={"p1": {"t-stale": 2}},
        )
        assert calls == {"p1": {"t-new", "t-stale"}}
        assert out == {"projects": 1, "traces": 2}

    def test_backfill_recheck_failure_still_derives_underived_rows(self, monkeypatch):
        """ClickHouse failing on the recheck must not cost the not-yet-derived rows."""
        out, calls, _, _ = self._recheck(
            monkeypatch,
            underived=[("p1", "t1")],
            derived=[("p2", "t2", 0)],
            spans_now=RuntimeError("clickhouse down"),
        )
        assert calls == {"p1": {"t1"}}
        assert out == {"projects": 1, "traces": 1}

    def test_the_recheck_pages_past_the_newest_batch(self, monkeypatch):
        """Only checking the newest `batch_size` derived results would let older ones age
        out of the window unchecked under load, so a full page asks for the next one,
        after the last row it read."""
        from worker import ingest_tasks

        when = [datetime(2026, 12, 24, 12, 0, s) for s in range(5, 0, -1)]
        rows = [(f"r{i}", "p1", f"t{i}", 1, when[i]) for i in range(5)]
        pages = [rows[0:2], rows[2:4], rows[4:5]]

        class PagedCursor(FakeCursor):
            def fetchall(self):
                return pages.pop(0) if _is_recheck(self.executed[-1][0]) else []

        cursor = PagedCursor(fetchall_result=[])
        self._patch_connect(monkeypatch, cursor)
        ch = MagicMock()
        ch.query.return_value.result_rows = [("t4", 2)]
        monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: ch)
        calls: list = []
        monkeypatch.setattr(
            ingest_tasks,
            "_update_eval_result_costs",
            lambda project_id, trace_ids, ch: calls.append((project_id, set(trace_ids))),
        )

        ingest_tasks.backfill_eval_result_costs(batch_size=2)

        rechecks = [(sql, params) for sql, params in cursor.executed if _is_recheck(sql)]
        assert len(rechecks) == 3
        assert "(cost_derived_at, id) <" not in rechecks[0][0]
        assert rechecks[1][1] == (when[1], "r1", 2)
        assert rechecks[2][1] == (when[3], "r3", 2)
        # The oldest trace, on the last page, is the one that gained a span.
        assert calls == [("p1", {"t4"})]
        # ClickHouse is read in chunks of batch_size ids.
        assert [len(c.kwargs["parameters"]["ids"]) for c in ch.query.call_args_list] == [2, 2, 1]

    def test_the_recheck_stops_after_its_page_limit(self, monkeypatch, caplog):
        from worker import ingest_tasks

        monkeypatch.setattr(ingest_tasks, "_RECHECK_MAX_PAGES", 2)
        when = datetime(2026, 12, 24, 12, 0)

        class FullPages(FakeCursor):
            def fetchall(self):
                if not _is_recheck(self.executed[-1][0]):
                    return []
                n = len(self.executed)
                return [(f"r{n}", "p1", f"t{n}", 1, when)]

        cursor = FullPages(fetchall_result=[])
        self._patch_connect(monkeypatch, cursor)
        ch = MagicMock()
        ch.query.return_value.result_rows = []
        monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: ch)

        with caplog.at_level("WARNING", logger="worker.ingest_tasks"):
            ingest_tasks.backfill_eval_result_costs(batch_size=1)

        assert sum(_is_recheck(sql) for sql, _ in cursor.executed) == 2
        assert "rechecked the newest" in caplog.text

    def test_the_recheck_index_is_built_concurrently_on_its_order(self, monkeypatch):
        """The recheck reads newest first on (cost_derived_at, id), so the index carries
        both, and is partial on what the recheck's WHERE implies. Built CONCURRENTLY, the
        file must hold that statement alone (see the scorer index test above)."""
        from worker import ingest_tasks

        cursor = FakeCursor(fetchall_result=[])
        self._patch_connect(monkeypatch, cursor)
        ingest_tasks.backfill_eval_result_costs(batch_size=10)
        recheck_sql = next(sql for sql, _ in cursor.executed if _is_recheck(sql))

        statements = [s for s in sqlglot.parse(RECHECK_INDEX.read_text(), "postgres") if s]
        assert len(statements) == 1
        index = statements[0]
        assert isinstance(index, exp.Create)
        assert index.args["concurrently"] is True
        columns = [c.name for c in index.this.args["params"].args["columns"]]
        assert columns == ["cost_derived_at", "id"]
        assert "ORDER BY cost_derived_at DESC, id DESC" in recheck_sql
        predicate = _unquoted(index.this.args["params"].args["where"].this).sql("postgres")
        assert predicate == "NOT cost_derived_at IS NULL AND NOT trace_id IS NULL"
        assert "cost_derived_at >" in _where(recheck_sql)
        assert "trace_id IS NOT NULL" in _where(recheck_sql)

    def test_backfill_no_null_cost_results_is_a_noop(self, monkeypatch):
        from worker import ingest_tasks

        self._patch_connect(monkeypatch, FakeCursor(fetchall_result=[]))
        called: list = []
        monkeypatch.setattr(
            ingest_tasks, "_update_eval_result_costs", lambda *a, **k: called.append(1)
        )

        assert ingest_tasks.backfill_eval_result_costs() == {"projects": 0, "traces": 0}
        assert called == []
