"""Host-only routes for repair evidence: write once, read back checked, sweep daily.

Called by TraceRoot's own services (the worker and the agent service), never by a
browser or a repair sandbox: every route needs the internal secret. The storage key
is built here from the validated path; callers cannot name a key, a bucket or a path.
See ``rest.services.repair_evidence`` and ``rest.services.repair_evidence_sweep``.
"""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict
from starlette.concurrency import run_in_threadpool

from rest.routers.internal.auth import verify_internal_secret
from rest.routers.public.request_body import read_capped_body
from rest.services import repair_evidence as evidence
from rest.services.repair_evidence import (
    ID_PATTERN,
    SHA256_PATTERN,
    EvidenceKind,
    RepairEvidenceError,
    get_repair_evidence_store,
)
from rest.services.repair_evidence_sweep import RedisSweepCursor, sweep
from rest.services.s3 import get_s3_service

router = APIRouter()

ProjectId = Annotated[str, Path(pattern=ID_PATTERN, max_length=128)]
AttemptId = Annotated[str, Path(pattern=ID_PATTERN, max_length=128)]


class RepairEvidenceWriteResponse(BaseModel):
    kind: str
    sha256: str
    size_bytes: int
    exit_code: int | None
    created: bool


def _http_error(error: RepairEvidenceError) -> HTTPException:
    return HTTPException(status_code=error.status, detail=error.detail)


@router.put(
    "/repair-evidence/{project_id}/{attempt_id}/{kind}",
    response_model=RepairEvidenceWriteResponse,
    dependencies=[Depends(verify_internal_secret)],
)
async def put_repair_evidence(
    request: Request,
    project_id: ProjectId,
    attempt_id: AttemptId,
    kind: EvidenceKind,
    exit_code: Annotated[int | None, Query(ge=-(2**31), le=2**31 - 1)] = None,
) -> RepairEvidenceWriteResponse:
    """Store one evidence object for an attempt, once.

    The body is the object's bytes, as they are (any Content-Type sent is ignored).
    ``exit_code`` is the raw exit code of the process whose output this is, and only
    output kinds take one. The same bytes again answer ``created: false``; other
    bytes for a kind already stored answer 409.
    """
    if exit_code is not None and kind not in evidence.OUTPUT_KINDS:
        raise HTTPException(status_code=422, detail=f"{kind} carries no exit code")
    body = await read_capped_body(
        request,
        evidence.MAX_EVIDENCE_BYTES,
        lambda: HTTPException(status_code=413, detail="evidence object is too large"),
    )
    try:
        result = await run_in_threadpool(
            evidence.write_evidence,
            get_repair_evidence_store(),
            get_s3_service(),
            project_id,
            attempt_id,
            kind,
            body,
            exit_code,
            evidence.utc_now(),
        )
    except RepairEvidenceError as e:
        raise _http_error(e) from None
    return RepairEvidenceWriteResponse(**result.__dict__)


@router.get(
    "/repair-evidence/{project_id}/{attempt_id}/{kind}",
    dependencies=[Depends(verify_internal_secret)],
    response_class=Response,
)
def get_repair_evidence(
    project_id: ProjectId,
    attempt_id: AttemptId,
    kind: EvidenceKind,
    sha256: Annotated[str | None, Query(pattern=SHA256_PATTERN)] = None,
) -> Response:
    """One evidence object's bytes, after checking them against the receipt.

    With ``sha256``, the receipt must carry that digest (409 otherwise). The answer's
    ``X-Evidence-Sha256`` header is the digest the bytes were checked against.
    """
    try:
        data, digest, content_type = evidence.read_evidence(
            get_repair_evidence_store(),
            get_s3_service(),
            project_id,
            attempt_id,
            kind,
            sha256,
            evidence.utc_now(),
        )
    except RepairEvidenceError as e:
        raise _http_error(e) from None
    return Response(
        content=data,
        media_type=content_type,
        headers={"X-Evidence-Sha256": digest, "Cache-Control": "no-store"},
    )


class RepairEvidenceSweepRequest(BaseModel):
    # Deleted evidence cannot be recovered, so a caller must say which it wants: a
    # missing body, a missing dry_run or a misspelled key is refused.
    model_config = ConfigDict(extra="forbid")
    dry_run: bool


class RepairEvidenceSweepResponse(BaseModel):
    dry_run: bool
    expired_attempts: int
    deleted_objects: int
    failed_attempts: int
    expiry_incomplete: bool
    orphan_objects: int
    failed_objects: int
    unrecognized_keys: int
    orphans_incomplete: bool
    orphan_listing_failed: bool
    orphan_settle_failed: bool


def get_sweep_cursor() -> RedisSweepCursor:
    return RedisSweepCursor()


@router.post(
    "/repair-evidence/sweep",
    response_model=RepairEvidenceSweepResponse,
    dependencies=[Depends(verify_internal_secret)],
)
def sweep_repair_evidence(body: RepairEvidenceSweepRequest) -> RepairEvidenceSweepResponse:
    """Delete expired repair evidence, then objects no live attempt owns.

    Evidence expires 90 days after its attempt's last state change, or the project's
    raw ``trace_ttl_days`` after its source trace's start, whichever is first; at once
    when the project is soft-deleted. Current objects are deleted before their
    receipts are marked expired (on a versioned bucket, older versions need a bucket
    lifecycle rule). The orphan pass resumes where the last sweep stopped.
    """
    report = sweep(
        get_repair_evidence_store(),
        get_s3_service(),
        evidence.utc_now(),
        dry_run=body.dry_run,
        cursor=get_sweep_cursor(),
    )
    return RepairEvidenceSweepResponse(**report.__dict__)
