"""Exercise the real member-auth gateway with a fake control plane/queue."""

from unittest.mock import AsyncMock

import pytest
import respx
from httpx import Response

from rest.routers.public import detector_replays
from tests.rest.test_public_project_write import (
    BASE_URL,
    KEY_HEADER,
    USER_HEADER,
    _client,
    _mock_account_auth,
)

PAYLOAD = {
    "project_id": "proj-1",
    "detector_id": "det-1",
    "dataset_version_id": "version-1",
    "idempotency_key": "experiment-1",
}
CREATED = {
    "replay_id": "replay-1",
    "status": "queued",
    "configuration_hash": "hash-1",
    "dataset_version_id": "version-1",
}
INTERNAL = f"{BASE_URL}/api/internal/write/detector-replays"


@respx.mock
def test_ingest_keys_cannot_launch_inference(monkeypatch):
    enqueue = AsyncMock()
    monkeypatch.setattr(detector_replays, "enqueue_replay", enqueue)
    proxy = respx.post(INTERNAL).mock(return_value=Response(200, json=CREATED))
    result = _client().post("/api/v1/public/detector-replays", json=PAYLOAD, headers=KEY_HEADER)
    assert result.status_code == 403
    assert not proxy.called
    enqueue.assert_not_awaited()


@respx.mock
def test_member_submit_stamps_actor_and_only_enqueues_record_id(monkeypatch):
    _mock_account_auth()
    enqueue = AsyncMock()
    monkeypatch.setattr(detector_replays, "enqueue_replay", enqueue)
    proxy = respx.post(INTERNAL).mock(return_value=Response(200, json=CREATED))
    result = _client().post("/api/v1/public/detector-replays", json=PAYLOAD, headers=USER_HEADER)
    assert result.status_code == 202
    assert result.json() == CREATED
    import json

    body = json.loads(proxy.calls[0].request.content)
    assert body == {
        "actorUserId": "u1",
        "transport": "public-api",
        "projectId": "proj-1",
        "detectorId": "det-1",
        "datasetVersionId": "version-1",
        "idempotencyKey": "experiment-1",
    }
    enqueue.assert_awaited_once_with("replay-1")


@respx.mock
def test_lost_enqueue_tells_client_to_reuse_idempotency_key(monkeypatch):
    _mock_account_auth()
    monkeypatch.setattr(detector_replays, "enqueue_replay", AsyncMock(side_effect=RuntimeError()))
    respx.post(INTERNAL).mock(return_value=Response(200, json=CREATED))
    result = _client().post("/api/v1/public/detector-replays", json=PAYLOAD, headers=USER_HEADER)
    assert result.status_code == 503
    assert "same idempotency key" in result.json()["detail"]


@respx.mock
def test_terminal_idempotent_submit_does_not_call_provider_again(monkeypatch):
    _mock_account_auth()
    enqueue = AsyncMock()
    monkeypatch.setattr(detector_replays, "enqueue_replay", enqueue)
    respx.post(INTERNAL).mock(return_value=Response(200, json={**CREATED, "status": "completed"}))
    result = _client().post("/api/v1/public/detector-replays", json=PAYLOAD, headers=USER_HEADER)
    assert result.status_code == 202
    enqueue.assert_not_awaited()


@pytest.mark.parametrize("extra", [{"expected": True}, {"code": "x"}, {"provider_url": "x"}])
@respx.mock
def test_submit_rejects_replacement_labels_code_and_provider_configuration(extra):
    _mock_account_auth()
    proxy = respx.post(INTERNAL).mock(return_value=Response(200, json=CREATED))
    result = _client().post(
        "/api/v1/public/detector-replays", json={**PAYLOAD, **extra}, headers=USER_HEADER
    )
    assert result.status_code == 422
    assert not proxy.called


@respx.mock
def test_read_is_member_scoped_paginated_and_never_enqueues(monkeypatch):
    _mock_account_auth()
    enqueue = AsyncMock()
    monkeypatch.setattr(detector_replays, "enqueue_replay", enqueue)
    body = {**CREATED, "detector_id": "det-1", "cases": [], "next_cursor": None}
    proxy = respx.post(INTERNAL + "/read").mock(return_value=Response(200, json=body))
    result = _client().get(
        "/api/v1/public/detector-replays/replay-1?project_id=proj-1&limit=2&cursor=case-1",
        headers=USER_HEADER,
    )
    assert result.status_code == 200
    assert result.json() == body
    assert b'"projectId":"proj-1"' in proxy.calls[0].request.content
    enqueue.assert_not_awaited()


@respx.mock
def test_cross_project_control_plane_rejection_does_not_enqueue(monkeypatch):
    _mock_account_auth()
    enqueue = AsyncMock()
    monkeypatch.setattr(detector_replays, "enqueue_replay", enqueue)
    respx.post(INTERNAL).mock(return_value=Response(404, json={"error": "Detector not found"}))
    result = _client().post("/api/v1/public/detector-replays", json=PAYLOAD, headers=USER_HEADER)
    assert result.status_code == 404
    enqueue.assert_not_awaited()
