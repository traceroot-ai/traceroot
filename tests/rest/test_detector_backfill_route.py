"""Tests for the internal detector backfill route."""

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from rest.routers.internal import detectors as detectors_routes
from rest.routers.internal.auth import verify_internal_secret
from shared.config import settings

ENDPOINT = "/api/v1/internal/detector-runs/backfill"


@pytest.fixture()
def client():
    app.dependency_overrides[verify_internal_secret] = lambda: None
    yield TestClient(app)
    app.dependency_overrides.clear()


@pytest.fixture()
def enqueue_spy(monkeypatch):
    calls: dict = {}

    def fake(project_id, detector_id, trace_ids, batch_id):
        calls["args"] = (project_id, detector_id, trace_ids, batch_id)
        return len(trace_ids)

    monkeypatch.setattr(detectors_routes, "enqueue_detector_backfill", fake)
    return calls


def _body(**overrides):
    body = {
        "projectId": "proj-1",
        "detectorId": "det-1",
        "traceIds": ["t1", "t2"],
        "batchId": "b1",
    }
    body.update(overrides)
    return body


def test_queues_the_requested_traces(client, enqueue_spy):
    response = client.post(ENDPOINT, json=_body())

    assert response.status_code == 200
    assert response.json() == {"ok": True, "queued": 2}
    assert enqueue_spy["args"] == ("proj-1", "det-1", ["t1", "t2"], "b1")


def test_forwards_the_batch_id(client, enqueue_spy):
    response = client.post(ENDPOINT, json=_body(batchId="batch-2"))

    assert response.status_code == 200
    assert enqueue_spy["args"][3] == "batch-2"


def test_missing_batch_id_is_rejected(client, enqueue_spy):
    response = client.post(ENDPOINT, json=_body(batchId=None))

    assert response.status_code == 422
    assert enqueue_spy == {}


def test_disabled_detector_is_404(client, monkeypatch):
    def fake(*args, **kwargs):
        raise ValueError("Detector det-1 is not enabled in project proj-1")

    monkeypatch.setattr(detectors_routes, "enqueue_detector_backfill", fake)

    response = client.post(ENDPOINT, json=_body())

    assert response.status_code == 404


def test_empty_trace_list_is_rejected(client, enqueue_spy):
    response = client.post(ENDPOINT, json=_body(traceIds=[]))

    assert response.status_code == 422


def test_unusable_batch_id_is_rejected(client, enqueue_spy):
    response = client.post(ENDPOINT, json=_body(batchId="bad:id"))

    assert response.status_code == 422
    assert enqueue_spy == {}


def test_oversized_trace_id_is_rejected(client, enqueue_spy):
    response = client.post(ENDPOINT, json=_body(traceIds=["t" * 257]))

    assert response.status_code == 422
    assert enqueue_spy == {}


def test_more_than_the_cap_is_rejected(client, enqueue_spy):
    response = client.post(ENDPOINT, json=_body(traceIds=[f"t{i}" for i in range(201)]))

    assert response.status_code == 422


def test_missing_secret_is_rejected(monkeypatch):
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")

    response = TestClient(app).post(ENDPOINT, json=_body())

    assert response.status_code == 403


def test_wrong_secret_is_rejected(monkeypatch):
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")

    response = TestClient(app).post(
        ENDPOINT,
        json=_body(),
        headers={"X-Internal-Secret": "wrong-secret"},
    )

    assert response.status_code == 403
