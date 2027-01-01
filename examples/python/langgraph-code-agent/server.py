"""
Multi-agent code generator with traceroot observability.

Usage:
    cp .env.example .env
    pip install -r requirements.txt
    python server.py

    curl -X POST http://localhost:9999/code \
        -H "Content-Type: application/json" \
        -d '{"query": "Write a two sum solution"}'
"""

import logging
import os
from secrets import compare_digest
from threading import BoundedSemaphore

from dotenv import find_dotenv, load_dotenv

dotenv_path = find_dotenv()
if dotenv_path:
    load_dotenv(dotenv_path)
else:
    print("No .env file found (find_dotenv returned None).\nUsing process environment variables.")

# Initialize traceroot BEFORE importing LangChain so instrumentation hooks in
import traceroot
from traceroot import Integration, observe, using_attributes

traceroot.initialize(integrations=[Integration.LANGCHAIN])

import uvicorn
from agent import process_query
from fastapi import Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# FastAPI can record its own request spans. Off, so a trace shows only the agent.
app = FastAPI(title="LangGraph Code Agent", telemetry={"tracing": False})
# Each graph can start a subprocess and make multiple model calls.
graph_slots = BoundedSemaphore(2)

DEFAULT_QUERY = (
    "Given an array of integers nums and an integer target, return indices of "
    "the two numbers such that they add up to target. nums = [2,7,11,15], target = 9."
)


class CodeRequest(BaseModel):
    query: str = DEFAULT_QUERY


async def check_access(request: Request) -> None:
    """Limit the demo to local clients and honor an optional local access token."""
    if not request.client or request.client.host not in {"127.0.0.1", "::1"}:
        raise HTTPException(status_code=403, detail="Local requests only")
    token = os.getenv("CODE_AGENT_TOKEN")
    if token and not compare_digest(
        request.headers.get("authorization", "").encode(), f"Bearer {token}".encode()
    ):
        raise HTTPException(status_code=401, detail="Invalid or missing code agent token")


@app.post("/code", dependencies=[Depends(check_access)])
@observe(type="span")
def code_endpoint(request: CodeRequest) -> dict[str, str]:
    # FastAPI runs sync handlers in its thread pool while the graph waits on I/O.
    if not graph_slots.acquire(blocking=False):
        raise HTTPException(status_code=503, detail="Code agent busy. Try again later.")
    try:
        with using_attributes(
            user_id="example-user",
            session_id="code-agent-session",
        ):
            result = process_query(request.query)
        return {"status": "success", "response": result}
    except Exception as e:
        logger.error(f"Error: {e}")
        raise HTTPException(status_code=500, detail=str(e)) from e
    finally:
        graph_slots.release()


if __name__ == "__main__":
    PORT = 9999
    print(f"Server running on http://localhost:{PORT}")
    print(
        f"Try: curl -X POST http://localhost:{PORT}/code "
        f'-H "Content-Type: application/json" '
        f'-d \'{{"query": "2 sum in python"}}\''
    )
    uvicorn.run(app, host="127.0.0.1", port=PORT)
