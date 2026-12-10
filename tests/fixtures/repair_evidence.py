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
from dataclasses import dataclass, field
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

    def list_keys(self, prefix: str) -> Iterator[str]:
        yield from sorted(key for key in self.objects if key.startswith(prefix))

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

    def due_attempts(self, now, limit):
        return self.due[:limit]

    def mark_evidence_expired(self, attempt_id, now) -> bool:
        self.expired.append(attempt_id)
        return True

    def live_attempts(self, pairs):
        return {
            pair
            for pair in pairs
            if pair in self.attempts
            and pair[0] not in self.deleted_projects
            and self.attempts[pair].evidence_expired_at is None
        }
