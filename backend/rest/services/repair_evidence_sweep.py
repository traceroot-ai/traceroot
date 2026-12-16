"""The daily sweep that deletes expired repair evidence and objects nothing owns.

Called once a day by the detector service's scheduler
(``frontend/worker/src/repair-evidence``). Expiry is decided here, from the database:
it depends on each attempt's last state change, the source trace's start time and
the project's current ``trace_ttl_days``.

1. **Expiry.** Attempts whose evidence is due (see ``RepairEvidenceStore.due_attempts``:
   90 days after the last state change, or the project's raw ``trace_ttl_days`` after
   the source trace's start, whichever is first; at once for a soft-deleted project)
   have their current objects deleted first. Only once every delete
   succeeded are their receipts marked expired, so a receipt never claims an object
   is gone while it is still stored. An attempt whose listing or delete fails is left
   for the next sweep, and the others go on. Batches repeat until nothing is due or
   the time budget is spent.
2. **Orphans.** Keys under ``repair-evidence/`` are listed page by page and checked in
   batches. Objects of a project that no longer exists (a workspace hard delete
   cascades the rows away and leaves the objects), of a soft-deleted project, of an
   attempt row that is gone, or of an attempt whose evidence already expired (a write
   that raced the expiry) are deleted, and the receipts of an attempt still on record
   are marked expired. An attempt's keys are always settled together. A key outside
   the scheme is logged and left alone. A run that stops early (key cap or time
   budget) saves the last key it settled, and the next run resumes after it, so every
   key is reached however many there are. Without that key (Redis unreachable, or a
   week without a sweep) a run starts over.

On a versioned bucket a delete removes the current object only: older versions stay
until a bucket lifecycle rule for ``repair-evidence/`` expires them.

Payload-free rows stay: receipts keep their digests until the workspace cascade
removes them. Running the sweep twice, or two at once, is harmless. Each attempt is
counted by the sweep that marked it; object counts are per sweep, so two at once can
each count an object both deleted.
"""

from __future__ import annotations

import logging
import time
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

from rest.services.repair_evidence import (
    REPAIR_EVIDENCE_PREFIX,
    evidence_prefix,
    parse_evidence_key,
)

logger = logging.getLogger(__name__)

# Attempts per expiry batch; batches repeat until nothing is due or time runs out.
EXPIRE_BATCH = 500
# Keys checked against the database at once in the orphan pass. The time budget is
# read between batches, so a batch is small enough to finish soon after it runs out.
ORPHAN_BATCH = 250
# Keys the orphan pass lists per sweep, then the rest of the attempt it is in; the next
# sweep resumes after the last one.
MAX_LISTED_KEYS = 200_000
# Seconds each pass may run, inside the detector service's 5-minute request timeout.
EXPIRY_BUDGET_SECONDS = 150.0
SWEEP_BUDGET_SECONDS = 240.0


class SweepStore(Protocol):
    def due_attempts(
        self, now: datetime, limit: int, skip: Iterable[str] = ()
    ) -> list[tuple[str, str]]: ...

    def mark_evidence_expired(self, attempt_id: str, now: datetime) -> bool: ...

    def live_attempts(self, pairs: list[tuple[str, str]]) -> set[tuple[str, str]]: ...

    def mark_receipts_expired(self, pairs: list[tuple[str, str]], now: datetime) -> int: ...


class SweepObjects(Protocol):
    def list_keys(self, prefix: str, start_after: str | None = None) -> Iterator[str]: ...

    def delete_object(self, s3_key: str) -> None: ...


class SweepCursor(Protocol):
    """Where the orphan pass resumes: the last key a run settled, or None."""

    def get(self) -> str | None: ...

    def set(self, key: str) -> None: ...

    def clear(self) -> None: ...


@dataclass
class SweepReport:
    dry_run: bool
    # Attempts this sweep expired (or would, in a dry run), and their objects.
    expired_attempts: int = 0
    deleted_objects: int = 0
    # Attempts left for the next sweep because a listing or delete failed.
    failed_attempts: int = 0
    # Due attempts left for the next sweep because the time budget was spent.
    expiry_incomplete: bool = False
    # Objects no live attempt owns: deleted (or would be, in a dry run), and those
    # whose delete failed.
    orphan_objects: int = 0
    failed_objects: int = 0
    # Keys under the prefix that are not in the scheme; never deleted.
    unrecognized_keys: int = 0
    # The orphan pass stopped before the end of the prefix; the next sweep resumes.
    orphans_incomplete: bool = False
    # The orphan listing failed, or checking and marking a batch in the database did;
    # the next sweep resumes after the last settled key.
    orphan_listing_failed: bool = False
    orphan_settle_failed: bool = False


def _expire(
    store: SweepStore,
    s3: SweepObjects,
    now: datetime,
    report: SweepReport,
    deadline: float,
    clock: Callable[[], float],
) -> None:
    # Attempts not to ask for again this run: failed ones, and every one in a dry run.
    skip: set[str] = set()
    while True:
        batch = store.due_attempts(now, EXPIRE_BATCH, skip=sorted(skip))
        for project_id, attempt_id in batch:
            if clock() >= deadline:
                report.expiry_incomplete = True
                return
            try:
                try:
                    prefix = evidence_prefix(project_id, attempt_id)
                except ValueError:
                    # Ids outside the key scheme: a write would have been refused,
                    # so the attempt has no objects to delete.
                    prefix = None
                keys = list(s3.list_keys(prefix)) if prefix else []
                if report.dry_run:
                    skip.add(attempt_id)
                    report.expired_attempts += 1
                    report.deleted_objects += len(keys)
                    continue
                for key in keys:
                    s3.delete_object(key)
                marked = store.mark_evidence_expired(attempt_id, now)
            except Exception:
                logger.exception(
                    "repair evidence sweep: expiring attempt %s failed; "
                    "its receipts stay until the next sweep",
                    attempt_id,
                )
                skip.add(attempt_id)
                report.failed_attempts += 1
                continue
            if marked:
                # Another sweep that marked it first counts it instead.
                report.expired_attempts += 1
                report.deleted_objects += len(keys)
        if len(batch) < EXPIRE_BATCH:
            return


def _settle(
    store: SweepStore,
    s3: SweepObjects,
    batch: dict[tuple[str, str], list[str]],
    now: datetime,
    report: SweepReport,
) -> None:
    """Delete the objects in ``batch`` that no live attempt owns."""
    if not batch:
        return
    live = store.live_attempts(list(batch))
    emptied: list[tuple[str, str]] = []
    for pair in batch:
        if pair in live:
            continue
        failed = report.failed_objects
        for key in batch[pair]:
            if not report.dry_run:
                try:
                    s3.delete_object(key)
                except Exception:
                    logger.exception("repair evidence sweep: deleting orphan %s failed", key)
                    report.failed_objects += 1
                    continue
            report.orphan_objects += 1
        if report.failed_objects == failed:
            emptied.append(pair)
    if emptied and not report.dry_run:
        # An attempt still on record (its evidence expired, or its project is
        # soft-deleted) has had its objects removed: its receipts say so too.
        store.mark_receipts_expired(emptied, now)


def _listed(s3: SweepObjects, start_after: str | None, report: SweepReport) -> Iterator[str]:
    """The keys under the prefix. A listing that fails ends there and is reported."""
    try:
        yield from s3.list_keys(REPAIR_EVIDENCE_PREFIX, start_after=start_after)
    except Exception:
        logger.exception("repair evidence sweep: listing %s failed", REPAIR_EVIDENCE_PREFIX)
        report.orphan_listing_failed = True


def _reconcile(
    store: SweepStore,
    s3: SweepObjects,
    cursor: SweepCursor | None,
    now: datetime,
    report: SweepReport,
    deadline: float,
    clock: Callable[[], float],
) -> None:
    start_after = cursor.get() if cursor else None
    batch: dict[tuple[str, str], list[str]] = defaultdict(list)
    batched = 0
    # Keys are sorted, so an attempt's come together. The pass settles and stops only
    # between attempts, so receipts are marked on what became of all their objects.
    attempt: tuple[str, str] | None = None
    last_key: str | None = None
    whole_key: str | None = None  # the last key before the attempt being listed
    settled_key: str | None = None
    listed = 0
    reached_end = False
    try:
        for key in _listed(s3, start_after, report):
            if attempt is None or not key.startswith(evidence_prefix(*attempt)):
                if batched >= ORPHAN_BATCH:
                    _settle(store, s3, batch, now, report)
                    settled_key = last_key
                    batch.clear()
                    batched = 0
                if listed and (listed >= MAX_LISTED_KEYS or clock() >= deadline):
                    report.orphans_incomplete = True
                    break
                attempt = None
                whole_key = last_key
            listed += 1
            last_key = key
            parsed = parse_evidence_key(key)
            if parsed is None:
                report.unrecognized_keys += 1
                logger.warning("repair evidence sweep: leaving a key outside the scheme: %s", key)
            else:
                project_id, attempt_id, _kind = parsed
                attempt = (project_id, attempt_id)
                batch[attempt].append(key)
                batched += 1
        else:
            reached_end = not report.orphan_listing_failed
        if report.orphan_listing_failed and attempt is not None:
            # The last attempt may have more keys than were listed: leave it whole.
            batch.pop(attempt, None)
            last_key = whole_key
        _settle(store, s3, batch, now, report)
        settled_key = last_key
    except Exception:
        logger.exception("repair evidence sweep: settling orphaned objects failed")
        report.orphan_settle_failed = True
        reached_end = False
    if report.dry_run or cursor is None:
        return
    if reached_end:
        cursor.clear()
    elif settled_key is not None:
        cursor.set(settled_key)


def sweep(
    store: SweepStore,
    s3: SweepObjects,
    now: datetime,
    dry_run: bool = False,
    cursor: SweepCursor | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> SweepReport:
    """Expire due repair evidence, then delete objects no live attempt owns.

    Args:
        store: The repair tables (``RepairEvidenceStore``).
        s3: The object store (``S3Service``).
        now: Naive UTC; expiry is measured from it.
        dry_run: Count what would be deleted and change nothing, the resume key
            included.
        cursor: Where the orphan pass resumes; None starts at the beginning.
        clock: Seconds, for the time budgets.
    """
    report = SweepReport(dry_run=dry_run)
    started = clock()
    _expire(store, s3, now, report, started + EXPIRY_BUDGET_SECONDS, clock)
    _reconcile(store, s3, cursor, now, report, started + SWEEP_BUDGET_SECONDS, clock)
    logger.info("repair evidence sweep: %s", report)
    return report


class RedisSweepCursor:
    """The orphan pass's resume key, kept in Redis for a week.

    Best effort: a lost or unreachable key only means the next sweep starts the
    listing from the beginning again.
    """

    KEY = "repair-evidence:orphan-resume-after"
    TTL_SECONDS = 7 * 24 * 3600

    def __init__(self, client=None) -> None:
        self._client = client

    def _redis(self):
        if self._client is None:
            from shared.redis import get_redis_client

            self._client = get_redis_client()
        return self._client

    def get(self) -> str | None:
        try:
            value = self._redis().get(self.KEY)
        except Exception:
            logger.warning("repair evidence sweep: could not read the resume key", exc_info=True)
            return None
        if value is None:
            return None
        key = value.decode() if isinstance(value, bytes) else str(value)
        # Only a key in the scheme is a place to resume from.
        return key if key.startswith(REPAIR_EVIDENCE_PREFIX) else None

    def set(self, key: str) -> None:
        try:
            self._redis().set(self.KEY, key, ex=self.TTL_SECONDS)
        except Exception:
            logger.warning("repair evidence sweep: could not save the resume key", exc_info=True)

    def clear(self) -> None:
        try:
            self._redis().delete(self.KEY)
        except Exception:
            logger.warning("repair evidence sweep: could not clear the resume key", exc_info=True)
