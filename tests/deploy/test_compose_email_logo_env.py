"""The prod compose services that send email get the logo setting .env.example documents.

docker-compose.prod.yml passes a container only the variables it lists, so a
setting it leaves out is ignored without an error. Blank keeps the stock logo
(emailLogo in frontend/packages/core/src/lib/email-card.ts).
"""

import pytest


@pytest.mark.parametrize("service", ["web", "detector"])
def test_email_services_get_the_documented_logo(compose_environment, service):
    assert compose_environment(service).get("NEXT_PUBLIC_LOGO_URL") == "${NEXT_PUBLIC_LOGO_URL:-}"
