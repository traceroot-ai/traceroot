import re
from pathlib import Path
from subprocess import CompletedProcess
from urllib.parse import unquote, urlsplit

import pytest

from db.clickhouse import migrate


def test_goose_command_uses_env_overrides():
    command = migrate.goose_command(
        "up",
        env={
            "CLICKHOUSE_HOST": "clickhouse.internal",
            "CLICKHOUSE_PORT": "9440",
            "CLICKHOUSE_USER": "trace",
            "CLICKHOUSE_PASSWORD": "secret",
            "CLICKHOUSE_DATABASE": "events",
        },
    )

    assert command[:4] == ["goose", "-dir", str(migrate.migrations_dir()), "clickhouse"]
    assert (
        command[4]
        == "tcp://clickhouse.internal:9440?username=trace&password=secret&database=events"
    )
    assert command[5] == "up"


def test_goose_command_create_requires_name():
    with pytest.raises(ValueError, match="required"):
        migrate.goose_command("create")


def test_goose_command_rejects_name_for_non_create():
    with pytest.raises(ValueError, match="not supported"):
        migrate.goose_command("status", name="ignored")


def test_resolve_pressly_goose_prefers_valid_binary(monkeypatch, tmp_path):
    valid = tmp_path / "goose"
    valid.write_text("stub", encoding="utf-8")

    monkeypatch.setattr(
        migrate,
        "_goose_candidates",
        lambda env=None: [Path("/not-real/goose"), valid],
    )
    monkeypatch.setattr(
        migrate,
        "_run_command",
        lambda command, **kwargs: CompletedProcess(
            command,
            0,
            stdout="Usage: goose DRIVER DBSTRING [OPTIONS] COMMAND\n-dir string\nGOOSE_DRIVER",
            stderr="",
        ),
    )

    assert migrate.resolve_pressly_goose() == str(valid)


def test_is_pressly_goose_returns_false_for_non_executable_candidate(monkeypatch, tmp_path):
    invalid = tmp_path / "goose"
    invalid.write_text("stub", encoding="utf-8")

    def raise_permission_error(command, **kwargs):
        raise PermissionError(f"cannot execute {command[0]}")

    monkeypatch.setattr(migrate, "_run_command", raise_permission_error)

    assert migrate.is_pressly_goose(invalid) is False


def test_docker_goose_command_supports_up():
    assert migrate.docker_goose_command("up") == [
        "docker",
        "compose",
        "run",
        "--rm",
        "--no-deps",
        "migrate-clickhouse",
        "up",
    ]


def test_docker_goose_command_rejects_create():
    with pytest.raises(ValueError, match="Docker fallback"):
        migrate.docker_goose_command("create")


def test_migration_version_prefixes_are_unique():
    """Two files sharing a numeric prefix make goose refuse the whole run.

    Nothing is applied then — not the duplicate pair, not anything after it — so a
    branch that adds `006_x.sql` alongside an existing `006_y.sql` ships a schema
    the application code already assumes exists, and every query touching the new
    column fails at runtime rather than at deploy time.
    """
    versions: dict[str, str] = {}
    for path in sorted(migrate.migrations_dir().glob("*.sql")):
        version = path.name.split("_", 1)[0]
        assert version not in versions, (
            f"duplicate migration version {version}: {versions[version]} and {path.name}"
        )
        versions[version] = path.name


def test_bootstrap_goose_env_percent_encodes_the_password():
    fake = "test-pw/with#special?chars&="  # placeholder, not a credential
    env = migrate.bootstrap_goose_env(fake, "events")

    assert env["GOOSE_DRIVER"] == "clickhouse"
    url = urlsplit(env["GOOSE_DBSTRING"])
    assert re.fullmatch(r"(%[0-9a-f]{2})+", url.password)  # every byte percent-encoded
    assert (url.scheme, url.username, unquote(url.password)) == (
        "clickhouse",
        "sql_gateway_bootstrap",
        fake,
    )
    assert (url.hostname, url.port, url.path) == ("localhost", 9000, "/events")


def test_goose_command_leaves_the_dbstring_to_the_environment():
    fake = "test-pw-placeholder"
    command = migrate.goose_command("up", env={"CLICKHOUSE_PASSWORD": fake}, dbstring_in_env=True)

    assert command == ["goose", "-dir", str(migrate.migrations_dir()), "up"]
    assert not any(fake in arg for arg in command)


def test_goose_candidates_are_probed_without_credentials(monkeypatch, tmp_path):
    """Only the goose that runs the migration gets the DSN; a probed candidate gets none."""
    candidate = tmp_path / "goose"
    candidate.write_text("stub", encoding="utf-8")
    fake = "test-pw-placeholder"
    monkeypatch.setenv("CLICKHOUSE_PASSWORD", "test-app-pw-placeholder")
    monkeypatch.setattr(migrate, "_goose_candidates", lambda env=None: [candidate])
    calls: list[tuple[list[str], dict[str, str]]] = []

    def record(command, **kwargs):
        calls.append((command, kwargs["env"]))
        return CompletedProcess(command, 0, stdout="GOOSE_DRIVER\n-dir string", stderr="")

    monkeypatch.setattr(migrate, "_run_command", record)

    migrate.run_goose("up", env=migrate.bootstrap_goose_env(fake, "events"), dbstring_in_env=True)

    (probe, probe_env), (_, run_env) = calls
    assert probe == [str(candidate), "--help"]
    assert "GOOSE_DBSTRING" not in probe_env
    assert not [key for key in probe_env if "PASSWORD" in key]
    assert probe_env.get("PATH") == run_env.get("PATH")  # everything else is kept
    assert "GOOSE_DBSTRING" in run_env
