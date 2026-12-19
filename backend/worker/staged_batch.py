"""Load OTLP trace batches staged by the ingest API.

The suffix of a batch's key names its format, whatever prefix the batch is
stored under:

- ``.pb.gz``: a gzip-encoded OTLP protobuf request body, stored as received.
- ``.pb``: an uncompressed OTLP protobuf request body, stored as received.
- ``.otlp.json.gz``: a gzip-encoded OTLP/HTTP JSON request body, stored as received.
- ``.otlp.json``: an uncompressed OTLP/HTTP JSON request body, stored as received.
- ``.json``: legacy, the request already decoded by an older API.

Every format loads to the same dict, so the transform cannot tell them apart.
A JSON body is converted to protobuf and then read like a ``.pb`` body, so the
same budgets apply. A body that doesn't decode raises ``UndecodableBatchError``:
the stored bytes never change, so no later attempt could decode them either.
"""

import zlib
from typing import TYPE_CHECKING, Any

from google.protobuf.message import DecodeError

from shared.bounded_gzip import GzipTooLargeError, gunzip
from shared.config import settings
from shared.otlp import InvalidOtlpJsonError, decode_otlp_protobuf, otlp_json_to_protobuf
from worker.batch_budget import BudgetExceededError, check_batch_budget

if TYPE_CHECKING:  # pragma: no cover - annotation only
    from rest.services.s3 import S3Service


class UndecodableBatchError(ValueError):
    """A staged batch whose stored bytes can never be decoded; retrying can't help."""


def _decode_body(body: bytes, gzipped: bool) -> dict[str, Any]:
    """Decode a raw request body, raising ``UndecodableBatchError`` if it can't be.

    The batch's structure is checked against the ingest budgets before it is
    parsed, since parsing is where the memory goes.
    """
    try:
        if gzipped:
            body = gunzip(body, settings.ingest.max_unzipped_bytes)
        check_batch_budget(body, settings.ingest.max_spans, settings.ingest.max_objects)
        return decode_otlp_protobuf(body)
    except (BudgetExceededError, DecodeError, GzipTooLargeError, zlib.error, EOFError) as e:
        raise UndecodableBatchError(f"{type(e).__name__}: {e}") from e


def _decode_json_body(body: bytes, gzipped: bool) -> dict[str, Any]:
    """Convert a raw OTLP/JSON body to protobuf, then decode it as a ``.pb`` body.

    A JSON body has its own size cap, ``max_json_bytes``, and the span and object
    budgets are checked before ParseDict, so they bound the work JSON adds.
    """
    cap = settings.ingest.max_json_bytes
    try:
        if gzipped:
            body = gunzip(body, cap)
        elif len(body) > cap:
            raise InvalidOtlpJsonError(f"JSON body exceeds {cap} bytes")
        protobuf = otlp_json_to_protobuf(
            body,
            max_spans=settings.ingest.max_spans,
            max_entries=settings.ingest.max_objects,
        )
    except (InvalidOtlpJsonError, GzipTooLargeError, zlib.error, EOFError) as e:
        raise UndecodableBatchError(f"{type(e).__name__}: {e}") from e
    return _decode_body(protobuf, gzipped=False)


def load_staged_batch(s3_service: "S3Service", s3_key: str) -> dict:
    """Download a staged batch and return it as OTLP JSON.

    Args:
        s3_service (S3Service): Service for the bucket the batch is stored in.
        s3_key (str): The staged object's key; its suffix names the format.

    Returns:
        dict: The batch as camelCase OTLP JSON, the form ``MessageToDict`` renders.

    Raises:
        UndecodableBatchError: If the key ends in none of the known suffixes, or a
            ``.pb`` or ``.pb.gz`` body can't be decoded: invalid or truncated gzip,
            gzip that unzips past the ingest limit, a protobuf that doesn't parse,
            or one holding more spans or objects than ``INGEST_MAX_SPANS`` or
            ``INGEST_MAX_OBJECTS`` allow. The original error is its ``__cause__``.
            A failed download raises as it is, since another attempt may succeed.
    """
    # Before the legacy ".json" check: ".otlp.json" also ends in ".json".
    if s3_key.endswith(".otlp.json.gz"):
        return _decode_json_body(s3_service.download_bytes(s3_key), gzipped=True)
    if s3_key.endswith(".otlp.json"):
        return _decode_json_body(s3_service.download_bytes(s3_key), gzipped=False)
    if s3_key.endswith(".pb.gz"):
        return _decode_body(s3_service.download_bytes(s3_key), gzipped=True)
    if s3_key.endswith(".pb"):
        return _decode_body(s3_service.download_bytes(s3_key), gzipped=False)
    # Legacy: batches staged as OTLP JSON by an older API; remove once those tasks have drained.
    if s3_key.endswith(".json"):
        return s3_service.download_json(s3_key)
    raise UndecodableBatchError(f"Unknown staged batch format: {s3_key}")
