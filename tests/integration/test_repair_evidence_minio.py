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


def test_listing_resumes_after_a_key(s3):
    service, project = s3
    for n in range(4):
        service.put_object_if_absent(
            evidence_key(project, f"att_{n}", "gate_output"), b"x", "application/octet-stream"
        )
    after = evidence_key(project, "att_1", "gate_output")
    assert list(service.list_keys(f"repair-evidence/{project}/", start_after=after)) == [
        evidence_key(project, "att_2", "gate_output"),
        evidence_key(project, "att_3", "gate_output"),
    ]


def test_on_a_versioned_bucket_a_delete_removes_only_the_current_object():
    """What the sweep guarantees on a versioned bucket, and what it does not.

    Deleting through the app removes the current object: the key no longer lists or
    reads, so receipts and reads agree it is gone. The bytes stay in an older version
    until a bucket lifecycle rule for ``repair-evidence/`` expires noncurrent versions,
    which the deployment must provide; the app neither lists nor deletes versions.
    """
    base = os.environ.get("REPAIR_EVIDENCE_TEST_S3_BUCKET", "repair-evidence-test")
    service = S3Service(
        endpoint_url=ENDPOINT,
        access_key_id=os.environ.get("REPAIR_EVIDENCE_TEST_S3_ACCESS_KEY", ""),
        secret_access_key=os.environ.get("REPAIR_EVIDENCE_TEST_S3_SECRET_KEY", ""),
        bucket_name=f"{base}-versioned",
        region="us-east-1",
    )
    service.ensure_bucket_exists()
    client = service._get_client()
    client.put_bucket_versioning(
        Bucket=service._bucket_name, VersioningConfiguration={"Status": "Enabled"}
    )
    project = f"p-{uuid.uuid4().hex[:8]}"
    key = evidence_key(project, "att_1", "original_case")
    try:
        assert service.put_object_if_absent(key, b'{"case":"payload"}', "application/x-ndjson")
        service.delete_object(key)

        assert service.object_exists(key) is False
        assert service.get_object_stream(key) is None
        assert list(service.list_keys(f"repair-evidence/{project}/")) == []

        versions = client.list_object_versions(Bucket=service._bucket_name, Prefix=key)
        kept = [v for v in versions.get("Versions", []) if v["Key"] == key]
        assert len(kept) == 1 and not kept[0]["IsLatest"]
        old = client.get_object(
            Bucket=service._bucket_name, Key=key, VersionId=kept[0]["VersionId"]
        )
        assert old["Body"].read() == b'{"case":"payload"}'
    finally:
        versions = client.list_object_versions(Bucket=service._bucket_name, Prefix=key)
        for entry in versions.get("Versions", []) + versions.get("DeleteMarkers", []):
            client.delete_object(
                Bucket=service._bucket_name, Key=entry["Key"], VersionId=entry["VersionId"]
            )
