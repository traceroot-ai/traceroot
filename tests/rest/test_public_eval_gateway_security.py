"""Security tests for the public offline-eval gateway (a reverse proxy).

The gateway concatenates a caller-influenced subpath onto the control-plane
origin and relays headers across the trust boundary, so the properties under
test here are the ones that keep it from becoming an open proxy:

* only the eight real upstream routes are reachable, and nothing containing a
  dot-segment (raw or percent-encoded) is ever forwarded;
* forwarded headers are an allowlist — the caller's session `Cookie` and its
  `X-Forwarded-For` never reach the control plane;
* every route is rate limited and stamps the limiter identity;
* the gateway's own validation errors use the documented `{"detail": "<str>"}`
  envelope, and a field the gateway does not model still reaches the handler.

Every test asserts on the *forwarded upstream request* (or on its absence), not
just on the status code, so a regression that forwards the wrong thing fails.
"""

import json

import pytest
import respx
from fastapi import Request
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient
from httpx import Response

import rest.routers.public.eval as eval_gateway
from rest.main import app, validation_exception_handler
from rest.rate_limit import limiter
from rest.routers.public.deps import (
    AuthResult,
    authenticate_and_stamp_identity,
    authenticate_and_stamp_public_caller,
    authenticate_api_key,
)

UI = "http://localhost:3000"
AUTH_HEADER = {"Authorization": "Bearer tr_sometoken"}

VALID_RUN = {
    "evaluation_name": "e",
    "dataset_id": "d",
    "candidate_version": "v1",
}


@pytest.fixture()
def client():
    app.dependency_overrides[authenticate_api_key] = lambda: AuthResult(
        project_id="proj-A",
        workspace_id="ws-1",
        billing_plan="enterprise",
        ingestion_blocked=False,
    )
    yield TestClient(app)


@pytest.fixture()
def upstream():
    """Catch-all mock for the control plane; `.calls` proves what was forwarded."""
    with respx.mock(assert_all_called=False) as mock:
        mock.route().mock(return_value=Response(200, json={"ok": True}))
        yield mock


# --- Path traversal / route allowlist ---------------------------------------


class TestUpstreamPathAllowlist:
    @pytest.mark.parametrize(
        ("method", "path", "body"),
        [
            # Percent-encoded traversal: uvicorn (and TestClient) unquote the path
            # before routing, so `..%2F` reaches the handler as `../`, and httpx
            # would then collapse it against the control-plane origin.
            ("POST", "/api/v1/public/datasets/..%2F..%2Finternal%2Fvalidate-api-key", {}),
            ("GET", "/api/v1/public/dataset-versions/..%2F..%2Fauth%2Fsign-up%2Femail", None),
            # Single-level traversal through a typed route's `{run_id}`: a valid
            # body, so the request reaches the handler and only the path is at issue.
            ("POST", "/api/v1/public/evaluation-runs/%2e%2e/complete", {"status": "completed"}),
            # Double-encoded traversal arrives with a literal `%`.
            ("POST", "/api/v1/public/datasets/%252e%252e%252finternal", {}),
            # Backslash and absolute-URL smuggling.
            ("POST", "/api/v1/public/datasets/..%5C..%5Cinternal", {}),
            ("POST", "/api/v1/public/datasets/http:%2F%2Fevil.example%2Fx", {}),
        ],
    )
    def test_traversal_attempts_are_404_and_never_forwarded(
        self, client, upstream, method, path, body
    ):
        resp = client.request(method, path, headers=AUTH_HEADER, json=body)
        assert resp.status_code == 404, resp.text
        assert resp.json() == {"detail": "Not found"}
        # The security property: nothing left the process.
        assert upstream.calls.call_count == 0

    @pytest.mark.parametrize(
        "path",
        [
            # Shapes that are not real upstream routes.
            "/api/v1/public/datasets/ds1/versions/v1/extra",
            "/api/v1/public/evaluation-runs/run1/results/tc1/unknown",
            "/api/v1/public/evaluation-runs/run1/anything",
        ],
    )
    def test_unknown_route_shapes_are_404_and_never_forwarded(self, client, upstream, path):
        resp = client.post(path, headers=AUTH_HEADER, json={})
        assert resp.status_code == 404
        assert upstream.calls.call_count == 0

    def test_method_not_implemented_upstream_is_not_forwarded(self, client, upstream):
        # `datasets/{id}/versions` is GET+POST upstream; PATCH is not a real route.
        resp = client.patch("/api/v1/public/datasets/ds1/versions", headers=AUTH_HEADER, json={})
        assert resp.status_code == 404
        assert upstream.calls.call_count == 0

    @pytest.mark.parametrize(
        ("method", "path", "expected_upstream"),
        [
            (
                "POST",
                "/api/v1/public/evaluation-runs/run1/results/tc1/scores",
                f"{UI}/api/public/evaluation-runs/run1/results/tc1/scores",
            ),
            (
                "POST",
                "/api/v1/public/evaluation-runs/run1/results/tc1/human-score",
                f"{UI}/api/public/evaluation-runs/run1/results/tc1/human-score",
            ),
        ],
    )
    def test_real_routes_still_forward_unchanged(
        self, client, upstream, method, path, expected_upstream
    ):
        resp = client.request(method, path, headers=AUTH_HEADER)
        assert resp.status_code == 200
        assert upstream.calls.call_count == 1
        assert str(upstream.calls.last.request.url) == expected_upstream

    def test_typed_route_forwards_its_run_id(self, client, upstream):
        resp = client.post(
            "/api/v1/public/evaluation-runs/run1/complete",
            headers=AUTH_HEADER,
            json={"status": "completed"},
        )
        assert resp.status_code == 200
        assert (
            str(upstream.calls.last.request.url) == f"{UI}/api/public/evaluation-runs/run1/complete"
        )

    @pytest.mark.parametrize(
        ("method", "path", "body"),
        [
            # Trailing and repeated slashes must not fall through to the untyped
            # catch-all and collapse back onto a typed evaluation-run route
            # without Pydantic validation.
            ("POST", "/api/v1/public/evaluation-runs/", {"invalid": True}),
            ("POST", "/api/v1/public/evaluation-runs/run1/results/", {"invalid": True}),
            ("POST", "/api/v1/public/evaluation-runs/run1//results", {"invalid": True}),
            ("POST", "/api/v1/public/evaluation-runs//run1/results", {"invalid": True}),
            ("POST", "/api/v1/public/evaluation-runs/run1/complete/", {"invalid": True}),
            ("POST", "/api/v1/public/evaluation-runs/run1//complete", {"invalid": True}),
            ("POST", "/api/v1/public/evaluation-runs//run1/complete", {"invalid": True}),
            # Empty segments on untyped evaluation-run and dataset routes must
            # also fail closed rather than relying on path normalization.
            ("POST", "/api/v1/public/evaluation-runs/run1/results/tc1/scores/", {}),
            ("POST", "/api/v1/public/evaluation-runs/run1/results//tc1/scores", {}),
            ("POST", "/api/v1/public/datasets/", {}),
            ("PATCH", "/api/v1/public/datasets/ds1/", {}),
            ("PATCH", "/api/v1/public/datasets//ds1", {}),
            ("POST", "/api/v1/public/datasets/ds1//versions", {}),
            ("POST", "/api/v1/public/datasets/ds1/versions/", {}),
        ],
    )
    def test_empty_path_segments_are_404_and_never_forwarded(
        self, client, upstream, method, path, body
    ):
        resp = client.request(method, path, headers=AUTH_HEADER, json=body)
        assert resp.status_code == 404, resp.text
        assert resp.json() == {"detail": "Not found"}
        assert upstream.calls.call_count == 0


# --- Header allowlist --------------------------------------------------------


class TestForwardedHeaderAllowlist:
    def test_cookie_and_spoofable_headers_are_stripped(self, client, upstream, monkeypatch):
        monkeypatch.setattr(eval_gateway.settings, "internal_api_secret", "gateway-test-secret")
        # A write: the reads are no longer forwarded, so the header allowlist is exercised
        # on the traffic that still crosses the boundary.
        resp = client.post(
            "/api/v1/public/datasets",
            json={"dataset_id": "ds1", "name": "x"},
            headers={
                **AUTH_HEADER,
                "Cookie": "better-auth.session_token=stolen",
                "X-Forwarded-For": "1.2.3.4",
                "X-Real-Ip": "1.2.3.4",
                "X-Internal-Secret": "guessed",
                "Te": "trailers",
                "User-Agent": "traceroot-sdk/1.0",
            },
        )
        assert resp.status_code == 200
        forwarded = upstream.calls.last.request.headers
        # The confused-deputy credential must not cross the trust boundary.
        assert "cookie" not in forwarded
        for name in ("x-forwarded-for", "x-real-ip", "te"):
            assert name not in forwarded, name
        # What the SDK legitimately needs still arrives.
        assert forwarded["x-internal-secret"] == "gateway-test-secret"
        assert forwarded["authorization"] == "Bearer tr_sometoken"
        assert forwarded["user-agent"] == "traceroot-sdk/1.0"

    def test_allowlisted_tracing_headers_are_forwarded(self, client, upstream):
        traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
        client.post(
            "/api/v1/public/datasets",
            json={"dataset_id": "ds1", "name": "x"},
            headers={**AUTH_HEADER, "traceparent": traceparent, "Idempotency-Key": "k1"},
        )
        forwarded = upstream.calls.last.request.headers
        assert forwarded["traceparent"] == traceparent
        assert forwarded["idempotency-key"] == "k1"


# --- Rate limiting -----------------------------------------------------------


def _eval_routes():
    return [
        r
        for r in app.routes
        if getattr(r, "endpoint", None) is not None
        and getattr(r.endpoint, "__module__", "") == eval_gateway.__name__
    ]


class TestRateLimiting:
    def test_every_eval_route_is_registered_with_the_limiter(self):
        routes = _eval_routes()
        assert routes, "no eval gateway routes found"
        registered = set(limiter._dynamic_route_limits)
        for route in routes:
            name = f"{eval_gateway.__name__}.{route.endpoint.__name__}"
            assert name in registered, f"{name} has no rate limit"

    def test_every_eval_route_stamps_the_rate_limit_identity(self):
        """Without the stamped dependency the limiter keys off an unstamped
        request.state, so the decorator above would be inert.

        The typed reads take the dual credential (API key or user login), stamped by
        its own dependency; every other route, including each catch-all, stays on the
        API-key one.
        """
        # The typed reads are the published GET routes: the catch-alls are hidden, and the
        # typed writes are POSTs. Derived from the routes rather than listed, so the set
        # can't name a route that doesn't exist, and a read added later is covered.
        typed_reads = {
            route.endpoint.__name__
            for route in _eval_routes()
            if route.include_in_schema and route.methods == {"GET"}
        }
        assert {
            "list_datasets",
            "get_dataset",
            "list_dataset_versions",
            "get_dataset_version",
        } <= typed_reads, typed_reads
        for route in _eval_routes():
            calls = [d.call for d in route.dependant.dependencies]
            if route.endpoint.__name__ in typed_reads:
                assert authenticate_and_stamp_public_caller in calls, route.path
                assert authenticate_and_stamp_identity not in calls, route.path
            else:
                assert authenticate_and_stamp_identity in calls, route.path
                assert authenticate_and_stamp_public_caller not in calls, route.path


# --- Body cap ----------------------------------------------------------------


def test_oversized_body_is_rejected_before_forwarding(client, upstream, monkeypatch):
    monkeypatch.setattr(eval_gateway, "_MAX_FORWARD_BODY_BYTES", 16)
    resp = client.post(
        "/api/v1/public/evaluation-runs/run1/results/tc1/scores",
        headers=AUTH_HEADER,
        content=b"x" * 64,
    )
    assert resp.status_code == 413
    assert resp.json() == {"detail": "Request body too large"}
    assert upstream.calls.call_count == 0


# --- Error envelope ----------------------------------------------------------


class TestErrorEnvelope:
    def test_gateway_validation_error_uses_the_detail_string_envelope(self, client, upstream):
        resp = client.post(
            "/api/v1/public/evaluation-runs",
            headers=AUTH_HEADER,
            json={**VALID_RUN, "case_count": -1},
        )
        assert resp.status_code == 422
        body = resp.json()
        # Not FastAPI's default list-of-objects: an SDK formats this as a message.
        assert isinstance(body["detail"], str)
        assert "case_count" in body["detail"]
        assert upstream.calls.call_count == 0

    def test_upstream_error_reads_the_same_shape(self, client):
        with respx.mock(assert_all_called=False) as mock:
            mock.route().mock(return_value=Response(400, json={"error": "bad dataset"}))
            resp = client.post(
                "/api/v1/public/evaluation-runs", headers=AUTH_HEADER, json=VALID_RUN
            )
        assert resp.status_code == 400
        assert resp.json() == {"detail": "bad dataset"}

    async def test_non_public_routes_keep_fastapis_default_envelope(self):
        """The string envelope is the *public* contract; the dashboard/internal
        routes keep FastAPI's default body, which the Next.js app already parses."""
        errors = [{"loc": ("query", "limit"), "msg": "Input should be <= 200", "type": "le"}]
        request = Request(
            {"type": "http", "method": "GET", "path": "/api/v1/traces", "headers": []}
        )
        resp = await validation_exception_handler(request, RequestValidationError(errors))
        assert isinstance(json.loads(resp.body)["detail"], list)


# --- Verbatim body forwarding ------------------------------------------------


def test_unmodelled_field_still_reaches_the_handler(client, upstream):
    """The gateway must not be the strictness gate — a
    field a newer SDK adds has to reach the Prisma-owned handler that owns it."""
    resp = client.post(
        "/api/v1/public/evaluation-runs",
        headers=AUTH_HEADER,
        json={**VALID_RUN, "field_from_a_newer_sdk": "keep-me"},
    )
    assert resp.status_code == 200
    assert upstream.calls.call_count == 1
    assert b"field_from_a_newer_sdk" in upstream.calls.last.request.content


@pytest.mark.parametrize(
    ("path", "raw_body"),
    [
        (
            "/api/v1/public/evaluation-runs",
            b'{"evaluation_name":"e","dataset_id":"d","candidate_version":"v1","scorers":[{"name":"s","version":"1","threshold":1e309}]}',
        ),
        (
            "/api/v1/public/evaluation-runs",
            b'{"evaluation_name":"e","dataset_id":"d","candidate_version":"v1","scorers":[{"name":"s","version":"1","threshold":NaN}]}',
        ),
        (
            "/api/v1/public/evaluation-runs/run1/results",
            b'{"test_case_id":"tc1","input":"p","status":"passed","cost":1e309}',
        ),
        (
            "/api/v1/public/evaluation-runs/run1/results",
            b'{"test_case_id":"tc1","input":"p","status":"passed","scores":[{"scorer_name":"s","scorer_version":"1","numeric_value":Infinity}]}',
        ),
        (
            "/api/v1/public/evaluation-runs/run1/complete",
            b'{"status":"completed","scorers":[{"name":"s","version":"1","emitted_metrics":[{"name":"m","threshold":-1e309}]}]}',
        ),
    ],
)
def test_non_finite_json_numbers_are_422_and_never_forwarded(client, upstream, path, raw_body):
    """Overflowed (1e309) and bare NaN/Infinity tokens must fail at the gateway, not 400 upstream."""
    resp = client.post(
        path,
        headers={**AUTH_HEADER, "Content-Type": "application/json"},
        content=raw_body,
    )
    assert resp.status_code == 422, resp.text
    assert isinstance(resp.json()["detail"], str)
    assert upstream.calls.call_count == 0


def test_finite_multi_score_result_payload_is_forwarded(client, upstream):
    """Positive control: finite scores and cost pass validation and forward upstream cleanly."""
    payload = {
        "test_case_id": "tc1",
        "input": "p",
        "status": "passed",
        "cost": 0.02,
        "scores": [
            {"scorer_name": "a", "scorer_version": "1", "numeric_value": 0.8},
            {"scorer_name": "b", "scorer_version": "1", "numeric_value": -1.5},
        ],
    }
    resp = client.post(
        "/api/v1/public/evaluation-runs/run1/results",
        headers=AUTH_HEADER,
        json=payload,
    )
    assert resp.status_code == 200
    assert upstream.calls.call_count == 1
    assert json.loads(upstream.calls.last.request.content) == payload
