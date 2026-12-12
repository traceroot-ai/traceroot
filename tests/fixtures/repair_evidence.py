"""In-memory stand-ins for the object store and database behind repair evidence.

``FakeStore`` holds attempts and receipts the way the Postgres store answers for
them: a soft-deleted project's attempts are not found. ``FakeS3`` keeps objects in
a dict and honours the conditional put the evidence routes rely on: a key that is
already taken is never overwritten. ``tamper`` replaces stored bytes behind the
receipts' back, as a corrupted or replaced object would.
"""

from __future__ import annotations

import io
from collections.abc import Iterator
from dataclasses import dataclass, field, replace
from datetime import datetime

from botocore.exceptions import ClientError

from rest.services.repair_evidence import AttemptRecord, NewReceipt, ReceiptRecord

NOW = datetime(2026, 12, 10, 12, 0, 0)


@dataclass
class FakeStream:
    body: io.BytesIO
    content_type: str | None
    content_length: int | None


class FakeS3:
    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.puts: list[str] = []
        self.deletes: list[str] = []
        self.fail_delete_prefix: str | None = None
        # Listing a prefix starting with this fails, after yielding this many keys.
        self.fail_list_prefix: str | None = None
        self.fail_list_after = 0
        self.conflicts: list[bytes | None] = []

    def put_object_if_absent(self, s3_key: str, body: bytes, content_type: str) -> bool:
        self.puts.append(s3_key)
        if self.conflicts:
            # S3's answer when another conditional write to the key is still in
            # flight; ``conflicts`` holds what that other write leaves behind, if any.
            landed = self.conflicts.pop(0)
            if landed is not None:
                self.objects[s3_key] = (landed, content_type)
            raise ClientError(
                {
                    "Error": {"Code": "ConditionalRequestConflict"},
                    "ResponseMetadata": {"HTTPStatusCode": 409},
                },
                "PutObject",
            )
        if s3_key in self.objects:
            return False
        self.objects[s3_key] = (bytes(body), content_type)
        return True

    def get_object_stream(self, s3_key: str) -> FakeStream | None:
        if s3_key not in self.objects:
            return None
        data, content_type = self.objects[s3_key]
        return FakeStream(io.BytesIO(data), content_type, len(data))

    def download_bytes(self, s3_key: str) -> bytes:
        return self.objects[s3_key][0]

    def delete_object(self, s3_key: str) -> None:
        if self.fail_delete_prefix and s3_key.startswith(self.fail_delete_prefix):
            raise RuntimeError("delete failed")
        self.deletes.append(s3_key)
        self.objects.pop(s3_key, None)

    def list_keys(self, prefix: str, start_after: str | None = None) -> Iterator[str]:
        keys = sorted(key for key in self.objects if key.startswith(prefix))
        if start_after is not None:
            keys = [key for key in keys if key > start_after]
        failing = self.fail_list_prefix is not None and prefix.startswith(self.fail_list_prefix)
        for listed, key in enumerate(keys):
            if failing and listed >= self.fail_list_after:
                raise RuntimeError("listing failed")
            yield key
        if failing and len(keys) <= self.fail_list_after:
            raise RuntimeError("listing failed")

    def tamper(self, s3_key: str, data: bytes) -> None:
        self.objects[s3_key] = (data, self.objects[s3_key][1])


@dataclass
class FakeStore:
    """The database side of repair evidence, in memory."""

    attempts: dict[tuple[str, str], AttemptRecord] = field(default_factory=dict)
    deleted_projects: set[str] = field(default_factory=set)
    receipts: dict[tuple[str, str], ReceiptRecord] = field(default_factory=dict)
    expired: list[str] = field(default_factory=list)
    due: list[tuple[str, str]] = field(default_factory=list)
    # Attempts another, overlapping sweep has already marked.
    marked_elsewhere: set[str] = field(default_factory=set)
    receipts_expired_for: list[tuple[str, str]] = field(default_factory=list)

    def add_attempt(self, project_id="proj-1", attempt_id="att_1", **kwargs) -> None:
        record = {
            "evidence_expired_at": None,
            "last_state_change_at": NOW,
            "source_trace_start_time": NOW,
            "trace_ttl_days": None,
        }
        record.update(kwargs)
        self.attempts[(project_id, attempt_id)] = AttemptRecord(**record)

    def attempt_for_write(self, project_id, attempt_id):
        if project_id in self.deleted_projects:
            return None
        return self.attempts.get((project_id, attempt_id))

    def receipt(self, attempt_id, kind):
        return self.receipts.get((attempt_id, kind))

    def insert_receipt(self, receipt: NewReceipt) -> bool:
        key = (receipt.attempt_id, receipt.kind)
        if key in self.receipts:
            return False
        self.receipts[key] = ReceiptRecord(
            kind=receipt.kind,
            sha256=receipt.sha256,
            size_bytes=receipt.size_bytes,
            content_type=receipt.content_type,
            object_key=receipt.object_key,
            exit_code=receipt.exit_code,
            expired_at=None,
        )
        return True

    def receipt_for_read(self, project_id, attempt_id, kind):
        attempt = self.attempt_for_write(project_id, attempt_id)
        receipt = self.receipts.get((attempt_id, kind))
        if attempt is None or receipt is None:
            return None
        return receipt, attempt

    def due_attempts(self, now, limit, skip=()):
        skipped = set(skip)
        waiting = [pair for pair in self.due if pair[1] not in skipped]
        return waiting[:limit]

    def mark_evidence_expired(self, attempt_id, now) -> bool:
        # The first sweep to mark an attempt wins; it is due no longer.
        self.due = [pair for pair in self.due if pair[1] != attempt_id]
        if attempt_id in self.expired or attempt_id in self.marked_elsewhere:
            return False
        self.expired.append(attempt_id)
        for pair, attempt in self.attempts.items():
            if pair[1] == attempt_id:
                self.attempts[pair] = replace(attempt, evidence_expired_at=now)
        for key, receipt in self.receipts.items():
            if key[0] == attempt_id and receipt.expired_at is None:
                self.receipts[key] = replace(receipt, expired_at=now)
        return True

    def mark_receipts_expired(self, pairs, now) -> int:
        self.receipts_expired_for.extend(pairs)
        return len(pairs)

    def live_attempts(self, pairs):
        return {
            pair
            for pair in pairs
            if pair in self.attempts
            and pair[0] not in self.deleted_projects
            and self.attempts[pair].evidence_expired_at is None
        }


class FakeCursor:
    """The orphan pass's resume key, in memory."""

    def __init__(self, value: str | None = None) -> None:
        self.value = value

    def get(self) -> str | None:
        return self.value

    def set(self, key: str) -> None:
        self.value = key

    def clear(self) -> None:
        self.value = None
