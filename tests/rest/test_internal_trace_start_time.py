"""Unit tests for the internal trace start-time endpoint.

A repair start checks that the trace it names exists in the project and records
when the trace started, so its copy of the trace's data never outlives the trace.
The start is judged the way the by-id trace reads judge retention: the root span's
start, else the earliest span's. Neither lookup returns a span's payload.
"""

from datetime import UTC, datetime
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from shared.config import settings

URL = "/api/v1/internal/traces/trace-abc/start-time"


@pytest.fixture()
def secret(monkeypatch):
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")
    return "test-secret"


@pytest.fixture()
def reader(monkeypatch):
    mock = MagicMock()
    mock.get_trace_start_time.return_value = None
    mock.get_trace_earliest_span_time.return_value = None
    monkeypatch.setattr("rest.routers.internal.detectors.get_trace_reader_service", lambda: mock)
    return mock


@pytest.fixture()
def client(secret, reader):
    return TestClient(app)


def get(client, secret):
    return client.get(URL, params={"project_id": "p1"}, headers={"X-Internal-Secret": secret})


def test_reports_the_root_span_start_as_utc(client, reader, secret):
    # DateTime64 without a zone comes back naive; it holds UTC.
    reader.get_trace_start_time.return_value = datetime(2026, 11, 2, 8, 30, 0, 125000)
    resp = get(client, secret)
    assert resp.status_code == 200
    assert resp.json() == {"trace_start_time": "2026-11-02T08:30:00.125000+00:00"}
    reader.get_trace_start_time.assert_called_once_with("p1", "trace-abc")
    reader.get_trace_earliest_span_time.assert_not_called()


def test_falls_back_to_the_earliest_span_without_a_root(client, reader, secret):
    reader.get_trace_earliest_span_time.return_value = datetime(2026, 11, 2, 8, 30, tzinfo=UTC)
    resp = get(client, secret)
    assert resp.json() == {"trace_start_time": "2026-11-02T08:30:00+00:00"}
    reader.get_trace_earliest_span_time.assert_called_once_with("p1", "trace-abc")


def test_a_trace_with_no_span_in_the_project_is_not_found(client, reader, secret):
    assert get(client, secret).status_code == 404


def test_requires_internal_secret(client, reader):
    resp = client.get(URL, params={"project_id": "p1"})
    assert resp.status_code == 403
    reader.get_trace_start_time.assert_not_called()
