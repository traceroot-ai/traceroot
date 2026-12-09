"""Deploy-artifact guard: the web container must receive CSP_MEDIA_ORIGINS.

The Content-Security-Policy is built per request by the web service
(frontend/ui/src/proxy.ts) from its runtime environment. A value set in ``.env``
only reaches it if prod compose passes it through, otherwise span image and
video previews stay blocked with no sign of why.
"""


def test_web_service_receives_csp_media_origins(compose_environment):
    """web must pass CSP_MEDIA_ORIGINS into its container."""
    env = compose_environment("web")
    assert "CSP_MEDIA_ORIGINS" in env
