"""Run with python -m unittest test_server in the example environment."""

import asyncio
import os
from threading import Barrier
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

import httpx

with patch.dict(os.environ, TRACEROOT_ENABLED="false", TRACEROOT_API_KEY=""):
    import server


@patch.dict(os.environ, CODE_AGENT_TOKEN="")
class ServerTests(IsolatedAsyncioTestCase):
    async def test_rejects_remote_requests_before_running_the_graph(self):
        transport = httpx.ASGITransport(app=server.app, client=("192.0.2.1", 8888))
        with patch.object(server, "process_query") as run:
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                response = await client.post("/code", json={})
            self.assertEqual(response.status_code, 403)
            run.assert_not_called()

    async def test_local_access_requires_the_configured_token(self):
        os.environ["CODE_AGENT_TOKEN"] = "test-token"
        transport = httpx.ASGITransport(app=server.app)
        with patch.object(server, "process_query", return_value="ok") as run:
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                for headers in ({}, {"Authorization": "Bearer wrong"}):
                    response = await client.post("/code", json={}, headers=headers)
                    self.assertEqual(response.status_code, 401)
                run.assert_not_called()
                response = await client.post(
                    "/code", json={}, headers={"Authorization": "Bearer test-token"}
                )
                self.assertEqual(response.status_code, 200)
                run.assert_called_once()

    async def test_busy_server_rejects_excess_work_and_releases_slots_after_errors(self):
        transport = httpx.ASGITransport(app=server.app)
        with patch.object(
            server, "process_query", side_effect=[RuntimeError("failed"), "ok"]
        ) as run:
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                with server.graph_slots:
                    with server.graph_slots:
                        busy = await client.post("/code", json={})
                    self.assertEqual(busy.status_code, 503)
                    run.assert_not_called()
                    failed = await client.post("/code", json={})
                    self.assertEqual(failed.status_code, 500)
                    recovered = await client.post("/code", json={})
                    self.assertEqual(recovered.status_code, 200)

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
