"""Exercise the driver's actual HTTP bindings without a server."""

from datetime import UTC, datetime, timedelta, timezone
from unittest.mock import MagicMock

from clickhouse_connect.driver.binding import bind_query

from db.clickhouse.client import ClickHouseClient


def test_subsecond_trace_window_survives_driver_binding():
    driver = MagicMock()
    start = datetime(2026, 1, 1, 12, 0, 0, 125000)
    end = datetime(2026, 1, 1, 17, 30, 0, 875000, tzinfo=timezone(timedelta(hours=5, minutes=30)))
    params = {"start_after": start, "end_before": end, "limit": 10}
    sql = (
        "SELECT trace_id FROM traces WHERE trace_start_time >= {start_after:DateTime64(3)} "
        "AND trace_start_time < {end_before:DateTime64(3)} LIMIT {limit:UInt32}"
    )
    ClickHouseClient(driver).query(sql, parameters=params)
    call = driver.query.call_args
    _, bound = bind_query(call.args[0], call.kwargs["parameters"], UTC)
    assert bound["param_start_after"] == "2026-01-01 12:00:00.125000"
    assert bound["param_end_before"] == "2026-01-01 12:00:00.875000"
    assert bound["param_limit"] == "10"
    assert params == {"start_after": start, "end_before": end, "limit": 10}


def test_command_preserves_microseconds_and_leaves_other_types_alone():
    driver = MagicMock()
    at = datetime(2026, 1, 1, 12, 0, 0, 123456, tzinfo=UTC)
    sql = "SELECT {at:DateTime64(6)}, {whole:DateTime}, {text:DateTime64(3)}"
    params = {"at": at, "whole": at, "text": "2026-01-01 12:00:00.123"}
    ClickHouseClient(driver).command(sql, parameters=params)
    call = driver.command.call_args
    _, bound = bind_query(call.args[0], call.kwargs["parameters"], UTC)
    assert bound["param_at"] == "2026-01-01 12:00:00.123456"
    assert bound["param_whole"] == "2026-01-01 12:00:00"
    assert bound["param_text"] == params["text"]
