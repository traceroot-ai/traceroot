"""Guards on the limits for the tables ClickHouse logs about itself to.

The image's config keeps most of them forever, so on a stack nobody watches they fill
the disk. These tests read the config file and its mounts; they don't start ClickHouse.
"""

from pathlib import Path

import pytest
import yaml

# defusedxml rather than the stdlib xml modules: those are XXE-prone and scanners reject them.
from defusedxml.ElementTree import parse as parse_xml

_ROOT = Path(__file__).resolve().parents[2]
_CONFIG = _ROOT / "docker" / "clickhouse" / "system-logs.xml"
_COMPOSE = [_ROOT / "docker-compose.yml", _ROOT / "docker-compose.prod.yml"]


def test_every_table_is_off_or_expires():
    """Parsing is a check too: a malformed file stops ClickHouse from starting."""
    tables = parse_xml(_CONFIG).getroot()

    # ClickHouse ignores the value, so remove="0" would turn a table off too. Allow only "1".
    off = {table.tag for table in tables if table.get("remove") == "1"}
    expiry = {table.tag: table.findtext("ttl") for table in tables if table.tag not in off}

    assert off == {
        "asynchronous_metric_log",
        "latency_log",
        "metric_log",
        "opentelemetry_span_log",
        "text_log",
        "trace_log",
    }
    assert expiry == dict.fromkeys(
        ["error_log", "part_log", "query_log", "query_metric_log", "query_views_log"],
        "event_date + INTERVAL 30 DAY DELETE",
    )


@pytest.mark.parametrize("compose_path", _COMPOSE, ids=lambda p: p.name)
def test_clickhouse_mounts_the_config(compose_path):
    """ClickHouse merges only the files in config.d into its server config."""
    clickhouse = yaml.safe_load(compose_path.read_text())["services"]["clickhouse"]
    mounts = [volume.split(":") for volume in clickhouse["volumes"]]

    targets = [m[1] for m in mounts if (compose_path.parent / m[0]).resolve() == _CONFIG]
    assert targets == ["/etc/clickhouse-server/config.d/system-logs.xml"]
