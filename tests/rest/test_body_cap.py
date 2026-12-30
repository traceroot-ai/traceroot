"""Body caps on routes that take a JSON body model.

FastAPI reads and parses a declared body before it resolves any dependency, auth
included, so without a cap an unauthenticated caller decides how much this
process reads and parses. Every such route reachable through the load balancer
must refuse an oversized body before the parser sees it.
"""

import re

import pytest
from fastapi import HTTPException
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.requests import Request

from rest.main import app
from rest.routers.public.request_body import read_capped_body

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
        # The test case save carries the eval routes' text fields, so it shares their cap.
        ("/api/v1/public/datasets/x/test-cases", 8 * MIB),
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


async def _post_then_disconnect(path: str) -> list[dict]:
    """Drive the app directly: declare 1000 bytes, send 10, then hang up."""
    sent: list[dict] = []
    messages = [
        {"type": "http.request", "body": b'{"a": "xxx', "more_body": True},
        {"type": "http.disconnect"},
    ]

    async def receive() -> dict:
        return messages.pop(0) if messages else {"type": "http.disconnect"}

    async def send(message: dict) -> None:
        sent.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "root_path": "",
        "query_string": b"",
        "headers": [(b"content-type", b"application/json"), (b"content-length", b"1000")],
        "client": ("127.0.0.1", 1234),
        "server": ("testserver", 80),
    }
    await app(scope, receive, send)
    return sent


async def test_a_client_that_hangs_up_mid_body_is_not_a_server_error(parses: list[int]) -> None:
    # The caller is gone, so nobody reads the answer: it must not surface as an
    # unhandled exception and a 500, which FastAPI's own body read never did.
    sent = await _post_then_disconnect("/api/v1/public/labels")
    assert sent[0]["status"] == 400
    assert parses == []


def _request(headers: list[tuple[bytes, bytes]], messages: list[dict]) -> Request:
    pending = list(messages)

    async def receive() -> dict:
        return pending.pop(0) if pending else {"type": "http.disconnect"}

    return Request({"type": "http", "method": "POST", "headers": headers}, receive)


def _too_large() -> HTTPException:
    return HTTPException(status_code=413, detail="Request body too large")


async def test_a_disconnect_while_reading_is_a_client_error() -> None:
    # The reader is shared, so trace ingest answers a hang-up the same way as the
    # routes that declare a body model.
    request = _request(
        [],
        [
            {"type": "http.request", "body": b"partial", "more_body": True},
            {"type": "http.disconnect"},
        ],
    )
    with pytest.raises(HTTPException) as excinfo:
        await read_capped_body(request, MIB, _too_large)
    assert excinfo.value.status_code == 400


@pytest.mark.parametrize(
    "declared",
    # Leading zeros are valid, and uvicorn passes on more digits than int() reads.
    ["\N{SUPERSCRIPT TWO}", "1\N{SUPERSCRIPT THREE}", "0" * 4300 + "2"],
    ids=["superscript", "digit and superscript", "more digits than int() reads"],
)
async def test_a_content_length_int_cannot_read_leaves_the_count_to_decide(declared: str) -> None:
    request = _request(
        [(b"content-length", declared.encode("latin-1"))],
        [{"type": "http.request", "body": b"{}"}],
    )
    assert await read_capped_body(request, MIB, _too_large) == b"{}"


def test_every_capped_operation_documents_the_413() -> None:
    from rest.openapi_public import build_public_schema

    paths = build_public_schema(app)["paths"]
    missing = [
        f"{method} {route.path}"
        for route in _body_routes()
        if route.path.startswith("/api/v1/public/")
        for method in route.methods
        if "413" not in paths[route.path][method.lower()]["responses"]
    ]
    assert missing == []


def test_operations_without_a_body_do_not_gain_a_413() -> None:
    from rest.openapi_public import build_public_schema

    paths = build_public_schema(app)["paths"]
    for method, path in [
        ("get", "/api/v1/public/detectors"),
        ("delete", "/api/v1/public/detectors/{detector_id}"),
        ("get", "/api/v1/public/widgets/{widget_id}"),
    ]:
        assert "413" not in paths[path][method]["responses"], f"{method} {path}"
