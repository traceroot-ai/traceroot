# OTLP Ingest Recovery and Backpressure

TraceRoot accepts OTLP protobuf payloads through the REST API, stores each batch
in MinIO, and processes it asynchronously with Celery workers backed by Redis.
MinIO and Redis are separate systems, so writing the object and publishing a
Celery task cannot be one atomic transaction.

## Durable recovery

If MinIO accepts a batch but the API cannot enqueue its task, the object remains
under `events/ingest/`. The API can still return success because MinIO is the
durable record and a scheduled recovery task can enqueue it later. Each staged
object carries its receive time so recovered processing preserves ClickHouse
version ordering.

Celery Beat runs `recover_orphaned_ingest_batches` every 60 seconds. It ignores
objects newer than the five-minute grace period, scans at most 10 pages of 500
objects per run, and retries enqueue failures on later runs. After successful
processing, the worker archives the object under `events/processed/` and removes
the staged key. A retry that finds the archive exits without processing the
batch again. MinIO lifecycle rules retain pending, processed, and failed
objects for their configured windows.

## Queue-depth admission control

The shared Celery queue can grow when incoming batches outpace worker capacity.
`INGEST_MAX_QUEUE_DEPTH` sets a global waiting-queue threshold and defaults to
`1000`.

- The REST API checks queue depth before reading or storing a new payload. At
  the threshold, it responds with `429 Too Many Requests` and `Retry-After: 5`.
- The recovery task pauses when the queue is full and enqueues only up to the
  remaining threshold slots.
- The queue-depth probe uses a short timeout. If Redis is unavailable, the API
  keeps the durable MinIO acceptance path available, while the recovery task
  defers and retries on a later run.

Set `INGEST_MAX_QUEUE_DEPTH` in the environment. Production Compose passes the
same value to REST and the worker, and `.env.example` documents the setting.

## Scope and limitations

Queue depth measures waiting tasks in the shared Celery default queue. It does
not include active or worker-prefetched tasks, and the check is approximate
while concurrent requests enqueue work. The setting does not provide per-project
fairness, priority queues, adaptive rate limiting, or automatic worker scaling.
The default value is an initial operational threshold and should be tuned using
observed batch sizes, worker capacity, and processing latency.

The REST, recovery, and settings tests cover queue-at-capacity rejection,
Redis-probe failure, recovery deferral, and recovery bounded by remaining queue
capacity. These tests use mocks; they do not replace a live Redis saturation or
MinIO fault-injection test.
