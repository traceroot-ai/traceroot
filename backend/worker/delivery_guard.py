"""Bound how often one ingest attempt is delivered to a worker.

When a worker process dies mid-task (the kernel OOM killer, a deploy), Celery's
``task_reject_on_worker_lost`` puts the message back on the queue. That is
neither a retry nor a failure: ``max_retries`` doesn't advance and ``on_failure``
never runs. A batch that kills its process on every delivery would therefore be
redelivered without limit and never reach ``events/failed/``.

Each attempt (a task id and its retry number) has a count in the broker's Redis
of its deliveries that started and haven't finished: a delivery adds one when it
starts and takes it back when it finishes, however it ends, so only a process
that died leaves its delivery counted. A delivery that brings the count past
``WORKER_MAX_DELIVERIES`` raises ``TooManyDeliveriesError`` before any work is
done, so the attempt fails like any other and the task's ``on_failure``
quarantines the batch.

Taking a delivery back, rather than clearing the count, matters when two copies
of a message run at once: the broker restores a message whose task outlives its
visibility timeout (1 hour), and the older copy finishing must not erase the
newer copy's delivery. Such a still-running copy counts as unfinished too.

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

# Takes one finished delivery back, atomically, and drops the count once nothing
# is left (or the count had already expired, which DECR would leave at -1).
_FINISH_SCRIPT = """
local remaining = redis.call('DECR', KEYS[1])
if remaining <= 0 then
  redis.call('DEL', KEYS[1])
end
return remaining
"""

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
        # The attempt fails for good here, so nothing needs its count any more.
        try:
            _get_client().delete(key)
        except Exception:
            logger.warning("Could not clear delivery count %s", key, exc_info=True)
        raise TooManyDeliveriesError(
            f"Task {task_id} (retry {retries or 0}) has {count} deliveries that never"
            f" finished, more than WORKER_MAX_DELIVERIES={max_deliveries}: its worker"
            " process died on each earlier delivery"
        )
    if count > 1:
        logger.warning(
            "Task %s (retry %d) has %d unfinished deliveries; earlier ones died or are"
            " still running",
            task_id,
            retries or 0,
            count,
        )
    return key


def end_delivery(key: str | None) -> None:
    """Take a finished delivery back from its attempt's count. Never raises."""
    if key is None:
        return
    try:
        _get_client().eval(_FINISH_SCRIPT, 1, key)
    except Exception:
        # Harmless: a finished delivery is acknowledged, so this attempt isn't
        # delivered again, and the count expires on its own.
        logger.warning("Could not update delivery count %s", key, exc_info=True)
