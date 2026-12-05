"""Body caps on routes that take a JSON body model.

FastAPI reads and parses a declared body before it resolves any dependency, auth
included, so without a cap an unauthenticated caller decides how much this
process reads and parses. Every such route reachable through the load balancer
must refuse an oversized body before the parser sees it.
"""

import re

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.requests import Request

from rest.main import app

MIB = 1024 * 1024
# Above every route's cap, the largest being the eval routes' 8 MiB.
OVERSIZED = 8 * MIB + 1
# Capped before routing by its own middleware, with its own tests.
SQL_PATH = "/api/v1/public/sql"
TOO_LARGE = {"detail": "Request body too large"}


def _body_routes() -> list[APIRoute]:
    return [
        route
        for route in app.routes
        if isinstance(route, APIRoute)
        and route.body_field is not None
        and not route.path.startswith("/api/v1/internal/")
        and route.path != SQL_PATH
    ]


def _concrete(path: str) -> str:
    return re.sub(r"\{[^}]+\}", "x", path)


def _cases() -> list:
    return [
        pytest.param(method, _concrete(route.path), id=f"{method} {route.path}")
        for route in _body_routes()
        for method in sorted(route.methods)
    ]


@pytest.fixture
def parses(monkeypatch) -> list[int]:
    """Record every body FastAPI hands to the JSON parser."""
    seen: list[int] = []
    original = Request.json

    async def spy(self):
        seen.append(len(await self.body()))
        return await original(self)

    monkeypatch.setattr(Request, "json", spy)
    return seen


@pytest.fixture
def client() -> TestClient:
    return TestClient(app)


def test_there_are_body_routes_to_check() -> None:
    # Guards the parametrization below against silently checking nothing.
    assert len(_body_routes()) >= 20


@pytest.mark.parametrize(("method", "path"), _cases())
def test_an_oversized_body_is_refused_before_it_is_parsed(
    method: str, path: str, client: TestClient, parses: list[int]
) -> None:
    # No credential at all: the cap must hold before auth, which is the point.
    resp = client.request(
        method,
        path,
        content=b"[" + b"0," * (OVERSIZED // 2) + b"0]",
        headers={"content-type": "application/json"},
    )
    assert resp.status_code == 413
    assert resp.json() == TOO_LARGE
    assert parses == []


def test_a_chunked_body_is_stopped_once_it_passes_the_cap(
    client: TestClient, parses: list[int]
) -> None:
    # No Content-Length to refuse up front, so the running count must stop it.
    def chunks():
        for _ in range(OVERSIZED // (64 * 1024) + 1):
            yield b" " * (64 * 1024)

    resp = client.post(
        "/api/v1/public/labels", content=chunks(), headers={"content-type": "application/json"}
    )
    assert resp.status_code == 413
    assert resp.json() == TOO_LARGE
    assert parses == []


@pytest.mark.parametrize(
    ("path", "size"),
    [
        ("/api/v1/public/labels", 1 * MIB),
        ("/api/v1/public/evaluation-runs/x/results", 8 * MIB),
    ],
)
def test_a_body_at_the_cap_reaches_auth(
    path: str, size: int, client: TestClient, parses: list[int]
) -> None:
    # One JSON string padded to exactly the cap: read, parsed, then refused by auth.
    body = b'{"pad": "' + b"x" * (size - len(b'{"pad": ""}')) + b'"}'
    assert len(body) == size
    resp = client.post(path, content=body, headers={"content-type": "application/json"})
    assert resp.status_code == 401
    assert parses == [size]


def test_one_byte_over_the_default_cap_is_refused(client: TestClient, parses: list[int]) -> None:
    body = b'{"pad": "' + b"x" * (MIB + 1 - len(b'{"pad": ""}')) + b'"}'
    resp = client.post(
        "/api/v1/public/labels", content=body, headers={"content-type": "application/json"}
    )
    assert resp.status_code == 413
    assert parses == []


def test_every_body_route_uses_the_capped_route_class() -> None:
    # A new router that forgets the route class would parse unbounded bodies again.
    from rest.routers.public.request_body import CappedBodyRoute

    uncapped = [route.path for route in _body_routes() if not isinstance(route, CappedBodyRoute)]
    assert uncapped == []
