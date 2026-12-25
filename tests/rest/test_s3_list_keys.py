"""Tests for S3Service.list_keys, the listing the repair evidence reconciler pages through."""

import pytest
from botocore.exceptions import ClientError

BUCKET = "test-bucket"
PREFIX = "repair-evidence/"


def _page(keys, token=None):
    page = {"Contents": [{"Key": key} for key in keys], "IsTruncated": token is not None}
    if token is not None:
        page["NextContinuationToken"] = token
    return page


def test_pages_through_every_key(service_and_stub):
    service, stub = service_and_stub
    first = {"Bucket": BUCKET, "Prefix": PREFIX, "MaxKeys": 2}
    stub.add_response(
        "list_objects_v2", _page(["repair-evidence/a", "repair-evidence/b"], "t1"), first
    )
    stub.add_response(
        "list_objects_v2", _page(["repair-evidence/c"]), {**first, "ContinuationToken": "t1"}
    )
    assert list(service.list_keys(PREFIX, page_size=2)) == [
        "repair-evidence/a",
        "repair-evidence/b",
        "repair-evidence/c",
    ]


def test_an_empty_prefix_lists_nothing(service_and_stub):
    service, stub = service_and_stub
    stub.add_response(
        "list_objects_v2",
        {"IsTruncated": False},
        {"Bucket": BUCKET, "Prefix": PREFIX, "MaxKeys": 1000},
    )
    assert list(service.list_keys(PREFIX)) == []


def test_stops_when_a_truncated_page_has_no_token(service_and_stub):
    service, stub = service_and_stub
    stub.add_response(
        "list_objects_v2",
        {"Contents": [{"Key": "repair-evidence/a"}], "IsTruncated": True},
        {"Bucket": BUCKET, "Prefix": PREFIX, "MaxKeys": 1000},
    )
    assert list(service.list_keys(PREFIX)) == ["repair-evidence/a"]


def test_refuses_to_list_the_whole_bucket(service_and_stub):
    service, _ = service_and_stub
    with pytest.raises(ValueError):
        list(service.list_keys(""))


def test_a_failed_listing_raises(service_and_stub):
    service, stub = service_and_stub
    stub.add_client_error(
        "list_objects_v2", service_error_code="AccessDenied", http_status_code=403
    )
    with pytest.raises(ClientError):
        list(service.list_keys(PREFIX))


def test_resumes_after_a_key(service_and_stub):
    service, stub = service_and_stub
    stub.add_response(
        "list_objects_v2",
        _page(["repair-evidence/c"]),
        {
            "Bucket": BUCKET,
            "Prefix": PREFIX,
            "StartAfter": "repair-evidence/b",
            "MaxKeys": 1000,
        },
    )
    assert list(service.list_keys(PREFIX, start_after="repair-evidence/b")) == ["repair-evidence/c"]
