"""Celery application configuration.

This module configures Celery with Redis as the broker and result backend.
Runs ClickHouse migrations on worker startup.
"""

import logging
import os
import ssl

from celery import Celery
from celery.signals import worker_ready
from dotenv import load_dotenv

logger = logging.getLogger(__name__)

# Load environment variables from .env file FIRST, before any local imports
# that transitively import shared.config (which creates Settings() at module level).
load_dotenv()

from db.clickhouse.migrate import run_goose
from shared.config import settings

# Configure logging for worker tasks
logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s: %(levelname)s/%(processName)s] %(name)s - %(message)s",
)

app = Celery("traceroot")

_broker_ssl = (
    {"ssl_cert_reqs": ssl.CERT_REQUIRED} if settings.redis.url.startswith("rediss://") else None
)
_backend_ssl = (
    {"ssl_cert_reqs": ssl.CERT_REQUIRED}
    if settings.redis.result_url.startswith("rediss://")
    else None
)

app.conf.update(
    # Broker and backend
    broker_url=settings.redis.url,
    result_backend=settings.redis.result_url,
    broker_use_ssl=_broker_ssl,
    redis_backend_use_ssl=_backend_ssl,
    # Reliability settings
    task_acks_late=True,  # ACK after task completes (not before)
    task_reject_on_worker_lost=True,  # Requeue if worker dies mid-task
    broker_transport_options={
        "visibility_timeout": 3600,  # 1 hour - time before unacked task is requeued
    },
    # Performance
    # Pinned: Celery otherwise starts one process per host CPU; .env.example gives the sizing.
    worker_concurrency=settings.worker.concurrency,
    worker_prefetch_multiplier=4,  # Prefetch 4 tasks per worker process
    # Serialization (JSON for debuggability)
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    # Timezone
    timezone="UTC",
    enable_utc=True,
    # Result expiration (1 hour)
    result_expires=3600,
)

# Auto-discover tasks from worker.ingest_tasks module
app.autodiscover_tasks(["worker"], related_name="ingest_tasks")

# Periodic reconciliation: fill in eval-result costs that span-ingest could not (a result
# row that committed after its spans were processed). Requires a `celery beat` process
# harmless if beat isn't run — the task simply never fires.
app.conf.beat_schedule = {
    "backfill-eval-result-costs": {
        "task": "worker.ingest_tasks.backfill_eval_result_costs",
        "schedule": 600.0,  # every 10 minutes
    },
    "recover-orphaned-ingest-batches": {
        "task": "worker.ingest_tasks.recover_orphaned_ingest_batches",
        "schedule": 60.0,
    },
}


@worker_ready.connect
def record_reporting_start(**kwargs):
    """Tell the web app when this worker started reporting trace activity, as it starts.

    So the cutoff is recorded before any report arrives (see worker.trace_activity).
    Does nothing without the internal secret, and never stops the worker.
    """
    from worker.trace_activity import record_tracking_start

    record_tracking_start()


@worker_ready.connect
def on_worker_ready(**kwargs):
    """Run ClickHouse migrations when worker starts."""
    logger.info("Running ClickHouse migrations on worker startup...")
    try:
        ch = settings.clickhouse
        result = run_goose(
            "up",
            capture_output=True,
            check=False,
            env={
                **os.environ,
                "CLICKHOUSE_HOST": ch.host,
                "CLICKHOUSE_PORT": str(ch.native_port),
                "CLICKHOUSE_USER": ch.user,
                "CLICKHOUSE_PASSWORD": ch.password,
                "CLICKHOUSE_DATABASE": ch.database,
            },
        )

        if result.stdout:
            for line in result.stdout.strip().split("\n"):
                logger.info(f"goose: {line}")

        if result.returncode != 0:
            logger.warning(f"ClickHouse migration skipped: {result.stderr.strip()}")
            return

        logger.info("ClickHouse migrations completed successfully")

    except FileNotFoundError:
        logger.warning("goose not found, skipping ClickHouse migrations.")
    except Exception as e:
        logger.error(f"ClickHouse migration failed: {e}")
