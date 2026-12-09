"""Unit tests for the internal project first-trace endpoint.

The web app compares the time with the moment it started recording first traces, and
fills ``projects.first_trace_receive_time`` from it for projects that already had traces.
"""

from datetime import UTC, datetime
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from shared.config import settings

URL = "/api/v1/internal/projects/proj-1/first-trace"


@pytest.fixture()
def secret(monkeypatch):
    """Configure a known internal secret so the auth dependency accepts our header."""
    monkeypatch.setattr(settings, "internal_api_secret", "test-secret")
    return "test-secret"


@pytest.fixture()
def reader(monkeypatch):
    mock = MagicMock()
    monkeypatch.setattr("rest.routers.internal.projects.get_trace_reader_service", lambda: mock)
    return mock


@pytest.fixture()
def client(secret, reader):
    return TestClient(app)


class TestFirstTrace:
    def test_reports_the_receive_time_in_utc(self, client, reader, secret):
        reader.first_trace_receive_time.return_value = datetime(2026, 10, 1, 8, 30, 0, 250000)

        resp = client.get(URL, headers={"X-Internal-Secret": secret})

        assert resp.status_code == 200
        assert resp.json() == {"first_trace_receive_time": "2026-10-01T08:30:00.250000+00:00"}
        reader.first_trace_receive_time.assert_called_once_with("proj-1")

    def test_reports_nulls_for_a_project_without_traces(self, client, reader, secret):
        reader.first_trace_receive_time.return_value = None

        resp = client.get(URL, headers={"X-Internal-Secret": secret})

        assert resp.status_code == 200
        assert resp.json() == {"first_trace_receive_time": None}

    @pytest.mark.parametrize("headers", [{}, {"X-Internal-Secret": "wrong"}])
    def test_rejects_a_caller_without_the_secret(self, client, reader, headers):
        resp = client.get(URL, headers=headers)

        assert resp.status_code == 403
        reader.first_trace_receive_time.assert_not_called()


STATS_URL = "/api/v1/internal/projects/proj-1/first-look-stats"


class TestFirstLookStats:
    def test_reports_the_service_stats(self, client, reader, secret):
        reader.first_look_stats.return_value = {"traces": 42, "has_llm_or_tool_spans": True}

        resp = client.get(
            STATS_URL,
            params={"start_after": "2026-12-08T10:00:00Z", "trace_cap": 50},
            headers={"X-Internal-Secret": secret},
        )

        assert resp.status_code == 200
        assert resp.json() == {"traces": 42, "has_llm_or_tool_spans": True}
        project_id, start_after, trace_cap = reader.first_look_stats.call_args.args
        assert project_id == "proj-1"
        assert start_after == datetime(2026, 12, 8, 10, 0, tzinfo=UTC)
        assert trace_cap == 50

    def test_caps_at_200_traces_by_default(self, client, reader, secret):
        reader.first_look_stats.return_value = {"traces": 0, "has_llm_or_tool_spans": False}

        resp = client.get(
            STATS_URL,
            params={"start_after": "2026-12-08T10:00:00Z"},
            headers={"X-Internal-Secret": secret},
        )

        assert resp.status_code == 200
        assert resp.json() == {"traces": 0, "has_llm_or_tool_spans": False}
        assert reader.first_look_stats.call_args.args[2] == 200

    @pytest.mark.parametrize(
        "params",
        [
            {},
            {"start_after": "not-a-time"},
            {"start_after": "2026-12-08T10:00:00Z", "trace_cap": 0},
            {"start_after": "2026-12-08T10:00:00Z", "trace_cap": 1001},
        ],
    )
    def test_rejects_bad_query_params(self, client, reader, secret, params):
        resp = client.get(STATS_URL, params=params, headers={"X-Internal-Secret": secret})

        assert resp.status_code == 422
        reader.first_look_stats.assert_not_called()

    @pytest.mark.parametrize("headers", [{}, {"X-Internal-Secret": "wrong"}])
    def test_rejects_a_caller_without_the_secret(self, client, reader, headers):
        resp = client.get(
            STATS_URL, params={"start_after": "2026-12-08T10:00:00Z"}, headers=headers
        )

        assert resp.status_code == 403
        reader.first_look_stats.assert_not_called()
