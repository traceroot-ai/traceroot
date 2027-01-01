"""S3/MinIO service for storing OTEL trace data.

This service handles uploading raw OTEL trace batches to S3/MinIO for
durable storage. Data is stored using a time-partitioned path structure:

    events/ingest/{project_id}/{yyyy}/{mm}/{dd}/{hh}/{uuid}.pb.gz

The suffix names the format: ``.pb.gz`` and ``.pb`` hold the OTLP protobuf
request body exactly as received, with and without gzip. Batches stored by
earlier versions were decoded to OTLP JSON first, and stay under
``events/otel/{project_id}/{yyyy}/{mm}/{dd}/{hh}/{uuid}.json``.
``worker.staged_batch`` reads all three formats under either prefix.

This structure enables:
- Fast writes (no lookup needed)
- Easy worker polling by time range
- Simple retention management by date prefix
- No hot spots from concurrent trace writes

Later, a worker will process these files and insert into ClickHouse.
"""

import logging
import threading
from dataclasses import dataclass
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from botocore.response import StreamingBody

from shared.config import settings

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class S3ObjectStream:
    """An object opened for reading, with the metadata stored alongside it.

    ``body`` holds an open connection until it is read to the end or closed, so
    whoever receives it must close it.
    """

    body: StreamingBody
    content_type: str | None
    content_length: int | None


def _error_status(e: ClientError) -> tuple[int | None, str | None]:
    """The HTTP status and error code of a failed call; either may be missing."""
    return (
        e.response.get("ResponseMetadata", {}).get("HTTPStatusCode"),
        e.response.get("Error", {}).get("Code"),
    )


def is_missing_bucket(e: ClientError) -> bool:
    """Whether a write to the bucket failed because the bucket doesn't exist.

    S3 and MinIO answer ``NoSuchBucket``. A store or proxy that sends a bare 404
    with no error body parses as code ``"404"``, so the status counts too: a plain
    write has no other reason to answer 404.
    """
    status, code = _error_status(e)
    return status == 404 or code in ("404", "NoSuchBucket")


class S3Service:
    """Service for uploading OTEL data to S3/MinIO."""

    def __init__(
        self,
        endpoint_url: str | None = None,
        access_key_id: str | None = None,
        secret_access_key: str | None = None,
        bucket_name: str | None = None,
        region: str | None = None,
    ):
        """Initialize S3 service.

        Args:
            endpoint_url: S3/MinIO endpoint URL. Defaults to settings.
            access_key_id: AWS access key ID. Defaults to settings.
            secret_access_key: AWS secret access key. Defaults to settings.
            bucket_name: S3 bucket name. Defaults to settings.
            region: AWS region. Defaults to settings.
        """
        s3 = settings.s3
        self._endpoint_url = (endpoint_url or s3.endpoint_url) or None
        self._access_key_id = access_key_id or s3.access_key_id
        self._secret_access_key = secret_access_key or s3.secret_access_key
        self._bucket_name = bucket_name or s3.bucket_name
        self._region = region or s3.region

        self._client: Any = None
        # The ingest route calls into one service from several threads at once.
        self._client_lock = threading.Lock()
        # Set once the bucket is known to exist, so it's checked once per process.
        self._bucket_ready = False

    def copy_object(self, source_key: str, dest_key: str) -> None:
        """Copy an object to another key in the same bucket, server-side.

        Args:
            source_key: Full S3 key of the existing object
            dest_key: Full S3 key to copy it to

        Raises:
            ClientError: If the source doesn't exist or the copy fails
        """
        client = self._get_client()
        client.copy_object(
            Bucket=self._bucket_name,
            Key=dest_key,
            CopySource={"Bucket": self._bucket_name, "Key": source_key},
        )
        logger.debug(f"Copied s3://{self._bucket_name}/{source_key} to {dest_key}")

    def delete_object(self, s3_key: str) -> None:
        """Delete an object from S3.

        Args:
            s3_key: Full S3 key path

        Raises:
            ClientError: If the delete fails
        """
        client = self._get_client()
        client.delete_object(Bucket=self._bucket_name, Key=s3_key)
        logger.debug(f"Deleted s3://{self._bucket_name}/{s3_key}")

    def _get_client(self):
        """Get or create the S3 client.

        Created under a lock: callers run in threads, and boto3's default session
        isn't safe to create clients from concurrently. The client itself is.
        """
        if self._client is None:
            with self._client_lock:
                if self._client is None:
                    config = Config(
                        retries={"max_attempts": 3, "mode": "adaptive"},
                        connect_timeout=5,
                        read_timeout=30,
                    )
                    self._client = boto3.client(
                        "s3",
                        endpoint_url=self._endpoint_url,
                        aws_access_key_id=self._access_key_id,
                        aws_secret_access_key=self._secret_access_key,
                        region_name=self._region,
                        config=config,
                    )
        return self._client

    def object_exists(self, s3_key: str) -> bool:
        """Check whether an object is stored at a key, with a HEAD request.

        Args:
            s3_key: Full S3 key path

        Returns:
            True if the object exists, False if the store answers 404

        Raises:
            ClientError: For any other failure, so a caller never mistakes an
                unreachable or forbidden store for a missing object
        """
        client = self._get_client()
        try:
            client.head_object(Bucket=self._bucket_name, Key=s3_key)
        except ClientError as e:
            status, code = _error_status(e)
            if status == 404 or code in ("404", "NoSuchKey", "NotFound"):
                return False
            raise
        return True

    def put_object_if_absent(self, s3_key: str, body: bytes, content_type: str) -> bool:
        """Store an object only if nothing is stored at its key yet.

        A conditional PUT (``If-None-Match: *``). Built for content-addressed keys,
        where an object already at the key holds the same bytes: a 412 means another
        writer got there first, so it counts as success and nothing is overwritten.

        Args:
            s3_key: Full S3 key path
            body: Object bytes
            content_type: ContentType stored with the object

        Returns:
            True if this call wrote the object, False if the key was already taken

        Raises:
            ClientError: For any other failure. That includes a 409 from a
                concurrent conditional write to the same key, which S3 resolves
                on retry.
        """
        client = self._get_client()
        try:
            client.put_object(
                Bucket=self._bucket_name,
                Key=s3_key,
                Body=body,
                ContentType=content_type,
                IfNoneMatch="*",
            )
        except ClientError as e:
            status, code = _error_status(e)
            if status == 412 or code == "PreconditionFailed":
                logger.debug(f"Object already stored at s3://{self._bucket_name}/{s3_key}")
                return False
            raise
        logger.debug(f"Stored object at s3://{self._bucket_name}/{s3_key}")
        return True

    def get_object_stream(self, s3_key: str) -> S3ObjectStream | None:
        """Open an object for streaming, without reading its body into memory.

        Args:
            s3_key: Full S3 key path

        Returns:
            The open body with the object's ContentType and ContentLength, or None
            if nothing is stored at the key. The caller must close the body.

        Raises:
            ClientError: For any other failure, so a caller never mistakes an
                unreachable or forbidden store for a missing object
        """
        client = self._get_client()
        try:
            response = client.get_object(Bucket=self._bucket_name, Key=s3_key)
        except ClientError as e:
            status, code = _error_status(e)
            if status == 404 or code in ("404", "NoSuchKey", "NotFound"):
                return None
            raise
        return S3ObjectStream(
            body=response["Body"],
            content_type=response.get("ContentType"),
            content_length=response.get("ContentLength"),
        )

    def ensure_bucket_exists(self, *, recheck: bool = False) -> None:
        """Ensure the bucket exists, create if not.

        The check runs once per service: after it succeeds, later calls return
        without a request. A failed check isn't remembered, so the next call
        tries again.

        Args:
            recheck: Check again even if the bucket was found before, for a
                caller that just got ``NoSuchBucket`` from it.
        """
        if self._bucket_ready and not recheck:
            return
        client = self._get_client()
        try:
            client.head_bucket(Bucket=self._bucket_name)
        except ClientError as e:
            error_code = e.response.get("Error", {}).get("Code")
            if error_code == "404":
                logger.info(f"Creating bucket: {self._bucket_name}")
                create_params: dict[str, Any] = {"Bucket": self._bucket_name}
                # S3 uses an omitted location constraint for us-east-1.
                if self._region != "us-east-1":
                    create_params["CreateBucketConfiguration"] = {
                        "LocationConstraint": self._region
                    }
                try:
                    client.create_bucket(**create_params)
                except ClientError as create_error:
                    # Another worker may have created our bucket after HEAD.
                    if (
                        create_error.response.get("Error", {}).get("Code")
                        != "BucketAlreadyOwnedByYou"
                    ):
                        raise
            else:
                raise
        self._bucket_ready = True

    def download_json(self, s3_key: str) -> dict | list:
        """Download and parse JSON data from S3.

        Args:
            s3_key: Full S3 key path

        Returns:
            Parsed JSON data (dict or list)

        Raises:
            ClientError: If the file doesn't exist or download fails
        """
        import json

        return json.loads(self.download_bytes(s3_key).decode("utf-8"))

    def download_bytes(self, s3_key: str) -> bytes:
        """Download an object's bytes from S3 exactly as stored.

        Args:
            s3_key: Full S3 key path

        Returns:
            The object's content

        Raises:
            ClientError: If the file doesn't exist or download fails
        """
        client = self._get_client()
        response = client.get_object(Bucket=self._bucket_name, Key=s3_key)
        return response["Body"].read()

    def upload_bytes(self, s3_key: str, data: bytes, content_type: str) -> None:
        """Upload bytes to S3 exactly as given.

        No ``ContentEncoding`` is set, even for gzip data, so the object reads
        back byte-for-byte instead of being decompressed in transit.

        Args:
            s3_key: Full S3 key path
            data: The object's content
            content_type: MIME type stored as the object's ``ContentType``
        """
        client = self._get_client()
        client.put_object(
            Bucket=self._bucket_name,
            Key=s3_key,
            Body=data,
            ContentType=content_type,
        )
        logger.debug(f"Uploaded {len(data)} bytes to s3://{self._bucket_name}/{s3_key}")


# Global singleton instance
_s3_service: S3Service | None = None
_s3_service_lock = threading.Lock()


def get_s3_service() -> S3Service:
    """Get the global S3 service instance."""
    global _s3_service
    if _s3_service is None:
        with _s3_service_lock:
            if _s3_service is None:
                _s3_service = S3Service()
    return _s3_service
