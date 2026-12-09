"""Bound how often one ingest attempt is delivered to a worker.

When a worker process dies mid-task (the kernel OOM killer, a deploy), Celery's
``task_reject_on_worker_lost`` puts the message back on the queue. That is
neither a retry nor a failure: ``max_retries`` doesn't advance and ``on_failure``
never runs. A batch that kills its process on every delivery would therefore be
redelivered without limit and never reach ``events/failed/``.

Each delivery of an attempt (a task id and its retry number) is counted in the
broker's Redis. A delivery past ``WORKER_MAX_DELIVERIES`` raises
``TooManyDeliveriesError`` before any work is done, so the attempt fails like
any other and the task's ``on_failure`` quarantines the batch. A delivery that
finishes, however it ends, clears the count; only a process that died leaves it.

Counting is best effort: if Redis can't be reached, the batch is processed as it
would be without the guard, never dropped.
"""

import logging
import os
import threading

import redis

from shared.config import settings

logger = logging.getLogger(__name__)

# Longer than the broker's visibility timeout (1 hour), so a count survives a
# message that is restored after it, yet a stale count doesn't linger.
COUNT_TTL_SECONDS = 24 * 60 * 60

_KEY_PREFIX = "traceroot:ingest:deliveries:"

_client: redis.Redis | None = None
_client_pid: int | None = None
_client_lock = threading.Lock()


class TooManyDeliveriesError(RuntimeError):
    """An attempt was delivered more often than allowed: its worker kept dying."""


def _get_client() -> redis.Redis:
    """A Redis client for this process, created after any fork.

    Celery's prefork pool forks worker children, so a client inherited from the
    parent is never reused.
    """
    global _client, _client_pid
    pid = os.getpid()
    with _client_lock:
        if _client is None or _client_pid != pid:
            _client = redis.from_url(
                settings.redis.url,
                socket_timeout=5,
                socket_connect_timeout=5,
            )
            _client_pid = pid
        return _client


def delivery_key(task_id: str, retries: int) -> str:
    """Redis key counting the deliveries of one attempt of a task."""
    return f"{_KEY_PREFIX}{task_id}:{retries}"


def begin_delivery(task_id: str | None, retries: int | None, max_deliveries: int) -> str | None:
    """Count this delivery, refusing it past ``max_deliveries``.

    Args:
        task_id (str | None): The task's id; None when the task was called directly,
            not delivered by a worker, which is never counted.
        retries (int | None): The task's retry number, so each retry is counted apart.
        max_deliveries (int): The most deliveries one attempt may have.

    Returns:
        str | None: The key to pass to ``end_delivery`` once this delivery is done,
        or None if it wasn't counted.

    Raises:
        TooManyDeliveriesError: If this delivery is past ``max_deliveries``.
    """
    if not task_id:
        return None
    key = delivery_key(task_id, retries or 0)
    try:
        pipe = _get_client().pipeline()
        pipe.incr(key)
        pipe.expire(key, COUNT_TTL_SECONDS)
        count, _ = pipe.execute()
    except Exception:
        logger.warning(
            "Could not count deliveries of task %s; processing it uncounted",
            task_id,
            exc_info=True,
        )
        return None
    if count > max_deliveries:
        end_delivery(key)
        raise TooManyDeliveriesError(
            f"Task {task_id} (retry {retries or 0}) was delivered {count} times, more than"
            f" WORKER_MAX_DELIVERIES={max_deliveries}: its worker process died on each"
            " earlier delivery"
        )
    if count > 1:
        logger.warning(
            "Task %s (retry %d) delivered %d times; earlier deliveries didn't finish",
            task_id,
            retries or 0,
            count,
        )
    return key


def end_delivery(key: str | None) -> None:
    """Clear a delivery count once the delivery finished. Never raises."""
    if key is None:
        return
    try:
        _get_client().delete(key)
    except Exception:
        # Harmless: a finished delivery is acknowledged, so this attempt isn't
        # delivered again, and the count expires on its own.
        logger.warning("Could not clear delivery count %s", key, exc_info=True)
