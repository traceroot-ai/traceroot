"""The internal trace start-time read against a live ClickHouse.

A repair start asks this read whether the trace it names exists and when it started.
The reader caches a root span's start for an hour, so these check that a trace deleted
since then is missing at once, and that the start is the root's once it has arrived and
the earliest span's until then.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException

import rest.routers.internal.detectors as detectors_router
import rest.services.trace_reader as trace_reader
from db.clickhouse.client import ClickHouseClient

from .conftest import Gateway, _insert, _span

pytestmark = pytest.mark.integration

PROJECT = "it_trace_start"
OTHER_PROJECT = "it_trace_start_other"
ROOT_AT = datetime(2026, 4, 12, 10, 0, tzinfo=UTC)
CHILD_AT = ROOT_AT + timedelta(hours=3)


@pytest.fixture()
def reader(gateway: Gateway, monkeypatch) -> trace_reader.TraceReaderService:
    """A reader of its own for each test, so its start cache begins empty."""
    client = ClickHouseClient(gateway.admin)
    monkeypatch.setattr(trace_reader, "get_clickhouse_client", lambda: client)
    service = trace_reader.TraceReaderService()
    monkeypatch.setattr(detectors_router, "get_trace_reader_service", lambda: service)
    return service


@pytest.fixture()
def start_time(reader) -> Callable[..., datetime | int]:
    """What the route answers: the start, or the HTTP status that refuses it."""

    def read(trace_id: str, project_id: str = PROJECT) -> datetime | int:
        try:
            answer = asyncio.run(detectors_router.get_trace_start(trace_id, project_id))
        except HTTPException as e:
            return e.status_code
        return datetime.fromisoformat(answer["trace_start_time"])

    return read


def test_the_start_is_the_earliest_span_until_the_root_arrives(gateway, start_time):
    trace = "trace-late-root"
    _insert(gateway.admin, "spans", [_span(PROJECT, "late-c", trace, CHILD_AT, parent="late-r")])
    assert start_time(trace) == CHILD_AT
    _insert(gateway.admin, "spans", [_span(PROJECT, "late-r", trace, ROOT_AT)])
    assert start_time(trace) == ROOT_AT


def test_a_trace_is_missing_from_another_project_and_when_unknown(gateway, start_time):
    trace = "trace-scoped"
    _insert(gateway.admin, "spans", [_span(PROJECT, "scoped-r", trace, ROOT_AT)])
    assert start_time(trace) == ROOT_AT
    assert start_time(trace, OTHER_PROJECT) == 404
    assert start_time("trace-unknown") == 404


def test_a_trace_deleted_since_its_start_was_cached_is_missing_at_once(gateway, reader, start_time):
    trace = "trace-deleted"
    _insert(
        gateway.admin,
        "spans",
        [
            _span(PROJECT, "deleted-r", trace, ROOT_AT),
            _span(PROJECT, "deleted-c", trace, CHILD_AT, parent="deleted-r"),
        ],
    )
    assert start_time(trace) == ROOT_AT
    # The deletion job's own statement, waited for here.
    gateway.admin.command(
        "ALTER TABLE spans DELETE WHERE project_id = {p:String} AND trace_id = {t:String} "
        "SETTINGS mutations_sync = 1",
        parameters={"p": PROJECT, "t": trace},
    )
    # The reader still holds the root's start, so only a fresh read can notice.
    assert reader.get_trace_start_time(PROJECT, trace) is not None
    assert start_time(trace) == 404
