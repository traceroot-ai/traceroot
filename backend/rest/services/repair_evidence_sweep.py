"""The daily sweep that deletes expired repair evidence and objects nothing owns.

Called once a day by the detector service's scheduler
(``frontend/worker/src/repair-evidence``). Bucket lifecycle rules are not used: the
expiry depends on each attempt's last state change and its project's current
``trace_ttl_days``, which only the database knows.

1. **Expiry.** Attempts whose evidence is due (see ``RepairEvidenceStore.due_attempts``:
   ``min(90, trace_ttl_days)`` days after the last state change, or at once for a
   soft-deleted project) have their objects deleted first. Only once every delete
   succeeded are their receipts marked expired, so a receipt never claims an object
   is gone while it is still stored. A failed delete leaves the attempt for the next
   sweep.
2. **Orphans.** Every key under ``repair-evidence/`` is listed and grouped by attempt.
   Objects of a project that no longer exists (a workspace hard delete cascades the
   rows away and leaves the objects), of a soft-deleted project, of an attempt row
   that is gone, or of an attempt whose evidence already expired (a write that raced
   the expiry) are deleted. A key outside the scheme is logged and left alone.

Payload-free rows stay: receipts keep their digests until the workspace cascade
removes them. Running the sweep twice is harmless.
"""

from __future__ import annotations

import logging
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

from rest.services.repair_evidence import (
    REPAIR_EVIDENCE_PREFIX,
    evidence_prefix,
    parse_evidence_key,
)

logger = logging.getLogger(__name__)

# Attempts expired per sweep; a backlog is worked off over several days.
EXPIRE_BATCH = 500
# Keys the orphan pass looks at per sweep.
MAX_LISTED_KEYS = 200_000


class SweepStore(Protocol):
    def due_attempts(self, now: datetime, limit: int) -> list[tuple[str, str]]: ...

    def mark_evidence_expired(self, attempt_id: str, now: datetime) -> bool: ...

    def live_attempts(self, pairs: list[tuple[str, str]]) -> set[tuple[str, str]]: ...


class SweepObjects(Protocol):
    def list_keys(self, prefix: str): ...

    def delete_object(self, s3_key: str) -> None: ...


@dataclass
class SweepReport:
    dry_run: bool
    # Attempts whose evidence expired (or would, in a dry run), and their objects.
    expired_attempts: int = 0
    deleted_objects: int = 0
    # Attempts left for the next sweep because an object could not be deleted.
    failed_attempts: int = 0
    # Objects no live attempt owns, deleted (or counted), and those that failed.
    orphan_objects: int = 0
    failed_objects: int = 0
    # Keys under the prefix that are not in the scheme; never deleted.
    unrecognized_keys: int = 0
    # The orphan pass stopped at MAX_LISTED_KEYS; the rest waits for the next sweep.
    truncated: bool = False


def _expire(store: SweepStore, s3: SweepObjects, now: datetime, report: SweepReport) -> None:
    for project_id, attempt_id in store.due_attempts(now, EXPIRE_BATCH):
        try:
            prefix = evidence_prefix(project_id, attempt_id)
        except ValueError:
            # Ids outside the key scheme: a write would have been refused, so the
            # attempt has no objects to delete.
            prefix = None
        keys = list(s3.list_keys(prefix)) if prefix else []
        if report.dry_run:
            report.expired_attempts += 1
            report.deleted_objects += len(keys)
            continue
        try:
            for key in keys:
                s3.delete_object(key)
        except Exception:
            logger.exception(
                "repair evidence sweep: deleting attempt %s's objects failed; "
                "its receipts stay until the next sweep",
                attempt_id,
            )
            report.failed_attempts += 1
            continue
        store.mark_evidence_expired(attempt_id, now)
        report.expired_attempts += 1
        report.deleted_objects += len(keys)


def _reconcile(store: SweepStore, s3: SweepObjects, report: SweepReport) -> None:
    by_attempt: dict[tuple[str, str], list[str]] = defaultdict(list)
    for listed, key in enumerate(s3.list_keys(REPAIR_EVIDENCE_PREFIX), start=1):
        if listed > MAX_LISTED_KEYS:
            report.truncated = True
            break
        parsed = parse_evidence_key(key)
        if parsed is None:
            report.unrecognized_keys += 1
            logger.warning("repair evidence sweep: leaving a key outside the scheme: %s", key)
            continue
        project_id, attempt_id, _kind = parsed
        by_attempt[(project_id, attempt_id)].append(key)
    if not by_attempt:
        return
    live = store.live_attempts(list(by_attempt))
    for pair, keys in by_attempt.items():
        if pair in live:
            continue
        for key in keys:
            report.orphan_objects += 1
            if report.dry_run:
                continue
            try:
                s3.delete_object(key)
            except Exception:
                logger.exception("repair evidence sweep: deleting orphan %s failed", key)
                report.failed_objects += 1


def sweep(store: SweepStore, s3: SweepObjects, now: datetime, dry_run: bool = False) -> SweepReport:
    """Expire due repair evidence, then delete objects no live attempt owns.

    Args:
        store: The repair tables (``RepairEvidenceStore``).
        s3: The object store (``S3Service``).
        now: Naive UTC; expiry is measured from it.
        dry_run: Count what would be deleted and change nothing.
    """
    report = SweepReport(dry_run=dry_run)
    _expire(store, s3, now, report)
    _reconcile(store, s3, report)
    logger.info("repair evidence sweep: %s", report)
    return report
