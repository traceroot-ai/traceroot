"""Path-id validation on every public write route that names a resource by id.

Same harness as the update-route tests, whose helpers these import.
"""

import pytest
import respx
from httpx import Response

from tests.rest.test_public_update_routes import (
    DETECTOR_ROW,
    INTERNAL,
    USER_HEADER,
    _client,
    _mock_account_auth,
    _mock_patch,
    _patch,
)

# (method, public path template, minimal valid body, minimal valid query)
_WRITE_ROUTES = [
    ("PATCH", "/api/v1/public/workspaces/{id}", {"name": "Beta"}, None),
    ("PATCH", "/api/v1/public/projects/{id}", {"name": "Checkout"}, None),
    ("PATCH", "/api/v1/public/detectors/{id}", {"project_id": "proj-1", "name": "D"}, None),
    ("PATCH", "/api/v1/public/dashboards/{id}", {"project_id": "proj-1", "name": "Spend"}, None),
    ("PATCH", "/api/v1/public/widgets/{id}", {"project_id": "proj-1", "title": "Cost"}, None),
    ("PATCH", "/api/v1/public/alerts/{id}", {"project_id": "proj-1", "threshold": 1}, None),
    (
        "PATCH",
        "/api/v1/public/alerts/{id}/status",
        {"project_id": "proj-1", "status": "PAUSED"},
        None,
    ),
    ("PATCH", "/api/v1/public/loops/{id}", {"project_id": "proj-1", "name": "L"}, None),
    (
        "PATCH",
        "/api/v1/public/loops/{id}/status",
        {"project_id": "proj-1", "status": "paused"},
        None,
    ),
    ("POST", "/api/v1/public/loops/{id}/runs", {"project_id": "proj-1"}, None),
    (
        "PATCH",
        "/api/v1/public/signals/{id}/status",
        {"project_id": "proj-1", "status": "resolved"},
        None,
    ),
    ("DELETE", "/api/v1/public/workspaces/{id}", None, {"name": "Alpha", "reason": "cleanup"}),
    ("DELETE", "/api/v1/public/projects/{id}", None, {"reason": "cleanup"}),
    (
        "DELETE",
        "/api/v1/public/detectors/{id}",
        None,
        {"project_id": "proj-1", "reason": "cleanup"},
    ),
    (
        "DELETE",
        "/api/v1/public/dashboards/{id}",
        None,
        {"project_id": "proj-1", "reason": "cleanup"},
    ),
    ("DELETE", "/api/v1/public/widgets/{id}", None, {"project_id": "proj-1", "reason": "cleanup"}),
    ("DELETE", "/api/v1/public/alerts/{id}", None, {"project_id": "proj-1", "reason": "cleanup"}),
    ("DELETE", "/api/v1/public/loops/{id}", None, {"project_id": "proj-1", "reason": "cleanup"}),
]


@respx.mock
@pytest.mark.parametrize("encoded_id", ["%2e", "%2e%2e", "det%3Fx%3D1"])
@pytest.mark.parametrize(("method", "path_template", "body", "params"), _WRITE_ROUTES)
def test_unsafe_path_id_is_404_and_never_forwarded(method, path_template, body, params, encoded_id):
    """A dot-segment or an id with reserved characters is refused before any internal write."""
    _mock_account_auth()
    write = respx.route(url__startswith=INTERNAL).mock(return_value=Response(200, json={}))

    resp = _client().request(
        method,
        path_template.format(id=encoded_id),
        json=body,
        params=params,
        headers=USER_HEADER,
    )

    assert resp.status_code == 404
    assert resp.json() == {"detail": "Not found"}
    assert write.call_count == 0


@respx.mock
@pytest.mark.parametrize(
    "resource_id",
    [
        "3f2b8c1e-5d47-4a90-9c6e-1b7a2d8e4f05",
        "default_3f2b8c1e-5d47-4a90-9c6e-1b7a2d8e4f05",
    ],
)
def test_uuid_path_ids_are_forwarded_unchanged(resource_id):
    _mock_account_auth()
    write = _mock_patch(
        f"{INTERNAL}/detectors/{resource_id}",
        {"updated": True, "changed": [], "detector": DETECTOR_ROW},
    )

    resp = _patch(f"/detectors/{resource_id}", {"project_id": "proj-1", "name": "D"})

    assert resp.status_code == 200
    assert write.call_count == 1
    assert write.calls.last.request.url.path == f"/api/internal/write/detectors/{resource_id}"
