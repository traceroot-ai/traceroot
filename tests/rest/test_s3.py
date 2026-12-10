"""S3 bucket bootstrap: the configured region, one check per process, thread-safe setup."""

import threading
import time
from contextlib import closing

import pytest
from botocore.exceptions import ClientError
from botocore.stub import Stubber

from rest.services.s3 import S3Service, is_missing_bucket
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


class TestBucketCheckedOncePerProcess:
    """The ingest route calls ensure_bucket_exists on every request (#1492)."""

    def test_found_bucket_is_not_checked_again(self, monkeypatch):
        service = make_service(monkeypatch, "eu-west-1", None)
        with closing(service._get_client()) as client, Stubber(client) as stub:
            stub.add_response("head_bucket", {}, expected_params={"Bucket": BUCKET})

            for _ in range(3):
                service.ensure_bucket_exists()

            # A second HEAD would have found no stubbed response and raised.
            stub.assert_no_pending_responses()

    def test_created_bucket_is_not_checked_again(self, monkeypatch):
        service = make_service(monkeypatch, "eu-west-1", None)
        with closing(service._get_client()) as client, Stubber(client) as stub:
            stub.add_client_error(
                "head_bucket",
                service_error_code="404",
                http_status_code=404,
                expected_params={"Bucket": BUCKET},
            )
            stub.add_response("create_bucket", {})

            service.ensure_bucket_exists()
            service.ensure_bucket_exists()

            stub.assert_no_pending_responses()

    def test_failed_check_is_tried_again(self, monkeypatch):
        service = make_service(monkeypatch, "eu-west-1", None)
        with closing(service._get_client()) as client, Stubber(client) as stub:
            stub.add_client_error(
                "head_bucket",
                service_error_code="503",
                http_status_code=503,
                expected_params={"Bucket": BUCKET},
            )
            stub.add_response("head_bucket", {}, expected_params={"Bucket": BUCKET})

            with pytest.raises(ClientError):
                service.ensure_bucket_exists()
            service.ensure_bucket_exists()
            service.ensure_bucket_exists()

            stub.assert_no_pending_responses()

    def test_failed_create_is_tried_again(self, monkeypatch):
        service = make_service(monkeypatch, "eu-west-1", None)
        with closing(service._get_client()) as client, Stubber(client) as stub:
            for create_fails in (True, False):
                stub.add_client_error(
                    "head_bucket",
                    service_error_code="404",
                    http_status_code=404,
                    expected_params={"Bucket": BUCKET},
                )
                if create_fails:
                    stub.add_client_error(
                        "create_bucket", service_error_code="AccessDenied", http_status_code=403
                    )
                else:
                    stub.add_response("create_bucket", {})

            with pytest.raises(ClientError):
                service.ensure_bucket_exists()
            service.ensure_bucket_exists()
            service.ensure_bucket_exists()

            stub.assert_no_pending_responses()

    def test_recheck_asks_again_after_the_bucket_was_found(self, monkeypatch):
        service = make_service(monkeypatch, "eu-west-1", None)
        with closing(service._get_client()) as client, Stubber(client) as stub:
            stub.add_response("head_bucket", {}, expected_params={"Bucket": BUCKET})
            stub.add_client_error(
                "head_bucket",
                service_error_code="404",
                http_status_code=404,
                expected_params={"Bucket": BUCKET},
            )
            stub.add_response("create_bucket", {})

            service.ensure_bucket_exists()
            service.ensure_bucket_exists()
            service.ensure_bucket_exists(recheck=True)

            stub.assert_no_pending_responses()


def _create_concurrently(target, threads: int = 8) -> list:
    """Call ``target`` from several threads released together; return the results.

    Daemon threads and one shared deadline, so a lock that deadlocks fails the test
    within seconds and can't keep pytest from exiting.
    """
    barrier = threading.Barrier(threads, timeout=5)
    results: list = [None] * threads

    def run(i: int) -> None:
        barrier.wait()
        results[i] = target()

    workers = [threading.Thread(target=run, args=(i,), daemon=True) for i in range(threads)]
    for worker in workers:
        worker.start()
    deadline = time.monotonic() + 5
    for worker in workers:
        worker.join(max(0.0, deadline - time.monotonic()))
    assert not any(worker.is_alive() for worker in workers), "threads still blocked"
    return results


def test_concurrent_first_calls_create_one_client(monkeypatch):
    service = make_service(monkeypatch, "eu-west-1", None)
    created = []

    def slow_client(*args, **kwargs):
        time.sleep(0.05)  # widen the window two unlocked creators would race in
        created.append(object())
        return created[-1]

    monkeypatch.setattr("rest.services.s3.boto3.client", slow_client)

    clients = _create_concurrently(service._get_client)

    assert len(created) == 1
    assert all(c is created[0] for c in clients)


def test_concurrent_first_calls_share_one_service(monkeypatch):
    import rest.services.s3 as s3_mod

    built = []

    class SlowService:
        def __init__(self):
            time.sleep(0.05)
            built.append(self)

    monkeypatch.setattr(s3_mod, "S3Service", SlowService)

    services = _create_concurrently(s3_mod.get_s3_service)

    assert len(built) == 1
    assert all(s is built[0] for s in services)


@pytest.mark.parametrize(
    ("code", "http_status", "missing"),
    [
        ("NoSuchBucket", 404, True),  # S3 and MinIO
        ("404", 404, True),  # a bare 404 with no error body
        ("AccessDenied", 403, False),
        ("InternalError", 500, False),
    ],
)
def test_missing_bucket_on_upload_is_recognised(monkeypatch, code, http_status, missing):
    service = make_service(monkeypatch, "eu-west-1", None)
    with closing(service._get_client()) as client, Stubber(client) as stub:
        stub.add_client_error("put_object", service_error_code=code, http_status_code=http_status)

        with pytest.raises(ClientError) as error:
            service.upload_bytes("k", b"x", content_type="application/x-protobuf")

        assert is_missing_bucket(error.value) is missing
