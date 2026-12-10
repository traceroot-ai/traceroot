"""make dev runs ClickHouse migrations as the bootstrap identity, like the Docker path.

The local goose path used to connect with hardcoded application-account defaults and never
read .env, so a generated CLICKHOUSE_PASSWORD failed authentication (code 516).
"""

import re
from subprocess import CompletedProcess
from urllib.parse import unquote, urlsplit

import pytest

from db.clickhouse import migrate
from tmux_tools import launcher

BOOTSTRAP_KEY = "SQL_GATEWAY_BOOTSTRAP_PASSWORD"
APP_KEY = "CLICKHOUSE_PASSWORD"
FAKE_BOOTSTRAP = "test-pw/with#special?chars&="  # placeholder, not a credential
FAKE_APP = "test-app-pw-placeholder"


def _dsn(env: dict[str, str]):
    """The parts of GOOSE_DBSTRING, with the password decoded."""
    assert env["GOOSE_DRIVER"] == "clickhouse"
    url = urlsplit(env["GOOSE_DBSTRING"])
    assert url.scheme == "clickhouse"
    assert re.fullmatch(r"(%[0-9a-f]{2})+", url.password)  # every byte percent-encoded
    return url.username, unquote(url.password), url.hostname, url.port, url.path.lstrip("/")


@pytest.fixture
def goose_runs(monkeypatch, tmp_path):
    """Run ensure_migrations against a temporary .env with a fake local goose."""
    env_path = tmp_path / ".env"
    monkeypatch.setattr(launcher, "ENV_PATH", env_path)

    def env_value(command, key, path, new_value=None):
        """Stands in for scripts/env-value.sh, which needs Docker Compose to resolve a value."""
        assert (command, path) == ("get", str(env_path))
        values = dict(line.split("=", 1) for line in env_path.read_text().splitlines())
        return values.get(key, "")

    monkeypatch.setattr(launcher, "_env_value", env_value)
    monkeypatch.setattr(launcher, "_run", lambda *args, **kwargs: None)  # Prisma
    monkeypatch.setattr(migrate, "resolve_pressly_goose", lambda env=None: "/usr/local/bin/goose")
    runs: list[tuple[list[str], dict[str, str]]] = []

    def record(command, **kwargs):
        runs.append((command, kwargs["env"]))
        return CompletedProcess(command, 0)

    monkeypatch.setattr(migrate, "_run_command", record)

    def migrate_with(**values: str):
        env_path.write_text("".join(f"{key}={value}\n" for key, value in values.items()))
        launcher.ensure_migrations()
        assert len(runs) == 1
        return runs[0]

    return migrate_with


def test_migrations_use_the_bootstrap_credentials_from_env(goose_runs):
    _, env = goose_runs(**{BOOTSTRAP_KEY: FAKE_BOOTSTRAP, "CLICKHOUSE_DATABASE": "events"})

    assert _dsn(env) == ("sql_gateway_bootstrap", FAKE_BOOTSTRAP, "localhost", 9000, "events")


def test_migrations_fall_back_to_the_dev_defaults(goose_runs):
    _, env = goose_runs(**{BOOTSTRAP_KEY: "", "OTHER": "1"})

    # The published dev default from docker-compose.yml, not a secret.
    default = "dev-sql-gateway-bootstrap"
    assert _dsn(env) == ("sql_gateway_bootstrap", default, "localhost", 9000, "default")


def test_migrations_do_not_run_as_the_application_account(goose_runs):
    command, env = goose_runs(
        **{"CLICKHOUSE_USER": "clickhouse", APP_KEY: FAKE_APP, "CLICKHOUSE_PORT": "8123"}
    )

    user, password, _, port, _ = _dsn(env)
    assert user == "sql_gateway_bootstrap"
    assert password != FAKE_APP
    assert port == 9000  # native port, not the HTTP CLICKHOUSE_PORT
    assert not any(FAKE_APP in arg or "username=" in arg for arg in command)


def test_the_password_never_appears_in_the_goose_argv(goose_runs):
    command, env = goose_runs(**{BOOTSTRAP_KEY: FAKE_BOOTSTRAP})

    assert command == ["/usr/local/bin/goose", "-dir", str(migrate.migrations_dir()), "up"]
    assert _dsn(env)[1] == FAKE_BOOTSTRAP
    assert not any(FAKE_BOOTSTRAP in arg or "sql_gateway_bootstrap" in arg for arg in command)
