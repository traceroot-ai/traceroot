"""Exercise the distinct ClickHouse bindings for initial assignments and moves."""

from datetime import timedelta

import pytest

from db.clickhouse.client import ClickHouseClient
from rest.routers.internal import signals

from .conftest import T0, _insert

pytestmark = pytest.mark.integration
PROJECT = "it_signal_times"
BASE_MS = int(T0.timestamp()) * 1000


@pytest.fixture(autouse=True)
def live_signals(gateway, monkeypatch):
    monkeypatch.setattr(signals, "get_clickhouse_client", lambda: ClickHouseClient(gateway.admin))


def test_latest_move_wins_even_if_the_previous_move_arrives_last(gateway):
    hit = signals.SignalAssignmentRow(
        project_id=PROJECT,
        detector_id="d",
        run_id="moved",
        trace_id="t",
        signal_id="original",
        embedding=[0.25],
        score=0.8,
        criteria_version=1,
        assigned_at_ms=BASE_MS + 100,
    )
    signals.write_signal_assignments(signals.SignalAssignmentsPayload(rows=[hit]))
    for signal_id, ms in [("latest", 800), ("earlier", 500)]:
        signals.reassign_signal_assignments(
            signals.ReassignPayload(
                project_id=PROJECT,
                detector_id="d",
                run_ids=[hit.run_id],
                signal_id=signal_id,
                assigned_at_ms=BASE_MS + ms,
            )
        )

    result = gateway.admin.query(
        """
        SELECT signal_id, toUnixTimestamp64Milli(assigned_at), embedding, score, criteria_version
        FROM signal_assignments FINAL
        WHERE project_id = {project:String} AND run_id = 'moved'
        """,
        parameters={"project": PROJECT},
    )
    assert result.result_rows == [("latest", BASE_MS + 800, [0.25], None, None)]


@pytest.mark.parametrize("endpoint", ["waiting", "unsettled"])
def test_hit_cutoff_is_inclusive_to_the_millisecond(gateway, endpoint):
    rows = [
        dict(
            project_id=PROJECT,
            detector_id=endpoint,
            finding_id=endpoint,
            trace_id=str(ms),
            run_id=f"{endpoint}-{ms}",
            timestamp=T0 + timedelta(milliseconds=ms),
        )
        for ms in (499, 500)
    ]
    _insert(gateway.admin, "detector_runs", rows)
    since = BASE_MS + 500
    if endpoint == "waiting":
        page = signals.list_waiting_hits(PROJECT, endpoint, since, limit=1)
    else:
        body = signals.UnsettledRunsPayload(
            project_id=PROJECT, finding_ids=[endpoint], since_ms=since
        )
        page = signals.list_unsettled_runs(body)
    assert [row["timestamp_ms"] for row in page["data"]] == [since]
