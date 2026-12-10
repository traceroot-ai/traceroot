"""The object-store calls repair evidence relies on, against a real S3-compatible server.

The unit tests stub boto3; this checks the server itself honours them: a conditional
put never replaces an object, a listing pages through every key under a prefix and
nothing else, and a delete removes the object. Runs only when
``REPAIR_EVIDENCE_TEST_S3_ENDPOINT`` points at a disposable server (a throwaway
MinIO container, say); the bucket is created and emptied here.

Environment: ``REPAIR_EVIDENCE_TEST_S3_ENDPOINT``, ``REPAIR_EVIDENCE_TEST_S3_ACCESS_KEY``,
``REPAIR_EVIDENCE_TEST_S3_SECRET_KEY``, ``REPAIR_EVIDENCE_TEST_S3_BUCKET`` (default
``repair-evidence-test``).
"""

from __future__ import annotations

import os
import uuid

import pytest

from rest.services.repair_evidence import evidence_key, evidence_prefix
from rest.services.s3 import S3Service

ENDPOINT = os.environ.get("REPAIR_EVIDENCE_TEST_S3_ENDPOINT")
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not ENDPOINT, reason="requires a disposable S3-compatible server"),
]


@pytest.fixture()
def s3():
    service = S3Service(
        endpoint_url=ENDPOINT,
        access_key_id=os.environ.get("REPAIR_EVIDENCE_TEST_S3_ACCESS_KEY", ""),
        secret_access_key=os.environ.get("REPAIR_EVIDENCE_TEST_S3_SECRET_KEY", ""),
        bucket_name=os.environ.get("REPAIR_EVIDENCE_TEST_S3_BUCKET", "repair-evidence-test"),
        region="us-east-1",
    )
    service.ensure_bucket_exists()
    project = f"p-{uuid.uuid4().hex[:8]}"
    yield service, project
    for key in list(service.list_keys(f"repair-evidence/{project}/")):
        service.delete_object(key)


def test_conditional_put_never_replaces_an_object(s3):
    service, project = s3
    key = evidence_key(project, "att_1", "reproduction_run")
    assert service.put_object_if_absent(key, b"first", "application/json") is True
    assert service.put_object_if_absent(key, b"second", "application/json") is False
    assert service.download_bytes(key) == b"first"


def test_listing_pages_through_one_prefix_only(s3):
    service, project = s3
    for n in range(5):
        service.put_object_if_absent(
            evidence_key(project, f"att_{n}", "gate_output"), b"x", "application/octet-stream"
        )
    service.put_object_if_absent(
        evidence_key(f"{project}x", "att_0", "gate_output"), b"x", "application/octet-stream"
    )
    try:
        keys = list(service.list_keys(f"repair-evidence/{project}/", page_size=2))
        assert keys == [evidence_key(project, f"att_{n}", "gate_output") for n in range(5)]
        assert list(service.list_keys(evidence_prefix(project, "att_3"))) == [
            evidence_key(project, "att_3", "gate_output")
        ]
    finally:
        service.delete_object(evidence_key(f"{project}x", "att_0", "gate_output"))


def test_delete_removes_the_object(s3):
    service, project = s3
    key = evidence_key(project, "att_1", "original_case")
    service.put_object_if_absent(key, b"{}", "application/x-ndjson")
    service.delete_object(key)
    assert service.object_exists(key) is False
    assert list(service.list_keys(evidence_prefix(project, "att_1"))) == []
