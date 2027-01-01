"""Public OTLP -> S3 -> Redis/Celery -> ClickHouse -> public read contract.

Requires an isolated, migrated dev stack, REST, and the key-resolution stub used
by the agent-trace-contract CI job. No other Celery worker may consume this
stack's queue: the test starts its own worker after checking the staged batch.
Opt in with TRACEROOT_INGEST_E2E=1 and the TRACEROOT_E2E_* credentials used by
test_agent_trace_contract.py. S3, Redis and ClickHouse use the backend settings.
The Next.js authentication implementation and worker-crash recovery are outside
this contract. Worker activity reports are disabled; no model calls are made.
"""

import base64
import gzip
import json
import os
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

import httpx
import pytest
import redis

pytestmark = pytest.mark.skipif(
    os.getenv("TRACEROOT_INGEST_E2E") != "1", reason="needs an isolated ingestion stack"
)


def _wait_for(check, description, worker=None):
    deadline = time.monotonic() + 60
    while True:
        if worker is not None:
            assert worker.poll() is None, "ingest worker exited; see its log"
        result = check()
        if result:
            return result
        if time.monotonic() >= deadline:
            pytest.fail(f"Timed out waiting for {description}; see REST and worker logs")
        time.sleep(0.2)


@contextmanager
def _worker(log_path):
    # Explicitly empty, rather than absent: load_dotenv must not restore a local
    # secret and enable first-trace/activity reports to a real control plane.
    env = {**os.environ, "INTERNAL_API_SECRET": ""}
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2] / "backend")
    with log_path.open("w", encoding="utf-8") as log:
        worker = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "celery",
                "-A",
                "worker.celery_app",
                "worker",
                "--pool=solo",
                "--concurrency=1",
                "--without-gossip",
                "--without-mingle",
                "--without-heartbeat",
                "--loglevel=INFO",
            ],
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            yield worker
        finally:
            if worker.poll() is None and os.name == "nt":
                # The Windows venv launcher starts a child Python process;
                # terminating only the launcher leaves a queue consumer behind.
                subprocess.run(
                    ["taskkill", "/PID", str(worker.pid), "/T", "/F"],
                    check=False,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                )
            elif worker.poll() is None:
                worker.terminate()
            try:
                worker.wait(timeout=10)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait(timeout=10)


def _otlp_body():
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

    request = ExportTraceServiceRequest()
    scope = request.resource_spans.add().scope_spans.add()
    trace_id = uuid.uuid4().bytes
    root_id = uuid.uuid4().bytes[:8]
    child_id = uuid.uuid4().bytes[:8]
    start = time.time_ns()
    for span_id, parent_id, name in (
        (root_id, b"", "public-ingest-root"),
        (child_id, root_id, "public-ingest-child"),
    ):
        span = scope.spans.add()
        span.trace_id = trace_id
        span.span_id = span_id
        span.parent_span_id = parent_id
        span.name = name
        span.start_time_unix_nano = start
        span.end_time_unix_nano = start + 1_000_000
        span.status.code = 1  # STATUS_CODE_OK; no provider or model required.
        for key, value in (("input.value", "contract input"), ("output.value", "contract output")):
            attr = span.attributes.add()
            attr.key = key
            attr.value.string_value = value
    return request.SerializeToString(), trace_id.hex(), root_id.hex(), child_id.hex()


def _queued_tasks(broker):
    # Read only: do not pop the message or invoke the task directly. The worker
    # must get the exact task the public endpoint sent over the real broker.
    tasks = {}
    for raw in broker.lrange("celery", 0, -1):
        message = json.loads(raw)
        if message["headers"].get("task") != "worker.ingest_tasks.process_s3_traces":
            continue
        _, kwargs, _ = json.loads(base64.b64decode(message["body"]))
        tasks[kwargs["s3_key"]] = message["headers"]["id"]
    return tasks


@pytest.mark.parametrize("compressed", [False, True], ids=["protobuf", "gzip-protobuf"])
def test_public_ingest_stages_then_processes_and_deduplicates(compressed, tmp_path):
    from celery import Celery

    from db.clickhouse.client import get_clickhouse_client
    from rest.services.s3 import get_s3_service
    from shared.config import settings

    project = os.environ["TRACEROOT_E2E_PROJECT_ID"]
    api_key = os.environ["TRACEROOT_E2E_API_KEY"]
    rest = os.getenv("TRACEROOT_REST_URL", "http://localhost:8000")
    payload, trace_id, root_id, child_id = _otlp_body()
    body = gzip.compress(payload) if compressed else payload
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/x-protobuf"}
    if compressed:
        headers["Content-Encoding"] = "gzip"

    ch = get_clickhouse_client()
    s3 = get_s3_service()
    celery = Celery(broker=settings.redis.url, backend=settings.redis.result_url)
    log_dir = Path(os.getenv("TRACEROOT_E2E_LOG_DIR", str(tmp_path)))
    log_dir.mkdir(parents=True, exist_ok=True)
    log_path = log_dir / f"ingest-worker-{'gzip' if compressed else 'plain'}.log"
    with (
        redis.from_url(settings.redis.url) as broker,
        httpx.Client(base_url=rest, headers=headers, timeout=30) as client,
    ):

        def submit():
            response = client.post("/api/v1/public/traces", content=body)
            assert response.status_code == 200, response.text
            key = response.json()["file_key"]
            assert key.startswith(f"events/ingest/{project}/")
            assert key.endswith(".pb.gz" if compressed else ".pb")
            assert s3.download_bytes(key) == body
            return key

        def row_counts():
            return tuple(
                ch.query(
                    f"SELECT count() FROM {table} FINAL"
                    " WHERE project_id = {pid:String} AND trace_id = {tid:String}",
                    parameters={"pid": project, "tid": trace_id},
                ).result_rows[0][0]
                for table in ("traces", "spans")
            )

        keys = [submit(), submit()]
        assert keys[0] != keys[1]
        # The REST response follows enqueue. Check both messages in one broker
        # snapshot before starting the only worker in the isolated CI stack.
        queued = _queued_tasks(broker)
        assert all(key in queued for key in keys), "expected both staged batches in the queue"
        task_ids = [queued[key] for key in keys]
        assert task_ids[0] != task_ids[1]
        try:
            with _worker(log_path) as worker:
                # Both submissions must finish: one visible trace alone cannot
                # prove that the duplicate delivery was processed successfully.
                for task_id, key in zip(task_ids, keys, strict=True):
                    result = celery.AsyncResult(task_id)
                    _wait_for(result.ready, "the ingest task", worker)
                    assert result.successful(), str(result.result)
                    assert result.result["s3_key"] == key
                    assert (result.result["traces"], result.result["spans"]) == (1, 2)
                assert row_counts() == (1, 2)
                sources = ch.query(
                    "SELECT DISTINCT source FROM spans FINAL"
                    " WHERE project_id = {pid:String} AND trace_id = {tid:String}",
                    parameters={"pid": project, "tid": trace_id},
                ).result_rows
                assert sources == [("user",)]
                response = client.get(
                    f"/api/v1/public/traces/{trace_id}", params={"fields": "full"}
                )
                assert response.status_code == 200, response.text
                trace = response.json()
                assert trace["trace_id"] == trace_id
                assert trace["project_id"] == project
                assert trace["name"] == "public-ingest-root"
                spans = {span["span_id"]: span for span in trace["spans"]}
                assert set(spans) == {root_id, child_id}
                assert spans[root_id]["name"] == "public-ingest-root"
                assert spans[child_id]["name"] == "public-ingest-child"
                assert spans[root_id]["parent_span_id"] is None
                assert spans[child_id]["parent_span_id"] == root_id
                for span in spans.values():
                    assert span["input"] == "contract input"
                    assert span["output"] == "contract output"
        finally:
            celery.close()
            if log_path.exists():
                print(log_path.read_text(encoding="utf-8"))
