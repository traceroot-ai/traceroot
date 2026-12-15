"""ClickHouse must store batches that cross its per-insert partition limit."""

from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import pytest

from db.clickhouse.client import ClickHouseClient

from .conftest import ADMIN_PASSWORD, ADMIN_USER, DATABASE, _connect, _span, _trace

pytestmark = pytest.mark.integration


@pytest.mark.parametrize(
    ("partition_limit", "wire_format"),
    [(None, "datetime"), (2, "datetime"), (2, "iso"), (2, "milliseconds")],
)
def test_batch_exceeding_partition_limit_is_fully_written(gateway, partition_limit, wire_format):
    project = f"proj_monthly_inserts_{partition_limit}_{wire_format}"
    zone = ZoneInfo(gateway.admin.command("SELECT serverTimezone()"))
    if partition_limit is None:
        starts = [datetime(2026, 9, 15, tzinfo=zone)] * 10 + [
            datetime(2010 + i // 12, 1 + i % 12, 15, tzinfo=zone) for i in range(150)
        ]
    else:
        # With a UTC-8 server, this December row arrives as a January UTC instant.
        boundary = datetime(2024, 12, 31, 23, 30, 0, 123000, tzinfo=zone)
        starts = [
            boundary,
            datetime(2025, 1, 15, tzinfo=zone),
            datetime(2025, 2, 15, tzinfo=zone),
            boundary,
        ]
    records = [(f"t{i}", start.astimezone(UTC)) for i, start in enumerate(starts)]
    traces = [_trace(project, trace_id, start) for trace_id, start in records]
    spans = [_span(project, trace_id, trace_id, start) for trace_id, start in records]
    for trace, span, (_, start) in zip(traces, spans, records, strict=True):
        if wire_format == "iso":
            trace["trace_start_time"] = span["span_start_time"] = start.isoformat()
        elif wire_format == "milliseconds":
            trace["trace_start_time"] = span["span_start_time"] = int(start.timestamp() * 1000)

    with _connect(ADMIN_USER, ADMIN_PASSWORD, DATABASE) as driver:
        if partition_limit is not None:
            driver.set_client_setting("max_partitions_per_insert_block", partition_limit)
        client = ClickHouseClient(driver)
        client.insert_traces_batch(traces)
        client.insert_spans_batch(spans)

    expected = sorted((trace_id, int(start.timestamp() * 1000)) for trace_id, start in records)
    for table, start_column in (("traces", "trace_start_time"), ("spans", "span_start_time")):
        result = gateway.admin.query(
            f"SELECT trace_id, toUnixTimestamp64Milli({start_column}) FROM {table}"
            " WHERE project_id = {project:String}",
            parameters={"project": project},
        )
        assert sorted(result.result_rows) == expected


def test_pre_epoch_rows_use_the_tables_partition_timezone(gateway):
    table = "monthly_inserts_column_timezone"
    gateway.admin.command(
        f"CREATE TABLE {table} (id String, started DateTime64(3, 'America/Los_Angeles'))"
        " ENGINE = MergeTree PARTITION BY toYYYYMM(started) ORDER BY id"
    )
    starts = [
        ("before", datetime(1969, 12, 1, 0, 30, tzinfo=UTC)),
        ("after", datetime(1969, 12, 1, 12, 0, tzinfo=UTC)),
    ]
    with _connect(ADMIN_USER, ADMIN_PASSWORD, DATABASE) as driver:
        driver.set_client_setting("max_partitions_per_insert_block", 1)
        ClickHouseClient(driver)._insert_monthly_batch(
            table,
            [[label, start] for label, start in starts],
            ["id", "started"],
            start_column="started",
        )

    stored = gateway.admin.query(f"SELECT id, _partition_id FROM {table} ORDER BY id")
    assert stored.result_rows == [("after", "196912"), ("before", "196911")]
