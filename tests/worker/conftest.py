"""Fixtures shared by the worker tests."""

from unittest.mock import MagicMock

import pytest


@pytest.fixture(autouse=True)
def mock_project_ingestion(monkeypatch):
    """Keep project activity writes isolated from Postgres in worker unit tests."""
    mock = MagicMock()
    monkeypatch.setattr("worker.ingest_tasks._record_project_ingestion", mock)
    return mock


@pytest.fixture()
def mock_s3(monkeypatch):
    """Mock S3 service."""
    mock = MagicMock()
    monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: mock)
    return mock


class FakeDeliveryRedis:
    """The few Redis commands the delivery guard uses, kept in memory."""

    def __init__(self):
        self.values: dict[str, int] = {}
        self.ttls: dict[str, int] = {}

    def pipeline(self):
        return _FakePipeline(self)

    def delete(self, key):
        self.values.pop(key, None)
        self.ttls.pop(key, None)

    def eval(self, script, numkeys, *keys_and_args):
        """Run the guard's finish script: DECR, then DEL once nothing is left."""
        from worker.delivery_guard import _FINISH_SCRIPT

        assert script == _FINISH_SCRIPT and numkeys == 1
        (key,) = keys_and_args
        remaining = self.values.get(key, 0) - 1
        if remaining <= 0:
            self.delete(key)
        else:
            self.values[key] = remaining
        return remaining


class _FakePipeline:
    def __init__(self, client):
        self.client = client
        self.commands = []

    def incr(self, key):
        self.commands.append(("incr", key))

    def expire(self, key, seconds):
        self.commands.append(("expire", key, seconds))

    def execute(self):
        results = []
        for command, key, *rest in self.commands:
            if command == "incr":
                self.client.values[key] = self.client.values.get(key, 0) + 1
                results.append(self.client.values[key])
            else:
                self.client.ttls[key] = rest[0]
                results.append(True)
        return results


@pytest.fixture(autouse=True)
def delivery_redis(monkeypatch):
    """Count task deliveries in memory, so no worker test reaches a real Redis."""
    fake = FakeDeliveryRedis()
    monkeypatch.setattr("worker.delivery_guard._get_client", lambda: fake)
    return fake
