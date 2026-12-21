"""Run with python -m unittest test_server in the example environment."""

import asyncio
import os
from threading import Barrier
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

import httpx

with patch.dict(os.environ, TRACEROOT_ENABLED="false", TRACEROOT_API_KEY=""):
    import server


class ServerTests(IsolatedAsyncioTestCase):
    async def test_requests_can_overlap(self):
        both_running = Barrier(2, timeout=2)

        def process(query):
            both_running.wait()
            return query

        transport = httpx.ASGITransport(app=server.app)
        with patch.object(server, "process_query", process):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                responses = await asyncio.gather(
                    client.post("/code", json={"query": "first"}),
                    client.post("/code", json={"query": "second"}),
                )

        for response, query in zip(responses, ("first", "second"), strict=True):
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), {"status": "success", "response": query})
