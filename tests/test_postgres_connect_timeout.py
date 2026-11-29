"""Every Postgres connection the backend opens is bounded by the shared connect timeout.

Without ``connect_timeout`` libpq waits for the OS TCP timeout (about two minutes on
Linux) when the database host drops packets instead of refusing them. The ingest path
opens connections per batch, so one unbounded connect stalls a worker process for that
long. This fails for any ``psycopg2`` connect or connection pool in ``backend/`` that
does not pass ``connect_timeout=settings.database_connect_timeout_seconds`` as an
explicit keyword, however psycopg2 was imported.
"""

import ast
from pathlib import Path

import pytest

from shared.config import Settings

BACKEND = Path(__file__).resolve().parents[1] / "backend"
CONNECTORS = {"connect", "ThreadedConnectionPool", "SimpleConnectionPool"}
SETTING = "database_connect_timeout_seconds"


def _psycopg2_names(tree: ast.AST) -> tuple[set[str], set[str]]:
    """Names bound to the psycopg2 package (or its pool module), and to its connectors."""
    modules: set[str] = set()
    connectors: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[0] in {"psycopg2", "psycopg"}:
                    modules.add(alias.asname or alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            if node.module.split(".")[0] not in {"psycopg2", "psycopg"}:
                continue
            for alias in node.names:
                if alias.name in CONNECTORS:
                    connectors.add(alias.asname or alias.name)
                else:  # e.g. ``from psycopg2 import pool as _pg_pool``
                    modules.add(alias.asname or alias.name)
    return modules, connectors


def _is_connect(func: ast.expr, modules: set[str], connectors: set[str]) -> bool:
    if isinstance(func, ast.Name):
        return func.id in connectors
    if isinstance(func, ast.Attribute) and func.attr in CONNECTORS:
        root = func.value
        while isinstance(root, ast.Attribute):
            root = root.value
        return isinstance(root, ast.Name) and root.id in modules
    return False


def _connect_calls() -> list[tuple[str, int, ast.Call]]:
    calls = []
    for path in sorted(BACKEND.rglob("*.py")):
        source = path.read_text()
        if "psycopg" not in source:
            continue
        tree = ast.parse(source, filename=str(path))
        modules, connectors = _psycopg2_names(tree)
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and _is_connect(node.func, modules, connectors):
                calls.append((path.relative_to(BACKEND).as_posix(), node.lineno, node))
    return calls


CALLS = _connect_calls()


def test_the_scan_finds_the_known_connections():
    # Guards the guard: a refactor that hides the calls from the scan must not pass silently.
    assert {path for path, _, _ in CALLS} >= {
        "worker/tokens/pricing.py",
        "worker/detector_tasks.py",
        "rest/services/detector_reader.py",
        "worker/ingest_tasks.py",
    }


@pytest.mark.parametrize(("path", "line", "call"), CALLS, ids=[f"{p}:{n}" for p, n, _ in CALLS])
def test_postgres_connection_uses_the_shared_connect_timeout(path, line, call):
    timeout = next((kw.value for kw in call.keywords if kw.arg == "connect_timeout"), None)
    assert timeout is not None, f"{path}:{line} opens a Postgres connection without connect_timeout"
    assert isinstance(timeout, ast.Attribute) and timeout.attr == SETTING, (
        f"{path}:{line} sets connect_timeout to {ast.unparse(timeout)}; "
        f"use settings.{SETTING} so operators can tune every connection at once"
    )


@pytest.mark.parametrize(
    "source",
    [
        "import psycopg2\npsycopg2.connect(u)",
        "import psycopg2 as pg\npg.connect(u)",
        "from psycopg2 import connect\nconnect(u)",
        "from psycopg2 import connect as c2\nc2(u)",
        "from psycopg2 import pool\npool.ThreadedConnectionPool(1, 2, u)",
        "import psycopg2.pool\npsycopg2.pool.SimpleConnectionPool(1, 2, u)",
    ],
)
def test_the_scan_recognises_every_import_style(source):
    tree = ast.parse(source)
    modules, connectors = _psycopg2_names(tree)
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call)]
    assert any(_is_connect(c.func, modules, connectors) for c in calls)


def test_unrelated_connects_are_not_scanned():
    tree = ast.parse("import psycopg2\nimport socket\nsocket.create_connection(a)\nredis.connect()")
    modules, connectors = _psycopg2_names(tree)
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call)]
    assert not any(_is_connect(c.func, modules, connectors) for c in calls)


class TestDatabaseConnectTimeoutSetting:
    def test_default_is_five_seconds(self, monkeypatch):
        monkeypatch.delenv("DATABASE_CONNECT_TIMEOUT_SECONDS", raising=False)
        assert Settings().database_connect_timeout_seconds == 5

    def test_env_override(self, monkeypatch):
        monkeypatch.setenv("DATABASE_CONNECT_TIMEOUT_SECONDS", "30")
        assert Settings().database_connect_timeout_seconds == 30

    @pytest.mark.parametrize("value", ["0", "-1", "abc", "1.5"])
    def test_invalid_values_are_rejected(self, monkeypatch, value):
        monkeypatch.setenv("DATABASE_CONNECT_TIMEOUT_SECONDS", value)
        with pytest.raises(ValueError):
            Settings()
