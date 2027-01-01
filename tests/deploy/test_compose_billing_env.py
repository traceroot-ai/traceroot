"""Deploy-artifact guards for the billing schedule and ENABLE_BILLING.

``rest`` is the only process that builds the REST rate limiter, and
``is_billing_enabled()`` treats an absent ``ENABLE_BILLING`` as enabled. If the
var is dropped from the ``rest`` service in prod compose (it has been added and
removed before), a self-host deployment that sets ``ENABLE_BILLING=false``
silently keeps the limiter on and gets throttled at the free tier. The unit
suite never inspects deploy artifacts, so this guard fails fast if that plumbing
regresses again.
"""


def test_billing_schedule_defaults_to_minute_five(compose_environment):
    # Quotes inside the interpolation reach node-cron as literal characters.
    schedule = compose_environment("billing")["USAGE_METERING_CRON"]
    assert schedule == "${USAGE_METERING_CRON:-5 * * * *}"


def test_rest_service_receives_enable_billing(compose_environment):
    """rest must pass ENABLE_BILLING into its container (it builds the limiter)."""
    assert "ENABLE_BILLING" in compose_environment("rest")


def test_all_billing_aware_services_receive_enable_billing(compose_environment):
    """Every service that reads billing state gets the var, so none drifts out."""
    # The detector checks the Free plan cap when it starts a Loop run.
    setting = compose_environment("web")["ENABLE_BILLING"]
    for service in ("rest", "billing", "detector"):
        assert compose_environment(service)["ENABLE_BILLING"] == setting, service
