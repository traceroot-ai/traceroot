"""S3 bucket bootstrap requests must use the configured storage region."""

from contextlib import closing
from io import BytesIO

import pytest
from botocore.exceptions import ClientError, IncompleteReadError
from botocore.response import StreamingBody
from botocore.stub import Stubber

from rest.services.s3 import S3Service
from shared.config import settings

BUCKET = "traceroot-test-bucket"


def make_service(monkeypatch, region, endpoint):
    # Keep local .env settings and ambient AWS credentials out of these tests.
    monkeypatch.setattr(settings.s3, "endpoint_url", endpoint)
    return S3Service(
        access_key_id="test-access-key",
        secret_access_key="test-secret-key",
        bucket_name=BUCKET,
        region=region,
    )


@pytest.mark.parametrize("region", ["us-east-1", "eu-west-1", "ap-south-1"])
@pytest.mark.parametrize("endpoint", [None, "http://minio:9000"])
def test_create_missing_bucket_in_configured_region(monkeypatch, region, endpoint):
    service = make_service(monkeypatch, region, endpoint)
    create_params = {"Bucket": BUCKET}
    if region != "us-east-1":
        create_params["CreateBucketConfiguration"] = {"LocationConstraint": region}

    with closing(service._get_client()) as client, Stubber(client) as stub:
        if endpoint is not None:
            assert client.meta.endpoint_url == endpoint
        stub.add_client_error(
            "head_bucket",
            service_error_code="404",
            http_status_code=404,
            expected_params={"Bucket": BUCKET},
        )
        stub.add_response("create_bucket", {}, expected_params=create_params)

        service.ensure_bucket_exists()

        stub.assert_no_pending_responses()


@pytest.mark.parametrize("endpoint", [None, "http://minio:9000"])
def test_existing_bucket_is_not_recreated(monkeypatch, endpoint):
    service = make_service(monkeypatch, "eu-west-1", endpoint)
    with closing(service._get_client()) as client, Stubber(client) as stub:
        stub.add_response("head_bucket", {}, expected_params={"Bucket": BUCKET})

        service.ensure_bucket_exists()

        stub.assert_no_pending_responses()


def test_head_permission_error_is_not_treated_as_missing_bucket(monkeypatch):
    service = make_service(monkeypatch, "eu-west-1", None)
    with closing(service._get_client()) as client, Stubber(client) as stub:
        stub.add_client_error(
            "head_bucket",
            service_error_code="403",
            http_status_code=403,
            expected_params={"Bucket": BUCKET},
        )

        with pytest.raises(ClientError) as error:
            service.ensure_bucket_exists()

        assert error.value.operation_name == "HeadBucket"
        assert error.value.response["Error"]["Code"] == "403"
        stub.assert_no_pending_responses()


def test_concurrent_bucket_creation_by_same_owner_is_accepted(monkeypatch):
    service = make_service(monkeypatch, "eu-west-1", None)
    with closing(service._get_client()) as client, Stubber(client) as stub:
        stub.add_client_error(
            "head_bucket",
            service_error_code="404",
            http_status_code=404,
            expected_params={"Bucket": BUCKET},
        )
        stub.add_client_error(
            "create_bucket",
            service_error_code="BucketAlreadyOwnedByYou",
            http_status_code=409,
            expected_params={
                "Bucket": BUCKET,
                "CreateBucketConfiguration": {"LocationConstraint": "eu-west-1"},
            },
        )

        service.ensure_bucket_exists()

        stub.assert_no_pending_responses()


@pytest.mark.parametrize(
    ("code", "http_status"),
    [("AccessDenied", 403), ("BucketAlreadyExists", 409), ("InvalidRegion", 400)],
)
def test_other_create_errors_are_propagated(monkeypatch, code, http_status):
    service = make_service(monkeypatch, "eu-west-1", None)
    with closing(service._get_client()) as client, Stubber(client) as stub:
        stub.add_client_error(
            "head_bucket",
            service_error_code="404",
            http_status_code=404,
            expected_params={"Bucket": BUCKET},
        )
        stub.add_client_error(
            "create_bucket",
            service_error_code=code,
            http_status_code=http_status,
            expected_params={
                "Bucket": BUCKET,
                "CreateBucketConfiguration": {"LocationConstraint": "eu-west-1"},
            },
        )

        with pytest.raises(ClientError) as error:
            service.ensure_bucket_exists()

        assert error.value.operation_name == "CreateBucket"
        assert error.value.response["Error"]["Code"] == code
        stub.assert_no_pending_responses()


@pytest.mark.parametrize("truncated", [False, True], ids=["complete", "truncated"])
def test_download_bytes_closes_the_stream_even_when_reading_fails(monkeypatch, truncated):
    service = make_service(monkeypatch, "eu-west-1", None)
    key = "events/ingest/proj-1/test.pb"
    content = b"trace data"
    source = BytesIO(content)
    length = len(content) + int(truncated)
    body = StreamingBody(source, length)

    with closing(service._get_client()) as client, Stubber(client) as stub:
        stub.add_response(
            "get_object",
            {"Body": body, "ContentLength": length},
            expected_params={"Bucket": BUCKET, "Key": key},
        )
        if truncated:
            with pytest.raises(IncompleteReadError):
                service.download_bytes(key)
        else:
            assert service.download_bytes(key) == content
        assert source.closed
        stub.assert_no_pending_responses()
