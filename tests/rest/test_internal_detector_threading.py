"""The detector routes' ClickHouse calls block, so they must not run on the event loop."""

import asyncio
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from rest.routers.internal import detectors
from shared.config import settings

_RUN = {
    "run_id": "r1",
    "detector_id": "d1",
    "project_id": "p1",
    "trace_id": "t1",
    "status": "completed",
}
_FINDING = {
    "finding_id": "f1",
    "project_id": "p1",
    "trace_id": "t1",
    "summary": "s",
    "payload": "[]",
}


@pytest.mark.parametrize(
    "method, path, kwargs",
    [
        ("POST", "/detector-runs", {"json": _RUN}),
        ("POST", "/detector-findings", {"json": _FINDING}),
        ("GET", "/detector-runs", {"params": {"project_id": "p1", "detector_id": "d1"}}),
        ("GET", "/traces/t1/time-since-last-span", {"params": {"project_id": "p1"}}),
        (
            "GET",
            "/detector-window-summary",
            {"params": {"project_id": "p1", "start_after": "2026-01-01T00:00:00"}},
        ),
    ],
)
def test_clickhouse_call_runs_off_the_event_loop(monkeypatch, method, path, kwargs):
    on_loop: list[bool] = []

    def query(*_args, **_kwargs):
        try:
            asyncio.get_running_loop()
            on_loop.append(True)
        except RuntimeError:
            on_loop.append(False)
        return MagicMock(result_rows=[], column_names=[], first_row=[0])

    monkeypatch.setattr(detectors, "get_clickhouse_client", lambda: MagicMock(query=query))
    monkeypatch.setattr(settings, "internal_api_secret", "secret")
    app = FastAPI()
    app.include_router(detectors.router)

    response = TestClient(app).request(
        method,
        path,
        headers={"X-Internal-Secret": "secret"},
        **kwargs,
    )

    assert response.status_code == 200, response.text
    assert on_loop and not any(on_loop)
