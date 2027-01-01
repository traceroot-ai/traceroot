"""Behavioral spec tests for the REST rate-limiting feature.

These tests are written STRICTLY to the target SPEC (enterprise == pro tiers,
self-host disables the limiter entirely, etc.). Some are EXPECTED
to fail against the current implementation, which is about to be reworked; that
separation is intentional (anti-reward-hacking): the tests assert the SPEC, not
whatever the current code happens to return.

Groups:
    A. resolve_limit signature guard (param must literally be ``key``).
    B. Bucket key format (rl:{bucket}:{plan}:{workspace}).
    C. Tier values (enterprise EQUALS pro) + normalize_plan.
    D. Self-host disables the limiter; cloud + master switch toggles it.
    E. Enforcement + exemption via a fresh standalone limiter + app.
"""

import inspect
import os
import sys

import pytest
from fastapi import Depends, FastAPI, Request, Response
from fastapi.testclient import TestClient
from slowapi import Limiter
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address

# ``ee`` lives at the repo root, but pyproject only puts ``backend`` on the
# path. Importing rest.rate_limit triggers ``from ee.license import ...``, so
# ensure the repo root is importable before importing the module under test.
_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

import rest.rate_limit as rate_limit  # noqa: E402
from shared.config import (  # noqa: E402
    _PLAN_LIMITS_READ,
    normalize_plan,
    settings,
)


@pytest.fixture()
def _restore_billing_env():
    """Snapshot/restore ENABLE_BILLING around tests that mutate it.

    The repo .env sets ENABLE_BILLING=false (self-host), which conftest loads
    into the process env. Tests that depend on the billing context set it
    explicitly and this fixture restores the original afterward.
    """
    sentinel = object()
    original = os.environ.get("ENABLE_BILLING", sentinel)
    yield
    if original is sentinel:
        os.environ.pop("ENABLE_BILLING", None)
    else:
        os.environ["ENABLE_BILLING"] = original  # type: ignore[assignment]


# ---------------------------------------------------------------------------
# A. resolve_limit signature guard
# ---------------------------------------------------------------------------
def test_resolve_limit_signature_is_literal_key():
    """slowapi only forwards the bucket key when the param is named ``key``."""
    # Arrange / Act
    params = list(inspect.signature(rate_limit.resolve_limit).parameters)

    # Assert
    assert params == ["key"]


# ---------------------------------------------------------------------------
# B. Bucket key format
# ---------------------------------------------------------------------------
def _make_stamped_request(workspace_id: str, billing_plan: str) -> Request:
    """Build a bare Request and stamp the rate-limit identity onto it."""
    request = Request({"type": "http", "headers": [], "state": {}})
    rate_limit.set_rate_limit_identity(request, workspace_id, billing_plan)
    return request


def test_key_ingest_format_embeds_bucket_plan_and_workspace():
    """key_ingest returns rl:ingest:{plan}:{workspace} after identity stamp.

    set_rate_limit_identity / key_* do not read billing, so the stamped plan is
    the literal plan regardless of ENABLE_BILLING — no env pin needed.
    """
    # Arrange
    request = _make_stamped_request("ws-abc", "pro")

    # Act
    key = rate_limit.key_ingest(request)

    # Assert
    assert key == f"rl:{rate_limit.BUCKET_INGEST}:pro:ws-abc"


def test_key_read_format_embeds_bucket_plan_and_workspace():
    """key_read returns rl:read:{plan}:{workspace} after identity stamp."""
    # Arrange
    request = _make_stamped_request("ws-xyz", "free")

    # Act
    key = rate_limit.key_read(request)

    # Assert
    assert key == f"rl:{rate_limit.BUCKET_READ}:free:ws-xyz"


# ---------------------------------------------------------------------------
# C. Tier values (enterprise EQUALS pro) + normalize_plan
# ---------------------------------------------------------------------------
def test_ingest_enterprise_equals_pro():
    """Enterprise ingest tier mirrors pro (20000/minute)."""
    assert (
        settings.rate_limit.limit_for("ingest", "enterprise")
        == settings.rate_limit.limit_for("ingest", "pro")
        == "20000/minute"
    )


def test_read_enterprise_equals_pro():
    """Enterprise read tier mirrors pro (1000/minute)."""
    assert (
        settings.rate_limit.limit_for("read", "enterprise")
        == settings.rate_limit.limit_for("read", "pro")
        == "1000/minute"
    )


def test_free_tier_sanity_values():
    """Free tier values are the documented defaults."""
    assert settings.rate_limit.limit_for("read", "free") == "60/minute"
    assert settings.rate_limit.limit_for("ingest", "free") == "1000/minute"


def test_normalize_plan_unknown_and_none_fall_back_to_free():
    """Unknown or missing plans collapse to the most restrictive tier."""
    assert normalize_plan(None) == "free"
    assert normalize_plan("") == "free"
    assert normalize_plan("platinum") == "free"


def test_normalize_plan_is_case_insensitive():
    """Plan resolution is case-insensitive."""
    assert normalize_plan("ENTERPRISE") == "enterprise"
    assert normalize_plan("Pro") == "pro"


# ---------------------------------------------------------------------------
# D. Self-host disables the limiter; cloud + master switch toggles it
# ---------------------------------------------------------------------------
def test_self_host_disables_limiter_even_when_master_switch_on(monkeypatch, _restore_billing_env):
    """ENABLE_BILLING=false (self-host) => limiter disabled regardless of switch."""
    # Arrange: master switch ON, but self-host.
    monkeypatch.setattr(rate_limit.settings.rate_limit, "enabled", True)
    os.environ["ENABLE_BILLING"] = "false"

    # Act
    built = rate_limit._build_limiter()

    # Assert
    assert built.enabled is False


def test_self_host_disables_limiter_with_whitespace_value(monkeypatch, _restore_billing_env):
    """ENABLE_BILLING with surrounding whitespace (common via YAML/env quoting)
    still counts as self-host and disables the limiter."""
    # Arrange: master switch ON; self-host value with stray whitespace.
    monkeypatch.setattr(rate_limit.settings.rate_limit, "enabled", True)
    os.environ["ENABLE_BILLING"] = "  false  "

    # Act
    built = rate_limit._build_limiter()

    # Assert
    assert built.enabled is False


def test_self_host_disables_limiter_even_when_master_switch_off(monkeypatch, _restore_billing_env):
    """Self-host with the master switch off is still disabled."""
    # Arrange
    monkeypatch.setattr(rate_limit.settings.rate_limit, "enabled", False)
    os.environ["ENABLE_BILLING"] = "false"

    # Act
    built = rate_limit._build_limiter()

    # Assert
    assert built.enabled is False


def test_cloud_unset_billing_with_master_switch_on_enables_limiter(
    monkeypatch, _restore_billing_env
):
    """Cloud (ENABLE_BILLING unset) + master switch on => limiter enabled."""
    # Arrange
    monkeypatch.setattr(rate_limit.settings.rate_limit, "enabled", True)
    os.environ.pop("ENABLE_BILLING", None)

    # Act
    built = rate_limit._build_limiter()

    # Assert
    assert built.enabled is True


def test_cloud_billing_true_with_master_switch_on_enables_limiter(
    monkeypatch, _restore_billing_env
):
    """Cloud (ENABLE_BILLING=true) + master switch on => limiter enabled."""
    # Arrange
    monkeypatch.setattr(rate_limit.settings.rate_limit, "enabled", True)
    os.environ["ENABLE_BILLING"] = "true"

    # Act
    built = rate_limit._build_limiter()

    # Assert
    assert built.enabled is True


def test_master_switch_off_disables_limiter_on_cloud(monkeypatch, _restore_billing_env):
    """Master switch off => limiter disabled even on cloud."""
    # Arrange
    monkeypatch.setattr(rate_limit.settings.rate_limit, "enabled", False)
    os.environ.pop("ENABLE_BILLING", None)

    # Act
    built = rate_limit._build_limiter()

    # Assert
    assert built.enabled is False


# ---------------------------------------------------------------------------
# E. Enforcement + exemption (fresh standalone limiter + minimal app)
# ---------------------------------------------------------------------------
def _build_enforcement_app(*, exempt: bool) -> FastAPI:
    """Build a minimal app with its OWN enabled limiter and a 2/min read route.

    A dependency stamps the identity (and optionally marks the request exempt)
    before the route body runs, mirroring the production wiring. The limiter is
    standalone (enabled=True) so these tests do not depend on the module-level
    ``limiter`` being enabled.
    """
    limiter = Limiter(
        key_func=get_remote_address,
        enabled=True,
        storage_uri="memory://",
        headers_enabled=True,
        in_memory_fallback_enabled=True,
        swallow_errors=True,
    )

    async def stamp(request: Request):
        rate_limit.clear_request_rate_limit_exempt()
        if exempt:
            rate_limit.mark_request_rate_limit_exempt()
        rate_limit.set_rate_limit_identity(request, "ws1", "free")

    app = FastAPI()
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, rate_limit.rate_limit_exceeded_handler)

    @app.get("/r")
    @limiter.shared_limit(
        "2/minute",
        scope="read",
        key_func=rate_limit.key_read,
        exempt_when=rate_limit.is_request_rate_limit_exempt,
    )
    async def read(request: Request, response: Response, _=Depends(stamp)):
        return {"ok": True}

    return app


def test_enforcement_third_request_is_throttled_with_429_envelope():
    """A 2/min limit yields [200, 200, 429]; only the 429 carries the error envelope.

    Asserts 429-SPECIFIC evidence (the JSON envelope + Retry-After on the
    throttled response). slowapi emits X-RateLimit-*/Retry-After on 200s too, so
    a bare header-presence check would not distinguish a throttle from success.
    """
    # Arrange
    client = TestClient(_build_enforcement_app(exempt=False))

    # Act
    responses = [client.get("/r") for _ in range(3)]
    codes = [r.status_code for r in responses]

    # Assert: throttle kicks in on the 3rd request.
    assert codes == [200, 200, 429]
    # A successful response returns the route body, not the rate-limit envelope.
    assert responses[0].json() == {"ok": True}
    # The 429 carries the rate-limit JSON envelope (429-specific) + a usable
    # Retry-After on the throttled response itself.
    throttled = responses[2]
    body = throttled.json()
    assert body["error"] == "too_many_requests"
    assert body["retry_after"] >= 1
    assert int(throttled.headers["Retry-After"]) >= 1


def test_exempt_requests_bypass_the_limit():
    """Marked-exempt requests are never throttled despite the same 2/min limit."""
    # Arrange
    client = TestClient(_build_enforcement_app(exempt=True))

    # Act
    codes = [client.get("/r").status_code for _ in range(5)]

    # Assert
    assert codes == [200] * 5


# ---------------------------------------------------------------------------
# F. resolve_limit dynamic-limit path (slowapi forwards the key per request)
# ---------------------------------------------------------------------------
def _build_resolve_limit_app(plan: str, workspace: str) -> FastAPI:
    """App whose read route uses the REAL resolve_limit as the dynamic limit.

    Unlike the hardcoded-"2/minute" enforcement app, this wires resolve_limit as
    the limit_value, exercising the full fragile path: slowapi forwards the
    bucket key (from key_read) into resolve_limit, which maps the embedded plan
    to its configured limit.
    """
    limiter = Limiter(
        key_func=get_remote_address,
        enabled=True,
        storage_uri="memory://",
        headers_enabled=True,
        in_memory_fallback_enabled=True,
        swallow_errors=True,
    )

    async def stamp(request: Request):
        rate_limit.clear_request_rate_limit_exempt()
        rate_limit.set_rate_limit_identity(request, workspace, plan)

    app = FastAPI()
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, rate_limit.rate_limit_exceeded_handler)

    @app.get("/r")
    @limiter.shared_limit(
        rate_limit.resolve_limit,
        scope=rate_limit.BUCKET_READ,
        key_func=rate_limit.key_read,
        exempt_when=rate_limit.is_request_rate_limit_exempt,
    )
    async def read(request: Request, response: Response, _=Depends(stamp)):
        return {"ok": True}

    return app


def test_resolve_limit_applies_per_plan_limits(monkeypatch):
    """slowapi forwards the key to resolve_limit, which returns the plan's limit.

    If resolve_limit failed to receive the key (e.g. the ``key`` param were
    renamed → slowapi calls it arg-less → error swallowed → no limit) or returned
    the wrong tier, the per-plan distinction below would collapse. free is
    throttled on the 3rd read; pro (a higher limit) is not.
    """
    # Arrange: distinct per-plan read limits in the per-plan table
    # (resolve_limit reads these per request via limit_for).
    monkeypatch.setitem(_PLAN_LIMITS_READ, "free", "2/minute")
    monkeypatch.setitem(_PLAN_LIMITS_READ, "pro", "10/minute")

    # Act / Assert: a free workspace hits its 2/min ceiling on the 3rd read.
    free_client = TestClient(_build_resolve_limit_app("free", "ws-free"))
    assert [free_client.get("/r").status_code for _ in range(3)] == [200, 200, 429]

    # A pro workspace (10/min) is NOT throttled at the same 3 reads — proving
    # resolve_limit returned a different, plan-specific limit for the same bucket.
    pro_client = TestClient(_build_resolve_limit_app("pro", "ws-pro"))
    assert [pro_client.get("/r").status_code for _ in range(3)] == [200, 200, 200]


# ---------------------------------------------------------------------------
# G. Hardening: degraded-storage signal
# ---------------------------------------------------------------------------


def _build_app_with_limiter(limiter, *, plan: str, workspace: str) -> FastAPI:
    """Wire a given limiter into a minimal read app using the real resolve_limit."""

    async def stamp(request: Request):
        rate_limit.clear_request_rate_limit_exempt()
        rate_limit.set_rate_limit_identity(request, workspace, plan)

    app = FastAPI()
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, rate_limit.rate_limit_exceeded_handler)

    @app.get("/r")
    @limiter.shared_limit(
        rate_limit.resolve_limit,
        scope=rate_limit.BUCKET_READ,
        key_func=rate_limit.key_read,
        exempt_when=rate_limit.is_request_rate_limit_exempt,
    )
    async def read(request: Request, response: Response, _=Depends(stamp)):
        return {"ok": True}

    return app


def test_build_limiter_enforces_when_enabled(monkeypatch):
    """A limiter built via _build_limiter (enabled, cloud) blocks on the 3rd request."""
    # Arrange
    monkeypatch.setattr(rate_limit.settings.rate_limit, "enabled", True)
    monkeypatch.setattr(rate_limit.settings.rate_limit, "storage_uri", "memory://")
    monkeypatch.setitem(_PLAN_LIMITS_READ, "free", "2/minute")
    monkeypatch.setenv("ENABLE_BILLING", "true")
    client = TestClient(
        _build_app_with_limiter(rate_limit._build_limiter(), plan="free", workspace="ws-enforce")
    )

    # Act / Assert
    assert [client.get("/r").status_code for _ in range(3)] == [200, 200, 429]


def test_throttle_record_flags_degraded_storage(caplog):
    """A throttle recorded while the limiter is on in-memory fallback is flagged degraded."""
    # Arrange: a fake request whose limiter reports degraded (Redis-down) storage.
    from types import SimpleNamespace

    limiter = SimpleNamespace(_storage_dead=True)
    request = SimpleNamespace(
        state=SimpleNamespace(rl_bucket="read", rl_workspace_id="ws1", rl_billing_plan="free"),
        app=SimpleNamespace(state=SimpleNamespace(limiter=limiter)),
    )

    # Act
    with caplog.at_level("WARNING"):
        rate_limit._record_exceeded(request, 60)

    # Assert
    assert any("degraded" in r.message.lower() for r in caplog.records)


# ---------------------------------------------------------------------------
# H. Bucket isolation
# ---------------------------------------------------------------------------
def _build_ingest_and_read_app() -> FastAPI:
    """App with BOTH an ingest route (.limit) and a read route (.shared_limit).

    Mirrors production wiring: ingest is keyed by key_ingest, reads share the
    ``read`` scope keyed by key_read. Same workspace + plan, so the two keys
    differ ONLY in the bucket segment (rl:ingest:... vs rl:read:...) — exactly
    the case a shared-counter bug would surface.
    """
    limiter = Limiter(
        key_func=get_remote_address,
        enabled=True,
        storage_uri="memory://",
        headers_enabled=True,
        in_memory_fallback_enabled=True,
        swallow_errors=True,
    )

    async def stamp(request: Request):
        rate_limit.clear_request_rate_limit_exempt()
        rate_limit.set_rate_limit_identity(request, "ws-iso", "free")

    app = FastAPI()
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, rate_limit.rate_limit_exceeded_handler)

    @app.post("/ingest")
    @limiter.limit("2/minute", key_func=rate_limit.key_ingest)
    async def ingest(request: Request, response: Response, _=Depends(stamp)):
        return {"bucket": "ingest"}

    @app.get("/read")
    @limiter.shared_limit("2/minute", scope=rate_limit.BUCKET_READ, key_func=rate_limit.key_read)
    async def read(request: Request, response: Response, _=Depends(stamp)):
        return {"bucket": "read"}

    return app


def test_ingest_and_read_buckets_do_not_share_a_counter():
    """Exhausting the read budget must not consume the ingest budget.

    Both keys embed the same workspace+plan and differ only in the bucket
    segment, so this proves they map to independent counters rather than one
    shared bucket.
    """
    # Arrange
    client = TestClient(_build_ingest_and_read_app())

    # Act / Assert: drain read to its 2/min ceiling (3rd read 429)...
    assert [client.get("/read").status_code for _ in range(3)] == [200, 200, 429]
    # ...the ingest bucket is untouched: its own 2/min still allows two POSTs,
    # then throttles on its own third — independent of the read bucket above.
    assert [client.post("/ingest").status_code for _ in range(3)] == [200, 200, 429]


def test_set_rate_limit_identity_has_no_unknown_workspace_fallback(caplog):
    """The ``unknown``-workspace fallback bucket + its warning were removed.

    Upstream auth now guarantees a workspace on every enforced path (ingest and
    dashboard read each 503 without one — see test_auth_deps), so this layer no
    longer substitutes a sentinel or warns. An empty workspace (only reachable on
    exempt internal calls, which are never enforced) stamps through as-is, with
    no ``unknown`` segment in the key and no warning.
    """
    # Arrange
    request = Request({"type": "http", "headers": [], "state": {}})
    rate_limit.clear_request_rate_limit_exempt()

    # Act
    with caplog.at_level("WARNING"):
        rate_limit.set_rate_limit_identity(request, "", "free")
    key = rate_limit.key_read(request)

    # Assert: no ``unknown`` bucket segment in the key, and no warning.
    assert key == f"rl:{rate_limit.BUCKET_READ}:free:"
    assert not any("workspace" in r.message.lower() for r in caplog.records)


# ---------------------------------------------------------------------------
# I. Retry-After derivation (window base + floor; no hardcoded default)
# ---------------------------------------------------------------------------
def test_retry_after_uses_limit_window_when_live_stats_absent():
    """With no live window stats, Retry-After is the limit's own window size.

    Binds the value (90s here): a reverted hardcoded default or the wrong branch
    would not reproduce the limit's actual window.
    """
    import json
    from types import SimpleNamespace

    # Arrange: a 429 whose limit reports a 90s window, and a request with no
    # view_rate_limit so the exact-remaining refinement is skipped.
    exc = SimpleNamespace(limit=SimpleNamespace(limit=SimpleNamespace(get_expiry=lambda: 90)))
    request = SimpleNamespace(state=SimpleNamespace())

    # Act
    response = rate_limit.rate_limit_exceeded_handler(request, exc)

    # Assert
    assert response.status_code == 429
    assert json.loads(response.body)["retry_after"] == 90
    assert response.headers["Retry-After"] == "90"


def test_retry_after_floors_to_1_when_limit_window_unreadable():
    """If the limit window cannot be read, Retry-After floors to 1 (never a 500)."""
    import json
    from types import SimpleNamespace

    class _ExcWithUnreadableLimit:
        @property
        def limit(self):
            raise RuntimeError("limit unavailable")

    request = SimpleNamespace(state=SimpleNamespace())

    # Act
    response = rate_limit.rate_limit_exceeded_handler(request, _ExcWithUnreadableLimit())

    # Assert
    assert response.status_code == 429
    assert json.loads(response.body)["retry_after"] == 1


# ---------------------------------------------------------------------------
# J. Export bucket: dedicated, tighter-than-read tier for the public export route
# ---------------------------------------------------------------------------
def test_key_export_format_embeds_bucket_plan_and_workspace():
    """key_export returns rl:export:{plan}:{workspace} after identity stamp."""
    # Arrange
    request = _make_stamped_request("ws-exp", "pro")

    # Act
    key = rate_limit.key_export(request)

    # Assert
    assert key == f"rl:{rate_limit.BUCKET_EXPORT}:pro:ws-exp"


def test_export_tier_is_never_looser_than_read_and_tighter_on_lower_plans():
    """Export rides its own bucket and must never exceed the shared `read` budget;
    on the lower plans it is strictly tighter (export is the heaviest read).

    Periods are equal (per-minute) across both tables, so comparing counts is
    apples-to-apples.
    """
    from shared.config import RATE_LIMIT_PLANS

    def count(limit: str) -> int:
        return int(limit.split("/", 1)[0])

    for plan in RATE_LIMIT_PLANS:
        export = count(settings.rate_limit.limit_for("export", plan))
        read = count(settings.rate_limit.limit_for("read", plan))
        assert export <= read, f"export looser than read for {plan}"

    # Strictly tighter where most abuse-prone (the lower, free-ish plans).
    for plan in ("free", "starter"):
        export = count(settings.rate_limit.limit_for("export", plan))
        read = count(settings.rate_limit.limit_for("read", plan))
        assert export < read, f"export not tighter than read for {plan}"


def test_limit_for_export_uses_its_own_table():
    """limit_for routes the export bucket to _PLAN_LIMITS_EXPORT, not the read table."""
    from shared.config import _PLAN_LIMITS_EXPORT

    assert settings.rate_limit.limit_for("export", "free") == _PLAN_LIMITS_EXPORT["free"]


def _build_read_and_export_app() -> FastAPI:
    """App with a `read` route and an `export` route, each on its own shared limit.

    Same workspace + plan, so the read and export keys differ ONLY in the bucket
    segment (rl:read:... vs rl:export:...) — the case a shared-counter bug would
    surface. Both hardcoded at 2/min so the boundary is deterministic.
    """
    limiter = Limiter(
        key_func=get_remote_address,
        enabled=True,
        storage_uri="memory://",
        headers_enabled=True,
        in_memory_fallback_enabled=True,
        swallow_errors=True,
    )

    async def stamp(request: Request):
        rate_limit.clear_request_rate_limit_exempt()
        rate_limit.set_rate_limit_identity(request, "ws-rx", "free")

    app = FastAPI()
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, rate_limit.rate_limit_exceeded_handler)

    @app.get("/read")
    @limiter.shared_limit("2/minute", scope=rate_limit.BUCKET_READ, key_func=rate_limit.key_read)
    async def read(request: Request, response: Response, _=Depends(stamp)):
        return {"bucket": "read"}

    @app.get("/export")
    @limiter.shared_limit(
        "2/minute", scope=rate_limit.BUCKET_EXPORT, key_func=rate_limit.key_export
    )
    async def export(request: Request, response: Response, _=Depends(stamp)):
        return {"bucket": "export"}

    return app


def test_read_and_export_buckets_do_not_share_a_counter():
    """Draining the read budget must leave the export budget untouched, and vice versa."""
    # Arrange
    client = TestClient(_build_read_and_export_app())

    # Act / Assert: read hits its 2/min ceiling on the 3rd call...
    assert [client.get("/read").status_code for _ in range(3)] == [200, 200, 429]
    # ...export is independent: its own 2/min still allows two, then throttles.
    assert [client.get("/export").status_code for _ in range(3)] == [200, 200, 429]


def _build_two_workspace_read_app() -> FastAPI:
    """One app + one limiter, two routes that stamp DIFFERENT workspaces.

    Both routes share the same ``read`` scope and storage, so the only thing that
    can keep their counters apart is the ``{workspace_id}`` segment of the key.
    This isolates the per-workspace dimension the other tests don't (they vary
    plan or bucket, never two workspaces on one bucket+scope).
    """
    limiter = Limiter(
        key_func=get_remote_address,
        enabled=True,
        storage_uri="memory://",
        headers_enabled=True,
        in_memory_fallback_enabled=True,
        swallow_errors=True,
    )

    def stamp_for(workspace: str):
        async def _stamp(request: Request):
            rate_limit.clear_request_rate_limit_exempt()
            rate_limit.set_rate_limit_identity(request, workspace, "free")

        return _stamp

    app = FastAPI()
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, rate_limit.rate_limit_exceeded_handler)

    @app.get("/a")
    @limiter.shared_limit("2/minute", scope=rate_limit.BUCKET_READ, key_func=rate_limit.key_read)
    async def read_a(request: Request, response: Response, _=Depends(stamp_for("ws-a"))):
        return {"ws": "a"}

    @app.get("/b")
    @limiter.shared_limit("2/minute", scope=rate_limit.BUCKET_READ, key_func=rate_limit.key_read)
    async def read_b(request: Request, response: Response, _=Depends(stamp_for("ws-b"))):
        return {"ws": "b"}

    return app


def test_two_workspaces_do_not_share_a_read_counter():
    """The same `read` scope must give each workspace an independent budget.

    Proves the `{workspace_id}` key segment partitions the counter: draining
    ws-a's 2/min ceiling leaves ws-b's budget fully intact.
    """
    # Arrange
    client = TestClient(_build_two_workspace_read_app())

    # Act / Assert: ws-a is throttled on its 3rd read...
    assert [client.get("/a").status_code for _ in range(3)] == [200, 200, 429]
    # ...ws-b still has its own full budget despite the shared scope + storage.
    assert [client.get("/b").status_code for _ in range(2)] == [200, 200]


# ---------------------------------------------------------------------------
# K. Per-user rate-limit keys (user-credential requests only)
# ---------------------------------------------------------------------------
def _make_stamped_request_with_user(
    workspace_id: str, billing_plan: str, user_id: str | None
) -> Request:
    """Build a bare Request and stamp identity including the user dimension."""
    request = Request({"type": "http", "headers": [], "state": {}})
    rate_limit.set_rate_limit_identity(request, workspace_id, billing_plan, user_id)
    return request


def test_key_read_api_key_shape_is_byte_identical_to_pre_change_format():
    """CRITICAL: an API-key request (no user_id stamped) must produce the exact
    same key string as before per-user keys existed — a changed key silently
    re-buckets every existing key caller.
    """
    # Arrange: mirrors an API-key stamp — no user_id passed at all.
    request = _make_stamped_request_with_user("ws-abc", "pro", None)

    # Act
    key = rate_limit.key_read(request)

    # Assert: exact string match against the historical, workspace-only shape.
    assert key == "rl:read:pro:ws-abc"
    assert key == f"rl:{rate_limit.BUCKET_READ}:pro:ws-abc"


def test_key_export_api_key_shape_is_byte_identical_to_pre_change_format():
    """Same byte-identical guarantee as above, for the export bucket."""
    request = _make_stamped_request_with_user("ws-exp", "free", None)

    key = rate_limit.key_export(request)

    assert key == "rl:export:free:ws-exp"


def test_key_read_user_project_shape_appends_user_id():
    """A user-credential project read appends the user as a trailing segment."""
    request = _make_stamped_request_with_user("ws-abc", "pro", "user-1")

    key = rate_limit.key_read(request)

    assert key == "rl:read:pro:ws-abc:user-1"


def test_key_export_user_project_shape_appends_user_id():
    """Same trailing-user-segment shape for the export bucket."""
    request = _make_stamped_request_with_user("ws-exp", "pro", "user-1")

    key = rate_limit.key_export(request)

    assert key == "rl:export:pro:ws-exp:user-1"


def test_key_read_account_scope_shape_has_no_workspace_segment():
    """An account-scope op (empty workspace, user_id set) collapses to a clean
    per-user key with no empty workspace segment."""
    request = _make_stamped_request_with_user("", "free", "user-9")

    key = rate_limit.key_read(request)

    assert key == "rl:read:free:user-9"


def test_key_ingest_unaffected_by_a_stamped_user_id():
    """key_ingest stays workspace-only even if a user_id happens to be stamped
    (ingestion is API-key-only and never carries a user dimension)."""
    request = _make_stamped_request_with_user("ws-abc", "pro", "user-1")

    key = rate_limit.key_ingest(request)

    assert key == f"rl:{rate_limit.BUCKET_INGEST}:pro:ws-abc"


def test_resolve_limit_parses_plan_correctly_for_all_three_key_shapes():
    """resolve_limit must derive the same, correct limit regardless of whether a
    trailing :user_id segment is present — the plan position does not move."""
    api_key_limit = rate_limit.resolve_limit("rl:read:pro:ws-abc")
    user_project_limit = rate_limit.resolve_limit("rl:read:pro:ws-abc:user-1")
    account_limit = rate_limit.resolve_limit("rl:read:pro:user-9")

    expected = settings.rate_limit.limit_for("read", "pro")
    assert api_key_limit == expected
    assert user_project_limit == expected
    assert account_limit == expected


def test_set_rate_limit_identity_defaults_user_id_to_empty_string():
    """Calling set_rate_limit_identity positionally (no user_id) — the existing
    call pattern every current call site uses — stamps rl_user_id as ''."""
    request = Request({"type": "http", "headers": [], "state": {}})

    rate_limit.set_rate_limit_identity(request, "ws-abc", "pro")

    assert request.state.rl_user_id == ""
