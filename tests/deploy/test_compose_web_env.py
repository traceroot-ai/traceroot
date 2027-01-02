"""The prod compose services get the optional settings .env.example documents.

docker-compose.prod.yml passes a container only the variables it lists, so a
setting it leaves out is ignored without an error. Unset, each keeps the app's
own default (frontend/ui/src/env.ts, frontend/ui/src/lib/csp.ts and emailLogo in
frontend/packages/core/src/lib/email-card.ts).
"""

import pytest


@pytest.mark.parametrize(
    ("name", "default"), [("AUTH_TRUSTED_PROXY_CIDRS", ""), ("CSP_MODE", "enforce")]
)
def test_web_gets_the_documented_security_settings(compose_environment, name, default):
    assert compose_environment("web").get(name) == f"${{{name}:-{default}}}"


@pytest.mark.parametrize("service", ["web", "detector"])
def test_email_services_get_the_documented_logo(compose_environment, service):
    assert compose_environment(service).get("NEXT_PUBLIC_LOGO_URL") == "${NEXT_PUBLIC_LOGO_URL:-}"


@pytest.mark.parametrize("service", ["web", "detector", "billing"])
def test_staging_mail_settings_are_scoped_to_mail(compose_environment, service):
    env = compose_environment(service)
    assert env.get("TRACEROOT_MAIL_ENV") == "${TRACEROOT_CLOUD_ENV:-}"
    assert "TRACEROOT_CLOUD_ENV" not in env
    assert env.get("TRACEROOT_STAGING_EMAIL_ALLOWLIST") == "${TRACEROOT_STAGING_EMAIL_ALLOWLIST:-}"
    if service == "web":
        assert env.get("RESEND_STAGING_PRODUCT_TOPIC_ID") == "${RESEND_STAGING_PRODUCT_TOPIC_ID:-}"
