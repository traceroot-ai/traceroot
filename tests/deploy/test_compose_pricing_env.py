"""The model-price retry window can be set on the prod compose stack, the same for API and worker.

docker-compose.prod.yml passes a container only the variables it lists, so a setting
left out there keeps its default whatever .env says. Both ``rest`` and ``worker`` look
up prices, so both get the value from the same .env entry.
"""

from pathlib import Path

import pytest
import yaml

from shared.config import Settings

ROOT = Path(__file__).resolve().parents[2]
NAME = "PRICING_LOAD_RETRY_SECONDS"


def _default() -> str:
    return f"{Settings.model_fields['pricing_load_retry_seconds'].default:g}"


@pytest.mark.parametrize("service", ["rest", "worker"])
def test_prod_compose_passes_the_retry_window_with_the_code_default(service):
    compose = yaml.safe_load((ROOT / "docker-compose.prod.yml").read_text())
    assert compose["services"][service]["environment"][NAME] == f"${{{NAME}:-{_default()}}}"


def test_env_example_lists_the_retry_window_with_the_code_default():
    assert f"\n# {NAME}={_default()}\n" in (ROOT / ".env.example").read_text()
