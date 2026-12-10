"""Deploy-artifact guard: the MCP service must stay free of secrets.

The MCP server forwards the caller's API key to ``rest``, which validates it.
It holds no credential of its own, so it must never be given the internal API
secret or a database URL: a leaked or compromised MCP container would otherwise
reach the same internal surface as ``web`` and ``agent``.
"""

_FORBIDDEN = ("INTERNAL_API_SECRET", "DATABASE_URL", "ENCRYPTION_KEY", "REDIS_URL")


def test_mcp_service_receives_no_secrets(compose_environment):
    env = compose_environment("mcp")
    leaked = [name for name in _FORBIDDEN if name in env]
    assert not leaked, f"mcp must not receive {leaked} in docker-compose.prod.yml"


def test_mcp_service_reaches_rest_and_listens_on_8200(prod_services, compose_environment):
    service = prod_services["mcp"]
    assert compose_environment("mcp")["BACKEND_INTERNAL_URL"] == "http://rest:8000"
    assert "8200:8200" in service["ports"]
    assert "rest" in service["depends_on"]
