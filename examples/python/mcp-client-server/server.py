"""
MCP weather server — traceroot Observability

An MCP server with two tools, run over stdio by main.py. It initializes traceroot
too, so the work its tools do joins the trace of the agent that called them.
"""

import signal

from dotenv import find_dotenv, load_dotenv

load_dotenv(find_dotenv())

import traceroot
from traceroot import Integration, observe

# Before importing mcp: with mcp 1.x, context propagation is installed at import time.
traceroot.initialize(integrations=[Integration.MCP])

from mcp.server.mcpserver import MCPServer

server = MCPServer("weather")

FORECASTS = {
    "san francisco": {"temp_f": 61, "condition": "foggy"},
    "tokyo": {"temp_f": 72, "condition": "sunny"},
}


@observe(name="lookup_forecast", type="span")
def lookup_forecast(city: str) -> dict:
    return FORECASTS[city.lower()]


@server.tool()
def get_forecast(city: str) -> dict:
    """Today's forecast for a city."""
    return {"city": city, **lookup_forecast(city)}


@server.tool()
def get_alerts(city: str) -> str:
    """Active weather alerts for a city."""
    raise RuntimeError(f"alert feed unavailable for {city}")


if __name__ == "__main__":
    server.run("stdio")
    # The client closed our stdin. It sends SIGTERM 2 s later and SIGKILL 2 s after that,
    # and SIGTERM would end the process before the last spans are exported.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    traceroot.flush()
