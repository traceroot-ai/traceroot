"""Integration tests for the public route that saves a trace as a test case.

Same harness as the project-write tests: the real account-scope dependency, with
the internal write route mocked by ``respx``. The route lives under the dataset
prefix, where the offline-eval gateway's POST catch-all forwards the SDK's
API-key writes, so these tests also pin that the typed route wins for its own
path while the catch-all still serves every other dataset request.
"""

import json

import httpx
import pytest
import respx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.routing import APIRoute
from httpx import Response
from jwt.algorithms import OKPAlgorithm

from rest.main import app
from rest.routers.public import deps
from rest.routers.public.deps import AuthResult, authenticate_api_key
from rest.routers.public.jwks_cache import JwksCache
from rest.schemas.eval import EVAL_METADATA_MAX, EVAL_PAYLOAD_TEXT_MAX
from shared.config import settings
from tests.rest.test_oauth_access_auth import ISSUER, KID, RESOURCE
from tests.rest.test_oauth_access_auth import JWKS_URL as OAUTH_JWKS_URL
from tests.rest.test_oauth_access_auth import _mint as _mint_oauth_token
from tests.rest.test_public_project_write import (
    BASE_URL,
    KEY_HEADER,
    USER_HEADER,
    _client,
    _mock_account_auth,
    _mock_write,
)
from tests.rest.test_write_auth import LIVE_URL, _install_jwt_signer, _mint_jwt

WRITE_URL = f"{BASE_URL}/api/internal/write/test-cases"
PATH = "/api/v1/public/datasets/ds-1/test-cases"
PUBLIC_UI = "https://app.example.test"
BODY = {"project_id": "proj-1", "trace_id": "trace-1"}

CASE_ROW = {
    "testCaseId": "tc_abc",
    "datasetId": "billing-regressions",
    "review": "needs_review",
    "expectedSet": True,
    "captureReason": "manual",
    "sourceTraceId": "trace-1",
    "sourceSpanId": "span-7",
    "sourceSpanName": "agent.run",
    "sourceSpanKind": "AGENT",
    "inputPreview": "Refund order 1234",
}
SAVED = {
    "created": True,
    "testCase": CASE_ROW,
    # The dataset row the web page loads by, beside the public id the case carries.
    "dataset": {"id": "clx-ds-row", "name": "Billing regressions"},
    "datasetVersionId": "dv-2",
    "versionNumber": 2,
}
ANSWER = {
    "created": True,
    "test_case": {
        "test_case_id": "tc_abc",
        "dataset_id": "billing-regressions",
        "review": "needs_review",
        "expected_set": True,
        "capture_reason": "manual",
        "source_trace_id": "trace-1",
        "source_span_id": "span-7",
        "source_span_name": "agent.run",
        "source_span_kind": "AGENT",
        "input_preview": "Refund order 1234",
    },
    "dataset_version_id": "dv-2",
    "version_number": 2,
    # The page loads a dataset by its row id, never by the public dataset id.
    "url": f"{PUBLIC_UI}/projects/proj-1/datasets/clx-ds-row",
}
ENVELOPE = {
    "actorUserId": "u1",
    "projectId": "proj-1",
    "datasetId": "ds-1",
    "traceId": "trace-1",
    "transport": "public-api",
}


@pytest.fixture(autouse=True)
def _public_ui(monkeypatch):
    monkeypatch.setattr(settings, "traceroot_public_ui_url", PUBLIC_UI)


def _sent(route) -> dict:
    return json.loads(route.calls.last.request.content)


# ── the save ────────────────────────────────────────────────────────────


@respx.mock
def test_a_session_token_saves_and_every_field_crosses_camelcased():
    _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)
    body = {**BODY, "span_id": "span-7", "expected": "Refund issued", "metadata": {"ticket": "T-9"}}

    resp = _client().post(PATH, json=body, headers=USER_HEADER)

    assert resp.status_code == 200
    assert resp.json() == ANSWER
    assert _sent(write) == {
        **ENVELOPE,
        "spanId": "span-7",
        "expected": "Refund issued",
        "metadata": {"ticket": "T-9"},
    }
    # Only the resolved user travels: the caller's own credential never reaches the service.
    assert "authorization" not in write.calls.last.request.headers


@respx.mock
@pytest.mark.parametrize(
    "extra", [{}, {"metadata": None}, {"span_id": None, "expected": None, "metadata": None}]
)
def test_absent_or_null_optionals_stay_out_of_the_internal_body(extra):
    """No span means the root span and no expected means none: the service decides both."""
    _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)

    resp = _client().post(PATH, json={**BODY, **extra}, headers=USER_HEADER)

    assert resp.status_code == 200
    assert _sent(write) == ENVELOPE


@respx.mock
def test_a_repeat_save_answers_the_existing_case_as_stored():
    """A case the web app saved earlier keeps its own review state and capture reason."""
    _mock_account_auth()
    existing = {**CASE_ROW, "review": "ready", "expectedSet": False, "captureReason": "error"}
    _mock_write(WRITE_URL, {**SAVED, "created": False, "testCase": existing})

    resp = _client().post(PATH, json=BODY, headers=USER_HEADER)

    assert resp.status_code == 200
    answer = resp.json()
    assert answer["created"] is False
    assert answer["test_case"]["review"] == "ready"
    assert answer["test_case"]["expected_set"] is False
    assert answer["test_case"]["capture_reason"] == "error"


@respx.mock
def test_the_dataset_row_stays_out_of_the_answer():
    _mock_account_auth()
    _mock_write(WRITE_URL, SAVED)

    resp = _client().post(PATH, json=BODY, headers=USER_HEADER)

    assert set(resp.json()) == {
        "created",
        "test_case",
        "dataset_version_id",
        "version_number",
        "url",
    }
    assert "dataset" not in resp.json()
    assert "Billing regressions" not in resp.text


@respx.mock
def test_a_cli_access_jwt_reaches_the_typed_route(monkeypatch):
    priv = _install_jwt_signer(monkeypatch)
    respx.post(LIVE_URL).mock(return_value=Response(200, json={"live": True}))
    write = _mock_write(WRITE_URL, SAVED)
    token = _mint_jwt(priv, sub="user-42", extra_claims={"sid": "sess-1"})

    resp = _client().post(PATH, json=BODY, headers={"Authorization": f"Bearer {token}"})

    assert resp.status_code == 200
    assert _sent(write)["actorUserId"] == "user-42"


# ── credentials the route refuses ──────────────────────────────────────


@respx.mock
def test_an_api_key_is_refused_and_nothing_is_forwarded():
    """A key has no user to record, so it gets a 403, never the gateway's forward."""
    write = _mock_write(WRITE_URL, SAVED)
    gateway = _mock_write(f"{BASE_URL}/api/public/datasets/ds-1/test-cases", {}, 201)

    resp = _client().post(PATH, json=BODY, headers=KEY_HEADER)

    assert resp.status_code == 403
    assert resp.json() == {
        "detail": "this operation requires a user login; API keys are project-scoped"
    }
    assert write.call_count == 0
    assert gateway.call_count == 0


@respx.mock
def test_an_oauth_token_is_refused(monkeypatch):
    priv = Ed25519PrivateKey.generate()
    jwk = OKPAlgorithm.to_jwk(priv.public_key(), as_dict=True)
    jwk.update(kid=KID, alg="EdDSA", use="sig")
    respx.get(OAUTH_JWKS_URL).mock(return_value=Response(200, json={"keys": [jwk]}))
    monkeypatch.setattr(deps, "get_jwks_cache", lambda: JwksCache(OAUTH_JWKS_URL))
    monkeypatch.setattr(settings, "traceroot_oauth_issuer", ISSUER)
    monkeypatch.setattr(settings, "traceroot_oauth_audiences", RESOURCE)
    write = _mock_write(WRITE_URL, SAVED)

    resp = _client().post(
        PATH, json=BODY, headers={"Authorization": f"Bearer {_mint_oauth_token(priv)}"}
    )

    assert resp.status_code == 403
    assert resp.json() == {"detail": "This endpoint takes a user login, not an OAuth token"}
    assert write.call_count == 0


# ── route order against the gateway's catch-all ──────────────────────────


def _route_index(path: str, method: str) -> int:
    for index, route in enumerate(app.routes):
        if isinstance(route, APIRoute) and route.path == path and method in route.methods:
            return index
    raise AssertionError(f"no {method} {path} route")


def test_the_typed_route_is_registered_before_the_dataset_catch_all():
    typed = _route_index("/api/v1/public/datasets/{dataset_id}/test-cases", "POST")
    catch_all = _route_index("/api/v1/public/datasets/{subpath:path}", "POST")
    assert typed < catch_all


@pytest.fixture()
def api_key_auth():
    app.dependency_overrides[authenticate_api_key] = lambda: AuthResult(
        project_id="proj-1", workspace_id="ws-1", billing_plan="pro", ingestion_blocked=False
    )


@respx.mock
def test_the_catch_all_still_forwards_the_sdk_dataset_writes(api_key_auth):
    publish = _mock_write(
        f"{BASE_URL}/api/public/datasets/ds-1/versions",
        {"dataset_version_id": "dv-3", "version_number": 3},
        201,
    )
    edit = respx.patch(f"{BASE_URL}/api/public/datasets/ds-1").mock(
        return_value=Response(200, json={"dataset_id": "ds-1", "name": "Billing"})
    )
    client = _client()

    resp = client.post(
        "/api/v1/public/datasets/ds-1/versions",
        json={"base_version_id": None, "changes": []},
        headers=KEY_HEADER,
    )
    assert resp.status_code == 201
    assert publish.call_count == 1

    resp = client.patch(
        "/api/v1/public/datasets/ds-1", json={"name": "Billing"}, headers=KEY_HEADER
    )
    assert resp.status_code == 200
    assert edit.call_count == 1


@respx.mock
def test_other_verbs_on_the_path_still_fall_to_the_catch_all(api_key_auth):
    """GET and PATCH reach the catch-all, whose allowlist refuses them (404, not a 405)."""
    upstream = respx.route(url=f"{BASE_URL}/api/public/datasets/ds-1/test-cases").mock(
        return_value=Response(200, json={})
    )
    client = _client()

    for method in ("GET", "PATCH"):
        resp = client.request(method, PATH, headers=KEY_HEADER, json={})
        assert resp.status_code == 404, method
        assert resp.json() == {"detail": "Not found"}, method
    assert upstream.call_count == 0


# ── the write service's answers ─────────────────────────────────────────


@respx.mock
@pytest.mark.parametrize(
    ("status", "message"),
    [
        (400, "The span has no input to save"),
        (403, "Data outside retention window"),
        (404, "This trace has no root span; pass a span ID"),
        (409, "This span is already saved as tc_abc with a different expected answer"),
    ],
)
def test_the_service_errors_pass_through_verbatim(status, message):
    _mock_account_auth()
    _mock_write(WRITE_URL, {"error": message}, status)

    resp = _client().post(PATH, json=BODY, headers=USER_HEADER)

    assert resp.status_code == status
    assert resp.json() == {"detail": message}


@respx.mock
@pytest.mark.parametrize("status", [201, 401, 422, 500, 502])
def test_an_unexpected_status_is_a_503(status):
    _mock_account_auth()
    _mock_write(WRITE_URL, SAVED, status)

    resp = _client().post(PATH, json=BODY, headers=USER_HEADER)

    assert resp.status_code == 503
    assert resp.json() == {"detail": "Write service error"}


@respx.mock
def test_a_timeout_is_a_503():
    _mock_account_auth()
    respx.post(WRITE_URL).mock(side_effect=httpx.ReadTimeout("write service too slow"))

    resp = _client().post(PATH, json=BODY, headers=USER_HEADER)

    assert resp.status_code == 503
    assert resp.json() == {"detail": "Write service unavailable"}


@respx.mock
@pytest.mark.parametrize(
    "payload",
    [
        {key: value for key, value in SAVED.items() if key != "dataset"},
        {**SAVED, "dataset": None},
        {**SAVED, "dataset": {"name": "Billing regressions"}},
        {**SAVED, "dataset": {"id": None, "name": "Billing regressions"}},
        {**SAVED, "dataset": {"id": "", "name": "Billing regressions"}},
        {**SAVED, "dataset": {"id": 7, "name": "Billing regressions"}},
        {**SAVED, "dataset": "clx-ds-row"},
        {key: value for key, value in SAVED.items() if key != "testCase"},
        {**SAVED, "testCase": {key: v for key, v in CASE_ROW.items() if key != "testCaseId"}},
        {**SAVED, "testCase": {**CASE_ROW, "review": "approved"}},
        {**SAVED, "versionNumber": None},
        {**SAVED, "created": None},
        # JSON types only: pydantic's lax bool and int would make each of these a receipt.
        {**SAVED, "versionNumber": True},
        {**SAVED, "versionNumber": "2"},
        {**SAVED, "created": "true"},
        {**SAVED, "testCase": {**CASE_ROW, "expectedSet": 1}},
    ],
)
def test_a_malformed_success_body_is_a_503(payload):
    _mock_account_auth()
    _mock_write(WRITE_URL, payload)

    resp = _client().post(PATH, json=BODY, headers=USER_HEADER)

    assert resp.status_code == 503
    assert resp.json() == {"detail": "Write service error"}


# ── bodies refused before any write ─────────────────────────────────────


@respx.mock
@pytest.mark.parametrize(
    ("override", "field"),
    [
        ({"capture_reason": "manual"}, "capture_reason"),
        ({"review": "ready"}, "review"),
        ({"input": "Refund order 1234"}, "input"),
        ({"expected": 42}, "expected"),
        ({"trace_id": None}, "trace_id"),
    ],
)
def test_bad_bodies_are_a_422_naming_the_field(override, field):
    _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)

    resp = _client().post(PATH, json={**BODY, **override}, headers=USER_HEADER)

    assert resp.status_code == 422
    assert resp.json()["detail"].startswith(f"{field}:")
    assert write.call_count == 0


@respx.mock
def test_metadata_at_the_services_cap_is_forwarded_and_one_over_is_a_422():
    """Measured as the service measures it: ``JSON.stringify``, with no spaces."""
    _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)
    frame = len('{"blob":""}')
    at_cap = {"blob": "b" * (EVAL_METADATA_MAX - frame)}

    resp = _client().post(PATH, json={**BODY, "metadata": at_cap}, headers=USER_HEADER)

    assert resp.status_code == 200
    assert _sent(write)["metadata"] == at_cap

    over = {"blob": "b" * (EVAL_METADATA_MAX - frame + 1)}
    resp = _client().post(PATH, json={**BODY, "metadata": over}, headers=USER_HEADER)

    assert resp.status_code == 422
    # The whole sentence: no validator names, no "Value error, ", no "(and 1 more error(s))".
    assert resp.json() == {
        "detail": f"metadata: metadata must serialize to at most {EVAL_METADATA_MAX} characters"
    }
    assert write.call_count == 1


def _raw_metadata_body(value_json: str) -> str:
    """A request body as sent on the wire, with ``value_json`` as the metadata's one value."""
    return '{"project_id": "proj-1", "trace_id": "trace-1", "metadata": {"k": ' + value_json + "}}"


@respx.mock
@pytest.mark.parametrize("escape", [r'"\ud800"', r'"\udc00"'], ids=["lone-high", "lone-low"])
def test_metadata_with_a_lone_surrogate_is_a_422_with_a_plain_message(escape):
    _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)

    resp = _client().post(
        PATH,
        content=_raw_metadata_body(escape),
        headers={**USER_HEADER, "Content-Type": "application/json"},
    )

    assert resp.status_code == 422
    # The whole sentence, so neither the codec's text nor pydantic's internals can ride along.
    assert resp.json() == {"detail": "metadata: metadata must be valid Unicode text"}
    assert write.call_count == 0


@respx.mock
def test_metadata_with_an_escaped_surrogate_pair_is_forwarded():
    _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)

    resp = _client().post(
        PATH,
        content=_raw_metadata_body(r'"\ud83d\ude00"'),
        headers={**USER_HEADER, "Content-Type": "application/json"},
    )

    assert resp.status_code == 200
    assert _sent(write)["metadata"] == {"k": "😀"}


MIB = 1024 * 1024


@respx.mock
def test_a_body_over_one_mib_within_the_field_caps_is_saved():
    """The body is capped at the eval routes' 8 MiB, not the 1 MiB default: an ASCII
    ``expected`` at its cap beside metadata at its own cap is already over 1 MiB."""
    _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)
    frame = len('{"blob":""}')
    payload = {
        **BODY,
        "expected": "x" * EVAL_PAYLOAD_TEXT_MAX,
        "metadata": {"blob": "b" * (EVAL_METADATA_MAX - frame)},
    }
    body = json.dumps(payload).encode()
    assert len(body) > MIB

    resp = _client().post(
        PATH, content=body, headers={**USER_HEADER, "Content-Type": "application/json"}
    )

    assert resp.status_code == 200
    sent = _sent(write)
    assert sent["expected"] == payload["expected"]
    assert sent["metadata"] == payload["metadata"]


@respx.mock
def test_a_body_over_the_eval_routes_cap_is_a_413_before_auth():
    auth = _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)
    body = b'{"pad": "' + b"x" * (8 * MIB + 1 - len(b'{"pad": ""}')) + b'"}'

    resp = _client().post(
        PATH, content=body, headers={**USER_HEADER, "Content-Type": "application/json"}
    )

    assert resp.status_code == 413
    assert resp.json() == {"detail": "Request body too large"}
    assert auth.call_count == 0
    assert write.call_count == 0


@respx.mock
def test_non_finite_metadata_is_a_422_not_a_503():
    _mock_account_auth()
    write = _mock_write(WRITE_URL, SAVED)

    resp = _client().post(
        PATH,
        content='{"project_id": "proj-1", "trace_id": "trace-1", "metadata": {"score": NaN}}',
        headers={**USER_HEADER, "Content-Type": "application/json"},
    )

    assert resp.status_code == 422
    assert resp.json() == {"detail": "metadata: must not contain NaN or Infinity"}
    assert write.call_count == 0
