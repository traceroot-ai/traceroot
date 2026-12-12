"""The Postgres connect timeout can be set on the prod compose stack, the same for API and worker.

docker-compose.prod.yml passes a container only the variables it lists, so a setting
left out there keeps its default whatever .env says.
"""

from pathlib import Path

import pytest
import yaml

from shared.config import Settings

ROOT = Path(__file__).resolve().parents[2]
NAME = "DATABASE_CONNECT_TIMEOUT_SECONDS"
DEFAULT = Settings.model_fields["database_connect_timeout_seconds"].default


@pytest.mark.parametrize("service", ["rest", "worker"])
def test_prod_compose_passes_the_connect_timeout_with_the_code_default(service):
    compose = yaml.safe_load((ROOT / "docker-compose.prod.yml").read_text())
    assert compose["services"][service]["environment"][NAME] == f"${{{NAME}:-{DEFAULT}}}"


def test_env_example_lists_the_connect_timeout_with_the_code_default():
    assert f"\n# {NAME}={DEFAULT}\n" in (ROOT / ".env.example").read_text()
