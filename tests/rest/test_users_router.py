"""Unit tests for user query endpoints."""

from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from rest.main import app
from rest.routers.deps import ProjectAccessInfo, get_project_access


@pytest.fixture()
def mock_trace_reader():
    return MagicMock()


@pytest.fixture()
def client(mock_trace_reader):
    async def mock_get_access(project_id: str, x_user_id=None):
        # Mirror the validate-project-access contract (workspaceId + billingPlan)
        # so get_rate_limited_project_access stamps a real workspace for the
        # per-workspace rate limiter.
        return ProjectAccessInfo(
            project_id=project_id,
            user_id="test-user",
            role="ADMIN",
            workspace_id="ws-test",
            billing_plan="enterprise",
        )

    app.dependency_overrides[get_project_access] = mock_get_access

    import rest.routers.users as users_mod

    original = users_mod.get_trace_reader_service
    users_mod.get_trace_reader_service = lambda: mock_trace_reader

    yield TestClient(app)

    users_mod.get_trace_reader_service = original


@pytest.fixture()
def free_plan_client(mock_trace_reader):
    async def mock_get_access(project_id: str, x_user_id=None):
        return ProjectAccessInfo(
            project_id=project_id,
            user_id="test-user",
            role="ADMIN",
            workspace_id="ws-test",
            billing_plan="free",
        )

    app.dependency_overrides[get_project_access] = mock_get_access

    import rest.routers.users as users_mod

    original = users_mod.get_trace_reader_service
    users_mod.get_trace_reader_service = lambda: mock_trace_reader

    yield TestClient(app)

    users_mod.get_trace_reader_service = original


def _now_naive():
    return datetime.now(UTC).replace(tzinfo=None)


class TestListUsers:
    def test_200(self, client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [
                {
                    "user_id": "user-1",
                    "trace_count": 10,
                    "last_trace_time": datetime(2024, 1, 15, 12, 0, 0),
                    "total_input_tokens": 500,
                    "total_output_tokens": 1000,
                    "total_cost": 0.03,
                },
            ],
            "meta": {"page": 0, "limit": 50, "total": 1},
        }
        response = client.get("/api/v1/projects/test-project/users")
        assert response.status_code == 200
        data = response.json()
        assert len(data["data"]) == 1
        assert data["data"][0]["user_id"] == "user-1"
        assert data["data"][0]["trace_count"] == 10
        assert data["data"][0]["total_input_tokens"] == 500
        assert data["data"][0]["total_output_tokens"] == 1000
        assert data["data"][0]["total_cost"] == 0.03

    def test_input_output_tokens_and_cost_null(self, client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [
                {
                    "user_id": "user-no-spans",
                    "trace_count": 2,
                    "last_trace_time": datetime(2024, 1, 10, 8, 0, 0),
                    "total_input_tokens": None,
                    "total_output_tokens": None,
                    "total_cost": None,
                },
            ],
            "meta": {"page": 0, "limit": 50, "total": 1},
        }
        response = client.get("/api/v1/projects/test-project/users")
        assert response.status_code == 200
        item = response.json()["data"][0]
        assert item["user_id"] == "user-no-spans"
        assert item["total_input_tokens"] is None
        assert item["total_output_tokens"] is None
        assert item["total_cost"] is None

    def test_pagination(self, client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [],
            "meta": {"page": 1, "limit": 10, "total": 15},
        }
        response = client.get("/api/v1/projects/test-project/users?page=1&limit=10")
        assert response.status_code == 200
        kw = mock_trace_reader.list_users.call_args.kwargs
        assert kw["page"] == 1
        assert kw["limit"] == 10

    def test_page_validation_accepts_a_page_past_a_uint32_offset(self, client, mock_trace_reader):
        # The list UI can jump to the last page of a big project, so a deep page is
        # served, not rejected: here page * limit = 2**32 + 104.
        mock_trace_reader.list_users.return_value = {
            "data": [],
            "meta": {"page": 21_474_837, "limit": 200, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/users?page=21474837&limit=200")
        assert response.status_code == 200
        kw = mock_trace_reader.list_users.call_args.kwargs
        assert (kw["page"], kw["limit"]) == (21_474_837, 200)

    def test_page_validation_rejects_over_1e9(self, client, mock_trace_reader):
        response = client.get("/api/v1/projects/test-project/users?page=1000000001")
        assert response.status_code == 422
        mock_trace_reader.list_users.assert_not_called()

    def test_search_query(self, client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/users?search_query=alice")
        assert response.status_code == 200
        assert mock_trace_reader.list_users.call_args.kwargs["search_query"] == "alice"

    def test_date_range(self, client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get(
            "/api/v1/projects/test-project/users"
            "?start_after=2024-01-01T00:00:00"
            "&end_before=2024-01-31T23:59:59"
        )
        assert response.status_code == 200
        kw = mock_trace_reader.list_users.call_args.kwargs
        assert kw["start_after"] == datetime(2024, 1, 1, 0, 0, 0)
        assert kw["end_before"] == datetime(2024, 1, 31, 23, 59, 59)

    def test_empty_result(self, client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = client.get("/api/v1/projects/test-project/users")
        assert response.status_code == 200
        assert response.json()["data"] == []

    def test_service_error_returns_500(self, client, mock_trace_reader):
        mock_trace_reader.list_users.side_effect = Exception("ClickHouse down")
        response = client.get("/api/v1/projects/test-project/users")
        assert response.status_code == 500

    def test_multiple_users(self, client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [
                {
                    "user_id": "alice",
                    "trace_count": 20,
                    "last_trace_time": datetime(2024, 1, 15),
                    "total_input_tokens": 2000,
                    "total_output_tokens": 3000,
                    "total_cost": 0.10,
                },
                {
                    "user_id": "bob",
                    "trace_count": 5,
                    "last_trace_time": datetime(2024, 1, 10),
                    "total_input_tokens": 300,
                    "total_output_tokens": 500,
                    "total_cost": 0.02,
                },
                {
                    "user_id": "charlie",
                    "trace_count": 1,
                    "last_trace_time": datetime(2024, 1, 5),
                    "total_input_tokens": None,
                    "total_output_tokens": None,
                    "total_cost": None,
                },
            ],
            "meta": {"page": 0, "limit": 50, "total": 3},
        }
        response = client.get("/api/v1/projects/test-project/users")
        assert response.status_code == 200
        data = response.json()["data"]
        assert len(data) == 3
        assert data[0]["user_id"] == "alice"
        assert data[0]["total_input_tokens"] == 2000
        assert data[0]["total_output_tokens"] == 3000
        assert data[0]["total_cost"] == 0.10
        assert data[2]["trace_count"] == 1
        assert data[2]["total_input_tokens"] is None
        assert data[2]["total_output_tokens"] is None
        assert data[2]["total_cost"] is None


class TestRetentionGate:
    def test_list_users_clamps_default_query(self, free_plan_client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        response = free_plan_client.get("/api/v1/projects/test-project/users")
        assert response.status_code == 200
        kw = mock_trace_reader.list_users.call_args.kwargs
        assert kw["start_after"] is not None

    def test_list_users_clamps_old_start_after(self, free_plan_client, mock_trace_reader):
        mock_trace_reader.list_users.return_value = {
            "data": [],
            "meta": {"page": 0, "limit": 50, "total": 0},
        }
        old = _now_naive() - timedelta(days=30)
        response = free_plan_client.get(
            f"/api/v1/projects/test-project/users?start_after={old.isoformat()}"
        )
        assert response.status_code == 200
        kw = mock_trace_reader.list_users.call_args.kwargs
        expected = _now_naive() - timedelta(days=15, hours=1)
        assert abs((kw["start_after"] - expected).total_seconds()) < 2
