"""The SQL gateway caps can be set on the prod compose stack.

docker-compose.prod.yml passes a container only the variables it lists, so a cap
left out there keeps its default whatever .env says. ``docs/cli/sql.mdx`` tells
self-hosted operators to set these four, and ``rest`` is the service that reads them.
"""

import pytest

from shared.config import ClickHouseSettings

CAPS = sorted(name for name in ClickHouseSettings.model_fields if name.startswith("sql_max_"))


@pytest.mark.parametrize("field", CAPS)
def test_prod_compose_passes_the_cap_to_rest_with_the_code_default(compose_environment, field):
    name = f"CLICKHOUSE_{field.upper()}"
    default = ClickHouseSettings.model_fields[field].default
    assert compose_environment("rest").get(name) == f"${{{name}:-{default}}}"
