"""Deploy-artifact guard: billing-aware services must receive ENABLE_BILLING.

``rest`` is the only process that builds the REST rate limiter, and
``is_billing_enabled()`` treats an absent ``ENABLE_BILLING`` as enabled. If the
var is dropped from the ``rest`` service in prod compose (it has been added and
removed before), a self-host deployment that sets ``ENABLE_BILLING=false``
silently keeps the limiter on and gets throttled at the free tier. The unit
suite never inspects deploy artifacts, so this guard fails fast if that plumbing
regresses again.
"""

from shared.config import RateLimitSettings


def test_rest_service_receives_enable_billing(compose_environment):
    """rest must pass ENABLE_BILLING into its container (it builds the limiter)."""
    assert "ENABLE_BILLING" in compose_environment("rest")


def test_all_billing_aware_services_receive_enable_billing(compose_environment):
    """Every service that reads billing state gets the var, so none drifts out."""
    for service in ("rest", "web", "billing"):
        assert "ENABLE_BILLING" in compose_environment(service), (
            f"{service} is missing ENABLE_BILLING in docker-compose.prod.yml"
        )


def test_rest_service_receives_the_rate_limit_settings(compose_environment):
    """rest passes both limiter settings through with the code defaults as fallbacks."""
    env = compose_environment("rest")
    assert env.get("RATE_LIMIT_ENABLED") == "${RATE_LIMIT_ENABLED:-true}"
    assert RateLimitSettings.model_fields["enabled"].default is True
    # Blank counts as unset: the limiter then uses REDIS_URL.
    assert env.get("RATE_LIMIT_STORAGE_URI") == "${RATE_LIMIT_STORAGE_URI:-}"
