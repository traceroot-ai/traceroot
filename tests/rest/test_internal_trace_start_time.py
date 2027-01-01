"""Unit tests for the internal trace start-time endpoint.

A repair start checks that the trace it names exists in the project and records
when the trace started, which its copy of the trace's data ages from. The start is
judged the way the by-id trace reads judge retention: the root span's start, else the
earliest span's. Neither lookup returns a span's payload.
"""

from datetime import UTC, datetime
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from rest.services.trace_reader import TraceReaderService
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
    reader.get_trace_earliest_span_time.return_value = datetime(2026, 11, 2, 8, 29)
    resp = get(client, secret)
    assert resp.status_code == 200
    assert resp.json() == {"trace_start_time": "2026-11-02T08:30:00.125000+00:00"}
    reader.get_trace_start_time.assert_called_once_with("p1", "trace-abc")


def test_falls_back_to_the_earliest_span_without_a_root(client, reader, secret):
    reader.get_trace_earliest_span_time.return_value = datetime(2026, 11, 2, 8, 30, tzinfo=UTC)
    resp = get(client, secret)
    assert resp.json() == {"trace_start_time": "2026-11-02T08:30:00+00:00"}
    reader.get_trace_earliest_span_time.assert_called_once_with("p1", "trace-abc")


def test_a_trace_with_no_span_in_the_project_is_not_found(client, reader, secret):
    assert get(client, secret).status_code == 404


def test_a_trace_deleted_since_its_start_was_cached_is_not_found(client, monkeypatch, secret):
    # The real reader, over a store that loses the trace's spans between two reads.
    spans = [(datetime(2026, 11, 2, 8, 30),)]
    clickhouse = MagicMock()
    clickhouse.query.side_effect = lambda *args, **kwargs: MagicMock(result_rows=list(spans))
    monkeypatch.setattr(
        "rest.services.trace_reader.get_clickhouse_client", lambda *args, **kwargs: clickhouse
    )
    service = TraceReaderService()
    monkeypatch.setattr("rest.routers.internal.detectors.get_trace_reader_service", lambda: service)
    assert get(client, secret).status_code == 200
    spans[:] = [(None,)]
    assert service.get_trace_start_time("p1", "trace-abc") is not None  # still cached
    assert get(client, secret).status_code == 404


def test_requires_internal_secret(client, reader):
    resp = client.get(URL, params={"project_id": "p1"})
    assert resp.status_code == 403
    reader.get_trace_earliest_span_time.assert_not_called()
