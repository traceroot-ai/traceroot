"""Shared readers for the deploy-artifact guards."""

from pathlib import Path

import pytest
import yaml

_PROD_COMPOSE = Path(__file__).resolve().parents[2] / "docker-compose.prod.yml"


@pytest.fixture
def prod_services() -> dict:
    """docker-compose.prod.yml's services, by name."""
    return yaml.safe_load(_PROD_COMPOSE.read_text())["services"]


@pytest.fixture
def compose_environment(prod_services):
    """A prod service's environment as a dict, whichever form compose spells it in."""

    def environment(service: str) -> dict:
        env = prod_services[service]["environment"]
        if isinstance(env, list):
            # A bare ``NAME`` passes the host's value through: present, value unknown.
            return dict(item.split("=", 1) if "=" in item else (item, None) for item in env)
        return env

    return environment
