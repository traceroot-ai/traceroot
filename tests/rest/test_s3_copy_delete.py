"""S3Service.copy_object / delete_object against a stubbed boto3 client (no network)."""

import pytest
from botocore.exceptions import ClientError
from botocore.stub import Stubber

from rest.services.s3 import S3Service

BUCKET = "traceroot-test"


@pytest.fixture()
def service_and_stub():
    service = S3Service(
        endpoint_url="http://127.0.0.1:9",
        access_key_id="test",
        secret_access_key="test",
        bucket_name=BUCKET,
        region="us-east-1",
    )
    stub = Stubber(service._get_client())
    with stub:
        yield service, stub
    stub.assert_no_pending_responses()


class TestCopyObject:
    def test_copies_within_the_bucket(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_response(
            "copy_object",
            {},
            expected_params={
                "Bucket": BUCKET,
                "Key": "events/failed/p/a.json",
                "CopySource": {"Bucket": BUCKET, "Key": "events/otel/p/a.json"},
            },
        )

        service.copy_object("events/otel/p/a.json", "events/failed/p/a.json")

    def test_missing_source_raises(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_client_error("copy_object", service_error_code="NoSuchKey", http_status_code=404)

        with pytest.raises(ClientError, match="NoSuchKey"):
            service.copy_object("events/otel/p/gone.json", "events/failed/p/gone.json")


class TestDeleteObject:
    def test_deletes_the_key(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_response(
            "delete_object",
            {},
            expected_params={"Bucket": BUCKET, "Key": "events/otel/p/a.json"},
        )

        service.delete_object("events/otel/p/a.json")

    def test_error_raises(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_client_error("delete_object", service_error_code="AccessDenied")

        with pytest.raises(ClientError, match="AccessDenied"):
            service.delete_object("events/otel/p/a.json")


class TestIngestRecoveryObjects:
    def test_upload_stores_receive_time_metadata_when_supplied(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_response(
            "put_object",
            {},
            expected_params={
                "Bucket": BUCKET,
                "Key": "events/ingest/p/a.pb",
                "Body": b"payload",
                "ContentType": "application/x-protobuf",
                "Metadata": {"received-at": "2026-12-08T12:00:00+00:00"},
            },
        )
        service.upload_bytes(
            "events/ingest/p/a.pb",
            b"payload",
            "application/x-protobuf",
            metadata={"received-at": "2026-12-08T12:00:00+00:00"},
        )

    def test_lists_a_bounded_page_with_continuation_token(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_response(
            "list_objects_v2",
            {"IsTruncated": True, "NextContinuationToken": "next", "Contents": []},
            expected_params={
                "Bucket": BUCKET,
                "Prefix": "events/ingest/",
                "MaxKeys": 500,
                "ContinuationToken": "previous",
            },
        )
        assert service.list_objects_page("events/ingest/", "previous")["IsTruncated"]

    def test_reads_received_at_metadata(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_response(
            "head_object",
            {"Metadata": {"received-at": "2026-12-08T12:00:00+00:00"}},
            expected_params={"Bucket": BUCKET, "Key": "events/ingest/p/a.pb"},
        )
        assert service.object_metadata("events/ingest/p/a.pb")["received-at"].startswith("2026-")

    def test_archives_copy_then_deletes_and_preserves_relative_key(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_response(
            "copy_object",
            {},
            expected_params={
                "Bucket": BUCKET,
                "Key": "events/processed/p/2026/12/08/12/a.pb",
                "CopySource": {"Bucket": BUCKET, "Key": "events/ingest/p/2026/12/08/12/a.pb"},
            },
        )
        stub.add_response(
            "delete_object",
            {},
            expected_params={"Bucket": BUCKET, "Key": "events/ingest/p/2026/12/08/12/a.pb"},
        )
        service.archive_ingest_object("events/ingest/p/2026/12/08/12/a.pb")

    def test_archive_does_not_move_non_ingest_objects(self, service_and_stub):
        service, stub = service_and_stub
        service.archive_ingest_object("events/otel/p/a.json")
        stub.assert_no_pending_responses()

    def test_failed_archive_copy_keeps_source_and_does_not_delete(self, service_and_stub):
        service, stub = service_and_stub
        stub.add_client_error("copy_object", service_error_code="InternalError")
        with pytest.raises(ClientError):
            service.archive_ingest_object("events/ingest/p/a.pb")
        stub.assert_no_pending_responses()
