"""Internal OTLP trace ingest (internal self-traces: detector, agent)."""

import logging
import re
import zlib
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from google.protobuf.message import DecodeError

from db.clickhouse.client import get_clickhouse_client
from rest.routers.internal.auth import verify_internal_secret
from rest.routers.public.request_body import read_capped_body
from shared.bounded_gzip import GzipTooLargeError, gunzip
from shared.config import settings
from shared.otlp import decode_otlp_protobuf
from worker.batch_budget import BudgetExceededError, check_batch_budget
from worker.detector_transform import UnattributableSpanError, transform_detector_traces

logger = logging.getLogger(__name__)

router = APIRouter()

_TRACE_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_SPAN_ID_RE = re.compile(r"^[0-9a-f]{16}$")

# Which source each internal path stores its records under. Fixed on the
# server and chosen by the path the caller reached: no header and no payload
# field can change it, and the two internal writers are told apart without a
# second credential to configure and rotate (design: decision 2).
_PLATFORM_SOURCE = "detector"
_AGENT_SOURCE = "agent"


@router.post("/traces", dependencies=[Depends(verify_internal_secret)])
async def ingest_internal_traces(
    request: Request,
    project_id: str | None = Query(
        default=None, description="Fallback project for spans without a per-span attribute"
    ),
    x_project_id: Annotated[str | None, Header()] = None,
) -> dict:
    """Ingest the platform's self-traces as OTLP protobuf into ClickHouse (source `detector`).

    Trusted, internal-only counterpart of the public OTLP ingest: the worker
    posts here with the internal secret, spans run through the internal-only
    multi-project wrapper (which calls the same transform as customer traffic,
    once per project group), and the rows are inserted in-process — no S3 hop and
    no detection enqueue, so a detector can never scan its own emission. Spans are inserted before the trace row
    so a partial failure cannot leave a trace row that points at missing
    spans. Every record is force-stamped with this path's source, regardless of
    payload content; the agent service posts to `/traces/agent` instead.

    Project attribution is per-span and primary: the worker serves every
    project off one queue, so each span carries its own
    ``traceroot.project_id`` attribute. The request-level project id (header
    or query) is only a fallback for spans without the attribute.

    Args:
        request (Request): Raw request; body is OTLP protobuf, optionally
            gzip-compressed (Content-Encoding: gzip).
        project_id (str | None): Fallback project for spans without a
            per-span attribute, as a query parameter; trusted because the
            route is secret-gated.
        x_project_id (str | None): Same, as the X-Project-Id header. The
            header wins when both are given. Optional — a batch whose every
            span carries the per-span attribute needs neither.

    Returns:
        dict: ``{"ok": True}`` on success.

    Raises:
        HTTPException: 400 on an empty body, an undecodable payload, a span
            with neither a per-span project attribute nor a request-level
            fallback, a trace id that is not exactly 32 lowercase hex chars,
            or a span/parent id that is present but not exactly 16.
    """
    return await _ingest(request, x_project_id or project_id, _PLATFORM_SOURCE)


async def _ingest(request: Request, fallback_project_id: str | None, source: str) -> dict:
    """Decode, validate, stamp `source` and insert one internal OTLP batch.

    Args:
        request (Request): Raw request; body is OTLP protobuf, optionally gzip-compressed.
        fallback_project_id (str | None): Project for spans without a per-span attribute.
        source (str): The value every record is stored under — the route's, never the payload's.

    Returns:
        dict: ``{"ok": True}`` on success.
    """
    request_cap = settings.ingest.max_request_bytes
    body = await read_capped_body(
        request,
        request_cap,
        lambda: HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"Request body exceeds {request_cap} bytes",
        ),
    )
    if not body:
        raise HTTPException(status_code=400, detail="Empty request body")

    if "gzip" in request.headers.get("content-encoding", "").lower():
        unzipped_cap = settings.ingest.max_unzipped_bytes
        try:
            body = gunzip(body, unzipped_cap)
        except GzipTooLargeError:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail=f"Decompressed request body exceeds {unzipped_cap} bytes",
            ) from None
        except (OSError, EOFError, zlib.error) as e:
            # The only caller is our own worker tracer, so this means a bug
            # on our side — leave a breadcrumb (never the payload).
            logger.warning("Internal trace ingest: invalid gzip body: %s", e)
            raise HTTPException(status_code=400, detail="Invalid gzip body") from None

    # Bound the number of objects created by protobuf decoding before building
    # the decoded Python object graph. This is the same structural budget used
    # by staged public ingestion.
    try:
        check_batch_budget(
            body,
            max_spans=settings.ingest.max_spans,
            max_objects=settings.ingest.max_objects,
        )
    except BudgetExceededError as e:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"OTLP batch exceeds structural ingest limits: {e}",
        ) from None
    except DecodeError as e:
        logger.warning("Internal trace ingest: invalid OTLP protobuf structure: %s", e)
        raise HTTPException(status_code=400, detail="Invalid OTLP protobuf") from None

    try:
        otel_data = decode_otlp_protobuf(body)
    except DecodeError as e:
        logger.warning("Internal trace ingest: invalid OTLP protobuf: %s", e)
        raise HTTPException(status_code=400, detail="Invalid OTLP protobuf") from None

    try:
        traces, spans = transform_detector_traces(
            otel_data, fallback_project_id=fallback_project_id
        )
    except UnattributableSpanError as e:
        raise HTTPException(status_code=400, detail=str(e)) from None

    # Defense in depth: client-forced ids are only accepted in internal mode,
    # and even there they must look like real trace ids (dashless run_id).
    trace_ids = {t["trace_id"] for t in traces} | {s["trace_id"] for s in spans}
    for trace_id in trace_ids:
        if not _TRACE_ID_RE.match(trace_id):
            raise HTTPException(status_code=400, detail="trace_id must be 32 hex chars")
    for span in spans:
        if not _SPAN_ID_RE.match(span["span_id"]):
            raise HTTPException(status_code=400, detail="span_id must be 16 hex chars")
        parent_span_id = span.get("parent_span_id")
        # None is a root span, and every self-trace has exactly one — the
        # parent id is only constrained when present.
        if parent_span_id is not None and not _SPAN_ID_RE.match(parent_span_id):
            raise HTTPException(
                status_code=400, detail="parent_span_id must be 16 hex chars when present"
            )

    # The marker is a property of WHICH PATH was called, never of the payload:
    # the transform never sets one, and this is the only place a non-'user'
    # source is written.
    for record in (*traces, *spans):
        record["source"] = source

    ch = get_clickhouse_client()
    ch.insert_spans_batch(spans)
    ch.insert_traces_batch(traces)
    return {"ok": True}


@router.post("/traces/agent", dependencies=[Depends(verify_internal_secret)])
async def ingest_agent_traces(
    request: Request,
    project_id: str | None = Query(
        default=None, description="Fallback project for spans without a per-span attribute"
    ),
    x_project_id: Annotated[str | None, Header()] = None,
) -> dict:
    """The same ingest for the agent service's runs, stored under source `agent`.

    A path rather than a parameter, so the label stays the server's: a caller
    reaches one path or the other, and nothing it sends can relabel what it
    wrote. Both paths sit behind the same internal secret — `source` separates
    reading and billing, not privilege, and any process that can reach one path
    can reach the other.

    Args:
        request (Request): Raw request; body is OTLP protobuf, optionally
            gzip-compressed (Content-Encoding: gzip).
        project_id (str | None): Fallback project for spans without a per-span
            attribute, as a query parameter.
        x_project_id (str | None): Same, as the X-Project-Id header; it wins
            when both are given.

    Returns:
        dict: ``{"ok": True}`` on success.

    Raises:
        HTTPException: As `ingest_internal_traces`.
    """
    return await _ingest(request, x_project_id or project_id, _AGENT_SOURCE)
