"""The prod compose web app gets the optional security settings .env.example documents.

docker-compose.prod.yml passes a container only the variables it lists, so a
setting it leaves out is ignored without an error. Unset, each keeps the web
app's own default (frontend/ui/src/env.ts and frontend/ui/src/lib/csp.ts).
"""

import pytest


@pytest.mark.parametrize(
    ("name", "default"), [("AUTH_TRUSTED_PROXY_CIDRS", ""), ("CSP_MODE", "enforce")]
)
def test_web_gets_the_documented_security_settings(compose_environment, name, default):
    assert compose_environment("web").get(name) == f"${{{name}:-{default}}}"
