"""Public traces endpoint for OTEL ingestion.

This endpoint receives OTLP trace data from SDKs and:
1. Stores the request body to S3/MinIO exactly as received (durable buffer)
2. Enqueues a Celery task with S3 reference for async processing

The endpoint accepts OTLP protobuf format only:
- application/x-protobuf: Stored as sent; the ingest worker decodes it

Authentication is via API key in the Authorization header:
    Authorization: Bearer <api_key>
"""

import asyncio
import logging
import uuid
from datetime import UTC, datetime

from botocore.exceptions import ClientError
from fastapi import APIRouter, HTTPException, Request, Response, status
from pydantic import BaseModel

from ee.license import is_billing_enabled
from rest.rate_limit import key_ingest, limiter, resolve_limit

# KeyAuth is defined in the shared public deps module so read routes don't import
# it from this ingestion endpoint. Re-exported here for backward compatibility.
from rest.routers.public.deps import (
    AuthResult,
    KeyAuth,
    KeyStampedAuth,
    authenticate_api_key,
)
from rest.routers.public.request_body import read_capped_body
from rest.services.s3 import get_s3_service, is_missing_bucket
from shared.bounded_gzip import GzipTooLargeError, iter_gunzip
from shared.config import settings
from worker.ingest_tasks import process_s3_traces

__all__ = ["AuthResult", "KeyAuth", "authenticate_api_key", "router"]

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/public/traces", tags=["Traces"])


# Ingest shares the workspace/plan stamping wrapper with the public read routes
# (defined in deps); the limiter keys ingest by its own bucket via ``key_ingest``.
IngestAuth = KeyStampedAuth

# How long an exporter should wait before resending a batch that could not be
# stored or queued.
_RETRY_AFTER_SECONDS = 5


def _body_too_large(detail: str) -> HTTPException:
    """Log and build the 413 for a body over one of the ingest size limits."""
    logger.warning(f"Refused trace ingest request: {detail}")
    return HTTPException(status_code=status.HTTP_413_CONTENT_TOO_LARGE, detail=detail)


def _is_gzipped(content_encoding: str) -> bool:
    """Read ``Content-Encoding``, refusing any coding the worker can't undo.

    The body is stored as sent and only the worker decodes it, from the key's
    suffix, so the only codings accepted are none and a single gzip layer
    (``x-gzip`` is the same coding). Anything else would be stored only to fail
    in the worker, so it gets 400 here, which an exporter does not retry.

    Args:
        content_encoding (str): The request's ``Content-Encoding`` lines joined
            with commas, or "".

    Returns:
        bool: True for gzip, False for no coding.

    Raises:
        HTTPException: 400 for any other coding.
    """
    codings = [c.strip().lower() for c in content_encoding.split(",")]
    codings = [c for c in codings if c and c != "identity"]
    if not codings:
        return False
    if codings in (["gzip"], ["x-gzip"]):
        return True
    logger.warning(f"Refused trace ingest request with Content-Encoding {content_encoding!r}")
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Content-Encoding must be gzip or omitted",
    )


# The ingest steps below block (zlib, S3, the Redis broker), so the route runs each
# in a thread with ``asyncio.to_thread``: on the event loop, one slow call would
# stall every other request this process serves.


def _check_gzip(body: bytes, max_bytes: int) -> None:
    """Unzip ``body`` within ``max_bytes``, only counting the output; run in a thread.

    Raises whatever ``iter_gunzip`` raises: ``GzipTooLargeError`` past the cap,
    another error for gzip that is invalid or truncated.
    """
    for _ in iter_gunzip(body, max_bytes):
        pass


def _stage_batch(s3_key: str, body: bytes) -> None:
    """Store the request body as received; run in a thread.

    The bucket is checked once per process (see ``S3Service.ensure_bucket_exists``),
    so if it was deleted since, the upload fails with a missing bucket: the bucket is
    then checked, created if missing, and the upload tried once more.
    """
    s3_service = get_s3_service()
    s3_service.ensure_bucket_exists()
    try:
        s3_service.upload_bytes(s3_key, body, content_type="application/x-protobuf")
    except ClientError as e:
        if not is_missing_bucket(e):
            raise
        logger.warning("Bucket missing while staging %s; checking it again", s3_key)
        s3_service.ensure_bucket_exists(recheck=True)
        s3_service.upload_bytes(s3_key, body, content_type="application/x-protobuf")


def _queue_batch(s3_key: str, project_id: str, received_at: str) -> None:
    """Queue ``process_s3_traces`` for a staged batch; run in a thread.

    ``ignore_result`` because nothing reads the task's result: without it Celery
    subscribes to the result backend before it publishes, and while Redis is down
    that subscription alone retries for about 20 seconds before the call fails.
    """
    process_s3_traces.apply_async(
        kwargs={"s3_key": s3_key, "project_id": project_id, "received_at": received_at},
        ignore_result=True,
    )


class IngestResponse(BaseModel):
    """Response for trace ingestion."""

    status: str
    file_key: str


@router.post("", response_model=IngestResponse, operation_id="ingest_traces")
@limiter.limit(resolve_limit, key_func=key_ingest)
async def ingest_traces(
    request: Request,
    response: Response,
    auth: IngestAuth,
):
    """Ingest OTLP trace data.

    Accepts OTLP protobuf format only (optionally gzip compressed).
    The body is stored in S3 exactly as received and decoded asynchronously,
    so a 200 means the batch was stored and queued, not that it decoded.

    S3 path: events/ingest/{project_id}/{yyyy}/{mm}/{dd}/{hh}/{uuid}.pb.gz
    (``.pb`` when the body is not gzip-compressed)

    Size limits: by default the body may be at most 16 MiB as sent and 32 MiB
    once unzipped. A larger request gets 413.

    Headers:
        Authorization: Bearer <api_key>
        Content-Encoding: gzip (optional; any other coding gets 400)
        Content-Type: application/x-protobuf

    Body:
        OTLP trace data in protobuf format
    """
    # The batch's rows are versioned by when it arrived, so of two versions of a
    # span the one sent later wins whatever order the worker processes them in.
    received_at = datetime.now(UTC)

    # Check if ingestion is blocked (free plan limit exceeded)
    # This flag is updated hourly by the billing worker
    # Skip enforcement when billing is disabled (e.g. self-hosted)
    if is_billing_enabled() and auth.ingestion_blocked:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail="Free plan limit exceeded. Please upgrade to continue.",
        )

    project_id = auth.project_id

    # Validate Content-Type before reading body
    # Accept exactly 'application/x-protobuf' and variants with parameters
    content_type = request.headers.get("content-type")
    if not content_type:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Content-Type must be application/x-protobuf",
        )
    # handle parameters like 'application/x-protobuf; charset=utf-8'
    mime = content_type.split(";", 1)[0].strip().lower()
    if mime != "application/x-protobuf":
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Content-Type must be application/x-protobuf",
        )

    # Validate Content-Encoding before reading body too. Repeated header lines are
    # one list of codings, so they are read together.
    gzipped = _is_gzipped(", ".join(request.headers.getlist("content-encoding")))

    # 1. Read body, refusing anything over the request cap
    cap = settings.ingest.max_request_bytes
    body = await read_capped_body(
        request, cap, lambda: _body_too_large(f"Request body exceeds {cap} bytes")
    )

    if not body:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Empty request body",
        )

    # 2. A gzip body must unzip cleanly within the cap. The output is only
    #    counted, never kept: the worker decodes the batch from the body as sent.
    if gzipped:
        try:
            await asyncio.to_thread(_check_gzip, body, settings.ingest.max_unzipped_bytes)
        except GzipTooLargeError as e:
            raise _body_too_large(
                f"Decompressed request body exceeds {settings.ingest.max_unzipped_bytes} bytes"
            ) from e
        except Exception as e:
            logger.warning(f"Failed to decompress gzip: {e}")
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid gzip payload",
            ) from e

    # 3. Generate S3 key (time-partitioned); the suffix tells the worker the format
    file_id = str(uuid.uuid4())
    suffix = ".pb.gz" if gzipped else ".pb"
    s3_key = (
        f"events/ingest/{project_id}/"
        f"{received_at.year}/{received_at.month:02d}/{received_at.day:02d}/"
        f"{received_at.hour:02d}/{file_id}{suffix}"
    )

    # 4. Upload the body to S3 exactly as received
    try:
        await asyncio.to_thread(_stage_batch, s3_key, body)
        logger.info(f"Stored OTLP batch to {s3_key} for project {project_id}")
    except Exception as e:
        # The batch was not queued, so it only survives if the exporter sends it
        # again. OTLP exporters retry a 503 and must not retry a 500. The storage
        # client's error can name internal endpoints, so it is logged here and
        # kept out of the response.
        logger.error(f"Failed to upload OTLP batch to S3 for {s3_key}: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Could not store the batch. Retry shortly.",
            headers={"Retry-After": str(_RETRY_AFTER_SECONDS)},
        ) from e

    # 5. Enqueue Celery task for async processing (S3 reference only, not full payload)
    try:
        await asyncio.to_thread(_queue_batch, s3_key, project_id, received_at.isoformat())
        logger.info(f"Enqueued Celery task for {s3_key}")
    except Exception as e:
        # Only a queued task ever reads the staged object, so answering 200 here
        # would drop the batch. A 503 makes the exporter send it again; the staged
        # copy is left where it is and never processed.
        logger.error(f"Failed to enqueue Celery task for {s3_key}: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Could not queue the batch for processing. Retry shortly.",
            headers={"Retry-After": str(_RETRY_AFTER_SECONDS)},
        ) from e

    # 6. Return success (async processing happens in background)
    return IngestResponse(status="ok", file_key=s3_key)
