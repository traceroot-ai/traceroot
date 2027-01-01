"""Repair evidence: the bytes a repair attempt keeps, stored once and read back checked.

A repair attempt (Postgres ``repair_attempts``, owned by the web app's Prisma schema)
keeps its evidence here: the supplied original case, a copy of the reviewed baseline
pair, run JSON and cases JSONL, raw runner output with its exit code, the candidate
manifest and diff. These hold customer payloads, so they live in object storage
only, under one project-scoped prefix::

    repair-evidence/{project_id}/{attempt_id}/{kind}

Callers never pass a key or a path: the key is built from a validated project id,
attempt id and a kind from a fixed list. Each kind is written once per attempt with
a conditional put, so different bytes can never replace what was stored. The digest
is computed here from the stored bytes and recorded in ``repair_receipts`` with the
size, content type, key and raw exit code: never a payload, header or secret. A read
returns the bytes only after their size and SHA-256 match that receipt.

Every attempt lookup joins the project and requires ``delete_time IS NULL``, and
receipts are read or written only after one: a soft-deleted project's evidence is
unreadable and takes no new writes at once. Evidence also stops being readable when
it expires (``evidence_expires_at``): 90 days after the attempt's last state change,
or when the trace it was copied from expires under the project's raw
``trace_ttl_days``, whichever is first (no 30-day floor and no Free-plan exception,
unlike the trace TTL sweep). This module only refuses expired evidence; deleting it
is not its job.
"""

from __future__ import annotations

import hashlib
import logging
import re
import uuid
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, Protocol, get_args

import psycopg2
from botocore.exceptions import ClientError

from shared.config import settings

logger = logging.getLogger(__name__)

REPAIR_EVIDENCE_PREFIX = "repair-evidence/"

EvidenceKind = Literal[
    "original_case",
    "baseline_run",
    "baseline_cases",
    "setup_output",
    "reproduction_run",
    "reproduction_cases",
    "reproduction_output",
    "candidate_manifest",
    "candidate_diff",
    "verification_run",
    "verification_cases",
    "verification_output",
    "gate_run",
    "gate_cases",
    "gate_output",
    "controller_transcript",
]
EVIDENCE_KINDS: tuple[str, ...] = get_args(EvidenceKind)

# Raw process output: opaque bytes, with the process's raw exit code on the receipt.
OUTPUT_KINDS: frozenset[str] = frozenset(
    {"setup_output", "reproduction_output", "verification_output", "gate_output"}
)

# Fixed per kind; whatever Content-Type the caller sent is ignored.
CONTENT_TYPES: dict[str, str] = {
    **{kind: "application/json" for kind in EVIDENCE_KINDS if kind.endswith("_run")},
    **{kind: "application/x-ndjson" for kind in EVIDENCE_KINDS if kind.endswith("_cases")},
    "original_case": "application/x-ndjson",
    "candidate_manifest": "application/json",
    "candidate_diff": "text/plain; charset=utf-8",
    **{kind: "application/octet-stream" for kind in OUTPUT_KINDS},
    "controller_transcript": "application/octet-stream",
}

MAX_EVIDENCE_BYTES = 32 * 1024 * 1024
RETENTION_DAYS = 90

# States the sweep moves to ``expired`` when it deletes their evidence. The web app
# keeps the same list (core/src/repair-attempts/contracts.ts); a shared fixture pins both.
SWEEP_EXPIRES_STATES: tuple[str, ...] = ("pending", "reproduced", "verified", "awaiting_approval")

ID_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$"
SHA256_PATTERN = r"^[0-9a-f]{64}$"
_ID_RE = re.compile(ID_PATTERN)
_EXIT_CODE_MIN, _EXIT_CODE_MAX = -(2**31), 2**31 - 1

PG_CONNECT_OPTIONS: dict[str, Any] = {
    "connect_timeout": 5,
    "options": "-c statement_timeout=30s -c lock_timeout=5s",
}


def utc_now() -> datetime:
    """Now, as the naive UTC value the ``TIMESTAMP`` columns hold."""
    return datetime.now(UTC).replace(tzinfo=None)


def evidence_expires_at(
    last_state_change_at: datetime,
    source_trace_start_time: datetime,
    trace_ttl_days: int | None,
) -> datetime:
    """When an attempt's evidence expires.

    90 days after its last state change, or the project's raw ``trace_ttl_days`` after
    the source trace's start, whichever is first. No floor: the evidence holds payloads
    copied from that trace, so it ages from the same start. The web app
    (``repairEvidenceExpiresAt``) and the sweep's SQL compute the same instant; a
    shared test vector pins all three.
    """
    by_change = last_state_change_at + timedelta(days=RETENTION_DAYS)
    if trace_ttl_days is None or trace_ttl_days <= 0:
        return by_change
    return min(by_change, source_trace_start_time + timedelta(days=trace_ttl_days))


def _check_id(value: str, what: str) -> str:
    if not isinstance(value, str) or not _ID_RE.match(value):
        raise ValueError(f"{what} must be a plain identifier")
    return value


def evidence_prefix(project_id: str, attempt_id: str) -> str:
    """The prefix holding one attempt's objects."""
    project = _check_id(project_id, "project id")
    attempt = _check_id(attempt_id, "attempt id")
    return f"{REPAIR_EVIDENCE_PREFIX}{project}/{attempt}/"


def evidence_key(project_id: str, attempt_id: str, kind: str) -> str:
    """The one key an attempt's evidence of ``kind`` is stored at.

    Raises:
        ValueError: An id that is not a plain identifier, or an unknown kind.
    """
    if kind not in EVIDENCE_KINDS:
        raise ValueError("unknown evidence kind")
    return evidence_prefix(project_id, attempt_id) + kind


def parse_evidence_key(key: str) -> tuple[str, str, str] | None:
    """``(project_id, attempt_id, kind)`` of a key in the scheme, else None."""
    if not key.startswith(REPAIR_EVIDENCE_PREFIX):
        return None
    parts = key[len(REPAIR_EVIDENCE_PREFIX) :].split("/")
    if len(parts) != 3:
        return None
    project_id, attempt_id, kind = parts
    if not (_ID_RE.match(project_id) and _ID_RE.match(attempt_id) and kind in EVIDENCE_KINDS):
        return None
    return project_id, attempt_id, kind


class RepairEvidenceError(Exception):
    """A refused evidence read or write, with the HTTP status the route answers."""

    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


@dataclass(frozen=True)
class AttemptRecord:
    """What evidence access needs to know about an attempt in a live project."""

    evidence_expired_at: datetime | None
    last_state_change_at: datetime
    source_trace_start_time: datetime
    trace_ttl_days: int | None

    def expired(self, now: datetime) -> bool:
        if self.evidence_expired_at is not None:
            return True
        expires = evidence_expires_at(
            self.last_state_change_at, self.source_trace_start_time, self.trace_ttl_days
        )
        return expires <= now


@dataclass(frozen=True)
class ReceiptRecord:
    kind: str
    sha256: str
    size_bytes: int
    content_type: str
    object_key: str
    exit_code: int | None
    expired_at: datetime | None


@dataclass(frozen=True)
class NewReceipt:
    attempt_id: str
    kind: str
    sha256: str
    size_bytes: int
    content_type: str
    object_key: str
    exit_code: int | None
    create_time: datetime


@dataclass(frozen=True)
class WriteResult:
    kind: str
    sha256: str
    size_bytes: int
    exit_code: int | None
    created: bool


class EvidenceStore(Protocol):
    """The database side of evidence access; ``RepairEvidenceStore`` is the real one."""

    def attempt_for_write(self, project_id: str, attempt_id: str) -> AttemptRecord | None: ...

    def receipt(self, attempt_id: str, kind: str) -> ReceiptRecord | None: ...

    def insert_receipt(self, receipt: NewReceipt) -> bool: ...

    def receipt_for_read(
        self, project_id: str, attempt_id: str, kind: str
    ) -> tuple[ReceiptRecord, AttemptRecord] | None: ...


class ObjectStore(Protocol):
    def put_object_if_absent(self, s3_key: str, body: bytes, content_type: str) -> bool: ...

    def get_object_stream(self, s3_key: str) -> Any: ...


class RepairEvidenceStore:
    """Postgres access for repair evidence: one short connection per call."""

    def __init__(self, database_url: str | None = None) -> None:
        self._database_url = database_url

    @contextmanager
    def connect(self) -> Iterator[Any]:
        conn = psycopg2.connect(self._database_url or settings.database_url, **PG_CONNECT_OPTIONS)
        try:
            yield conn
        finally:
            conn.close()

    def attempt_for_write(self, project_id: str, attempt_id: str) -> AttemptRecord | None:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT a.evidence_expired_at, a.last_state_change_at, "
                "a.source_trace_start_time, p.trace_ttl_days "
                "FROM repair_attempts a JOIN projects p ON p.id = a.project_id "
                "WHERE a.id = %s AND a.project_id = %s AND p.delete_time IS NULL",
                (attempt_id, project_id),
            )
            row = cur.fetchone()
        return AttemptRecord(*row) if row else None

    def receipt(self, attempt_id: str, kind: str) -> ReceiptRecord | None:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT kind, sha256, size_bytes, content_type, object_key, exit_code, expired_at "
                "FROM repair_receipts WHERE attempt_id = %s AND kind = %s",
                (attempt_id, kind),
            )
            row = cur.fetchone()
        return ReceiptRecord(*row) if row else None

    def insert_receipt(self, receipt: NewReceipt) -> bool:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                "INSERT INTO repair_receipts (id, attempt_id, kind, sha256, size_bytes, "
                "content_type, object_key, exit_code, create_time) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) "
                "ON CONFLICT (attempt_id, kind) DO NOTHING RETURNING id",
                (
                    uuid.uuid4().hex,
                    receipt.attempt_id,
                    receipt.kind,
                    receipt.sha256,
                    receipt.size_bytes,
                    receipt.content_type,
                    receipt.object_key,
                    receipt.exit_code,
                    receipt.create_time,
                ),
            )
            inserted = cur.fetchone() is not None
            conn.commit()
        return inserted

    def receipt_for_read(
        self, project_id: str, attempt_id: str, kind: str
    ) -> tuple[ReceiptRecord, AttemptRecord] | None:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT r.kind, r.sha256, r.size_bytes, r.content_type, r.object_key, "
                "r.exit_code, r.expired_at, "
                "a.evidence_expired_at, a.last_state_change_at, a.source_trace_start_time, "
                "p.trace_ttl_days "
                "FROM repair_receipts r "
                "JOIN repair_attempts a ON a.id = r.attempt_id "
                "JOIN projects p ON p.id = a.project_id "
                "WHERE r.attempt_id = %s AND r.kind = %s AND a.project_id = %s "
                "AND p.delete_time IS NULL",
                (attempt_id, kind, project_id),
            )
            row = cur.fetchone()
        if not row:
            return None
        return ReceiptRecord(*row[:7]), AttemptRecord(*row[7:])

    def due_attempts(
        self, now: datetime, limit: int, skip: Iterable[str] = ()
    ) -> list[tuple[str, str]]:
        """``(project_id, attempt_id)`` of attempts whose evidence should go.

        Due: evidence not yet expired, and the project is soft-deleted, or the
        ``evidence_expires_at`` instant has passed: 90 days after the last state
        change, or the source trace's start plus the project's raw
        ``trace_ttl_days`` (read now), whichever is first. Soft-deleted projects come
        first, then the longest expired; ``skip`` leaves out attempts already tried.
        """
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT a.project_id, a.id FROM repair_attempts a "
                "JOIN projects p ON p.id = a.project_id "
                "WHERE a.evidence_expired_at IS NULL "
                "AND NOT (a.id = ANY(%(skip)s::varchar[])) "
                "AND (p.delete_time IS NOT NULL "
                "OR a.last_state_change_at <= %(now)s - make_interval(days => %(days)s) "
                "OR (p.trace_ttl_days > 0 AND a.source_trace_start_time "
                "<= %(now)s - make_interval(days => p.trace_ttl_days))) "
                "ORDER BY p.delete_time IS NULL, "
                "LEAST(a.last_state_change_at + make_interval(days => %(days)s), "
                "CASE WHEN p.trace_ttl_days > 0 THEN a.source_trace_start_time "
                "+ make_interval(days => p.trace_ttl_days) END), a.id "
                "LIMIT %(limit)s",
                {"now": now, "days": RETENTION_DAYS, "limit": limit, "skip": list(skip)},
            )
            return [(project_id, attempt_id) for project_id, attempt_id in cur.fetchall()]

    def mark_evidence_expired(self, attempt_id: str, now: datetime) -> bool:
        """Record that an attempt's objects are gone, in one transaction.

        Its receipts get ``expired_at``; the attempt gets ``evidence_expired_at`` and a
        new row version, so a caller holding the old version can no longer advance or
        approve it. An attempt waiting on a person or a next stage moves to
        ``expired``; a running or finished one keeps its state.

        Returns:
            bool: False if another sweep marked it first.
        """
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                "UPDATE repair_receipts SET expired_at = %s "
                "WHERE attempt_id = %s AND expired_at IS NULL",
                (now, attempt_id),
            )
            cur.execute(
                "UPDATE repair_attempts SET evidence_expired_at = %(now)s, "
                "row_version = row_version + 1, "
                "state = CASE WHEN state = ANY(%(states)s) THEN 'expired' ELSE state END, "
                "state_reason = CASE WHEN state = ANY(%(states)s) "
                "THEN 'evidence_expired' ELSE state_reason END, "
                "last_state_change_at = CASE WHEN state = ANY(%(states)s) "
                "THEN %(now)s ELSE last_state_change_at END "
                "WHERE id = %(id)s AND evidence_expired_at IS NULL",
                {"now": now, "states": list(SWEEP_EXPIRES_STATES), "id": attempt_id},
            )
            marked = cur.rowcount == 1
            conn.commit()
        return marked

    def mark_receipts_expired(self, pairs: list[tuple[str, str]], now: datetime) -> int:
        """Mark these attempts' remaining receipts expired, once their objects are gone.

        Each attempt is named with its project, as its storage key does, so a key under
        another project never marks the attempt that really has that id.

        Returns:
            int: How many receipts were marked.
        """
        if not pairs:
            return 0
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                "UPDATE repair_receipts r SET expired_at = %s FROM repair_attempts a "
                "WHERE a.id = r.attempt_id AND (a.project_id, a.id) IN %s "
                "AND r.expired_at IS NULL",
                (now, tuple(pairs)),
            )
            marked = cur.rowcount
            conn.commit()
        return marked

    def live_attempts(self, pairs: list[tuple[str, str]]) -> set[tuple[str, str]]:
        """Which ``(project_id, attempt_id)`` pairs still own their evidence.

        A pair does when the attempt exists in that project, the project is not
        soft-deleted, and the attempt's evidence has not expired.
        """
        live: set[tuple[str, str]] = set()
        with self.connect() as conn, conn.cursor() as cur:
            for start in range(0, len(pairs), 1000):
                batch = pairs[start : start + 1000]
                cur.execute(
                    "SELECT a.project_id, a.id FROM repair_attempts a "
                    "JOIN projects p ON p.id = a.project_id "
                    "WHERE a.id = ANY(%s) AND p.delete_time IS NULL "
                    "AND a.evidence_expired_at IS NULL",
                    ([attempt_id for _, attempt_id in batch],),
                )
                live.update((project_id, attempt_id) for project_id, attempt_id in cur.fetchall())
        return live & set(pairs)


def get_repair_evidence_store() -> RepairEvidenceStore:
    return RepairEvidenceStore()


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read_object(s3: ObjectStore, key: str, limit: int) -> bytes | None:
    """The object's bytes, reading at most ``limit + 1`` so an oversized one shows."""
    stream = s3.get_object_stream(key)
    if stream is None:
        return None
    try:
        return stream.body.read(limit + 1)
    finally:
        stream.body.close()


# Conditional puts that found a write to the same key in flight, before giving up.
_PUT_ATTEMPTS = 3


def _conflicting_write(error: ClientError) -> bool:
    """Whether a conditional put lost to another write to the same key still in flight.

    S3 answers 409 ``ConditionalRequestConflict`` there (MinIO answers 412 instead).
    """
    status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    code = error.response.get("Error", {}).get("Code")
    return status == 409 or code == "ConditionalRequestConflict"


def _store_once(
    s3: ObjectStore, key: str, body: bytes, content_type: str, digest: str, kind: str
) -> None:
    """Store ``body`` at ``key`` unless the key already holds exactly these bytes.

    The key is taken (412) or contended (409) when another write got there first, or
    an earlier write stopped before recording its receipt. Only the same bytes may
    complete it, and nothing is ever overwritten. A contended key that holds nothing
    yet is tried again a few times.

    Raises:
        RepairEvidenceError: 409 the key holds other bytes; 503 it stayed contended.
    """
    for _ in range(_PUT_ATTEMPTS):
        try:
            if s3.put_object_if_absent(key, body, content_type):
                return
        except ClientError as e:
            if not _conflicting_write(e):
                raise
        stored = _read_object(s3, key, MAX_EVIDENCE_BYTES)
        if stored is None:
            continue
        if _sha256(stored) != digest:
            raise RepairEvidenceError(409, f"{kind} already holds other evidence")
        return
    raise RepairEvidenceError(503, f"{kind} could not be stored: the key stayed contended")


def write_evidence(
    store: EvidenceStore,
    s3: ObjectStore,
    project_id: str,
    attempt_id: str,
    kind: str,
    body: bytes,
    exit_code: int | None,
    now: datetime,
) -> WriteResult:
    """Store one evidence object once and record its receipt.

    The attempt must exist in that project, the project must not be soft-deleted,
    and its evidence must not have expired. Writing the bytes and exit code already
    recorded for the kind is a no-op; anything else for a kind already stored, or an
    object already at the key with other bytes, is refused.

    Raises:
        RepairEvidenceError: 404 no such attempt in a live project; 409 the kind holds
            other evidence; 410 the attempt's evidence expired; 413 too large; 422 an
            exit code on a kind that is not process output, or a bad id or kind; 503 the
            key stayed contended by another write.
    """
    try:
        key = evidence_key(project_id, attempt_id, kind)
    except ValueError as e:
        raise RepairEvidenceError(422, str(e)) from None
    if exit_code is not None:
        if kind not in OUTPUT_KINDS:
            raise RepairEvidenceError(422, f"{kind} carries no exit code")
        if not _EXIT_CODE_MIN <= exit_code <= _EXIT_CODE_MAX:
            raise RepairEvidenceError(422, "exit code must be a 32-bit integer")
    if len(body) > MAX_EVIDENCE_BYTES:
        raise RepairEvidenceError(413, "evidence object is too large")

    attempt = store.attempt_for_write(project_id, attempt_id)
    if attempt is None:
        raise RepairEvidenceError(404, "repair attempt not found")
    if attempt.expired(now):
        raise RepairEvidenceError(410, "the attempt's evidence has expired")

    digest = _sha256(body)

    def recorded(existing: ReceiptRecord) -> WriteResult:
        if existing.sha256 != digest or existing.exit_code != exit_code:
            raise RepairEvidenceError(409, f"{kind} already holds other evidence")
        return WriteResult(kind, digest, len(body), exit_code, created=False)

    existing = store.receipt(attempt_id, kind)
    if existing is not None:
        return recorded(existing)

    _store_once(s3, key, body, CONTENT_TYPES[kind], digest, kind)

    inserted = store.insert_receipt(
        NewReceipt(
            attempt_id=attempt_id,
            kind=kind,
            sha256=digest,
            size_bytes=len(body),
            content_type=CONTENT_TYPES[kind],
            object_key=key,
            exit_code=exit_code,
            create_time=now,
        )
    )
    if not inserted:
        # A concurrent write recorded the kind first.
        raced = store.receipt(attempt_id, kind)
        if raced is None:
            raise RepairEvidenceError(409, f"{kind} could not be recorded")
        return recorded(raced)
    logger.info(
        "repair evidence stored: project=%s attempt=%s kind=%s bytes=%d",
        project_id,
        attempt_id,
        kind,
        len(body),
    )
    return WriteResult(kind, digest, len(body), exit_code, created=True)


def read_evidence(
    store: EvidenceStore,
    s3: ObjectStore,
    project_id: str,
    attempt_id: str,
    kind: str,
    expected_sha256: str | None,
    now: datetime,
) -> tuple[bytes, str, str]:
    """One evidence object's bytes, digest and content type, checked against its receipt.

    Raises:
        RepairEvidenceError: 404 no receipt in a live project or no object; 409 the
            receipt's digest is not ``expected_sha256``; 410 expired; 500 the stored
            object does not match its receipt.
    """
    try:
        key = evidence_key(project_id, attempt_id, kind)
    except ValueError as e:
        raise RepairEvidenceError(422, str(e)) from None
    found = store.receipt_for_read(project_id, attempt_id, kind)
    if found is None:
        raise RepairEvidenceError(404, "evidence not found")
    receipt, attempt = found
    if receipt.expired_at is not None or attempt.expired(now):
        raise RepairEvidenceError(410, "the evidence has expired")
    if expected_sha256 is not None and expected_sha256 != receipt.sha256:
        raise RepairEvidenceError(409, "the evidence is not the expected digest")
    if receipt.object_key != key:
        logger.error("repair receipt points outside its key: attempt=%s kind=%s", attempt_id, kind)
        raise RepairEvidenceError(500, "stored evidence failed its integrity check")
    data = _read_object(s3, key, receipt.size_bytes)
    if data is None:
        raise RepairEvidenceError(404, "evidence object not found")
    if len(data) != receipt.size_bytes or _sha256(data) != receipt.sha256:
        logger.error("repair evidence digest mismatch: attempt=%s kind=%s", attempt_id, kind)
        raise RepairEvidenceError(500, "stored evidence failed its integrity check")
    return data, receipt.sha256, receipt.content_type
