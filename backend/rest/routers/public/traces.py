"""Public traces endpoint for OTEL ingestion.

This endpoint receives OTLP trace data from SDKs and:
1. Stores the request body to S3/MinIO exactly as received (durable buffer)
2. Enqueues a Celery task with S3 reference for async processing

The endpoint accepts OTLP protobuf format only:
- application/x-protobuf: Stored as sent; the ingest worker decodes it

Authentication is via API key in the Authorization header:
    Authorization: Bearer <api_key>
"""

import logging
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, HTTPException, Request, Response, status
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceResponse,
)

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
from rest.services.s3 import get_s3_service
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


# The staged object's key used to ride in a JSON body; it now rides in this
# header, because the body itself is the OTLP protobuf response (see below).
FILE_KEY_HEADER = "X-TraceRoot-File-Key"


@router.post("", operation_id="ingest_traces")
@limiter.limit(resolve_limit, key_func=key_ingest)
async def ingest_traces(
    request: Request,
    response: Response,
    auth: IngestAuth,
):
    """Ingest OTLP trace data.

    Accepts OTLP protobuf format only (optionally gzip compressed).
    The body is stored in S3 exactly as received and decoded asynchronously,
    so a 200 means the batch was stored and queued, not that it decoded. The
    200 body is an empty OTLP ``ExportTraceServiceResponse`` protobuf, as the
    OTLP/HTTP spec requires the response to match the request content type;
    the staged object's key is in the ``X-TraceRoot-File-Key`` header.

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
            for _ in iter_gunzip(body, settings.ingest.max_unzipped_bytes):
                pass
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
        s3_service = get_s3_service()
        s3_service.ensure_bucket_exists()
        s3_service.upload_bytes(s3_key, body, content_type="application/x-protobuf")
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
        process_s3_traces.delay(
            s3_key=s3_key, project_id=project_id, received_at=received_at.isoformat()
        )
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

    # 6. Return success (async processing happens in background). The OTLP/HTTP
    # spec requires the response to use the request's content type, and
    # exporters decode the body as an ExportTraceServiceResponse: a JSON body
    # here logs a deserialization warning in strict exporters and reads as a
    # failed delivery in stricter clients (#4586). An empty message is a full
    # success (no partial_success), which is the truth at this point: the
    # batch is stored and queued, and decode failures surface in the worker.
    return Response(
        content=ExportTraceServiceResponse().SerializeToString(),
        media_type="application/x-protobuf",
        headers={FILE_KEY_HEADER: s3_key},
    )
