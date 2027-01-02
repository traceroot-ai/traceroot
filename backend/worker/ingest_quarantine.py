"""Quarantine for ingest batches that failed every processing attempt.

Batches are accepted from both staging prefixes: ``events/ingest/`` (the OTLP
request body as received) and ``events/otel/`` (decoded OTLP JSON). A batch
whose last attempt fails would otherwise stay among the batches that succeeded,
leaving only an error log behind, and under ``events/ingest/`` it would expire
with them. Moving it to ``events/failed/`` keeps it under a separate, longer
retention so it can be inspected or replayed, and the counters below record
that it happened. A key under any other prefix, ``events/failed/`` included,
is never moved.

The move is copy-then-delete: the original is deleted only after the copy
succeeded, so a failure at any step leaves at least one copy of the batch.
"""

import logging

logger = logging.getLogger(__name__)

INGEST_PREFIXES = ("events/ingest/", "events/otel/")
FAILED_PREFIX = "events/failed/"
BATCH_SUFFIXES = (".pb.gz", ".pb", ".json")


# --- OpenTelemetry counters (no-op until a MeterProvider is configured) ------
# Same approach as the REST rate limiter: instrument with the metrics API only
# and keep a log line next to every increment, so the event is visible even
# before a provider exists.
def _build_counters():
    try:
        from opentelemetry import metrics

        meter = metrics.get_meter("traceroot.worker.ingest")
        quarantined = meter.create_counter(
            "ingest.batches_quarantined",
            unit="1",
            description=(
                "Ingest batches copied from events/ingest/ or events/otel/ to events/failed/"
                " after their final attempt."
            ),
        )
        failed = meter.create_counter(
            "ingest.batch_quarantine_failed",
            unit="1",
            description="Errors while quarantining an ingest batch, by stage (copy or delete).",
        )
        return quarantined, failed
    except Exception:  # pragma: no cover - metrics are best-effort
        return None, None


_quarantined_counter, _quarantine_failed_counter = _build_counters()


def _count(counter, attributes: dict[str, str] | None = None) -> None:
    if counter is None:
        return
    try:
        counter.add(1, attributes or {})
    except Exception:  # pragma: no cover - best-effort metric
        logger.debug("failed to record ingest quarantine counter", exc_info=True)


def failed_key_for(s3_key: str) -> str | None:
    """Return the ``events/failed/`` key for an ingest batch key.

    The ``events/ingest/`` or ``events/otel/`` prefix becomes ``events/failed/``
    and the rest of the key is kept. Returns None for any other key, one
    already under ``events/failed/`` included, which is never moved.
    """
    for prefix in INGEST_PREFIXES:
        if s3_key.startswith(prefix):
            return FAILED_PREFIX + s3_key[len(prefix) :]
    return None


def project_id_for_failed_key(s3_key: str) -> str | None:
    """Return the project_id from an ``events/failed/{project_id}/{batch}`` key."""
    if not s3_key.startswith(FAILED_PREFIX) or not s3_key.endswith(BATCH_SUFFIXES):
        return None
    parts = s3_key[len(FAILED_PREFIX) :].split("/")
    if len(parts) < 2 or any(not p for p in parts):
        return None
    return parts[0]


def quarantine_batch(s3_service, s3_key: str) -> None:
    """Copy to events/failed/, then delete the original. Never raises."""
    failed_key = failed_key_for(s3_key)
    if failed_key is None:
        logger.warning(
            "Not quarantining %s: key is outside %s", s3_key, " and ".join(INGEST_PREFIXES)
        )
        return

    try:
        s3_service.copy_object(s3_key, failed_key)
    except Exception:
        logger.error(
            "Failed to quarantine %s to %s; the original is kept",
            s3_key,
            failed_key,
            exc_info=True,
        )
        _count(_quarantine_failed_counter, {"stage": "copy"})
        return

    _count(_quarantined_counter)
    logger.warning("Quarantined %s to %s after its final attempt failed", s3_key, failed_key)

    try:
        s3_service.delete_object(s3_key)
    except Exception:
        logger.error(
            "Quarantined %s to %s but could not delete the original",
            s3_key,
            failed_key,
            exc_info=True,
        )
        _count(_quarantine_failed_counter, {"stage": "delete"})
