"""
MCP client and server — traceroot Observability

An agent that calls tools on an MCP server over stdio, instrumented with
traceroot.initialize(integrations=[Integration.MCP]) in both processes.
Each tool call becomes a tool span with its arguments and result, and the
server's own spans nest under it in the same trace.

Env vars required: TRACEROOT_API_KEY

Run:
    pip install -r requirements.txt
    python main.py
"""

import asyncio
import os
import sys
from pathlib import Path

from dotenv import find_dotenv, load_dotenv

load_dotenv(find_dotenv())

import traceroot
from traceroot import Integration, observe

# Before importing mcp: with mcp 1.x, context propagation is installed at import time.
traceroot.initialize(integrations=[Integration.MCP])

from mcp import ClientSession, StdioServerParameters, stdio_client

SERVER = StdioServerParameters(
    command=sys.executable,
    args=[str(Path(__file__).with_name("server.py"))],
    # stdio_client passes only a few safe variables to the server by default.
    env={k: v for k, v in os.environ.items() if k.startswith("TRACEROOT_")},
)


@observe(name="weather_agent", type="agent")
async def weather_agent() -> list[str]:
    answers = []
    async with stdio_client(SERVER) as (read, write), ClientSession(read, write) as session:
        await session.initialize()
        for city in ("San Francisco", "Tokyo"):
            result = await session.call_tool("get_forecast", {"city": city})
            answers.append(result.content[0].text)
        # A tool that fails: the call returns an error result and its span is marked as an error.
        alerts = await session.call_tool("get_alerts", {"city": "Tokyo"})
        answers.append(f"alerts failed: {alerts.content[0].text}")
    return answers


if __name__ == "__main__":
    for line in asyncio.run(weather_agent()):
        print(line)
    traceroot.flush()
