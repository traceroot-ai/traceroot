"""Live ClickHouse fixtures for the SQL gateway integration suite.

The suite runs only when ``SQL_GATEWAY_IT_CLICKHOUSE_HOST`` is set, and it must point at a
THROWAWAY server. It drops and recreates one database, and it provisions the gateway
accounts from the repository's own bootstrap SQL, which are server-wide ClickHouse access
entities: ``sql_gateway_writer`` (the DEFINER that migration 012 names, so the name cannot
change), ``sql_gateway_ro`` and ``sql_readonly_profile`` are dropped and recreated on every
run. Never aim it at a server whose gateway accounts anything else relies on.

Environment:

* ``SQL_GATEWAY_IT_CLICKHOUSE_HOST``: required to run; the suite skips when it is unset.
* ``SQL_GATEWAY_IT_REQUIRED``: set in CI. The suite then fails instead of skipping when the
  host is unset, so renaming the variable on one side cannot leave a green job that ran
  nothing.
* ``SQL_GATEWAY_IT_CLICKHOUSE_PORT``: HTTP port, default ``8123``.
* ``SQL_GATEWAY_IT_CLICKHOUSE_USER`` / ``SQL_GATEWAY_IT_CLICKHOUSE_PASSWORD``: an admin that
  can create databases, users and settings profiles and set a view DEFINER. Default
  ``default`` with an empty password.

Once the host is set, an unreachable server is a failure rather than a skip: a suite that
quietly skips in the one environment that configured it proves nothing.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

import clickhouse_connect
import pytest
from clickhouse_connect.driver.client import Client

from db.clickhouse.client import ClickHouseClient
from rest.services.sql.service import tenant_query_id

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "backend" / "db" / "clickhouse" / "migrations"
BOOTSTRAP = ROOT / "backend" / "db" / "clickhouse" / "bootstrap"

DATABASE = "sqlgw_it"
HOST = os.environ.get("SQL_GATEWAY_IT_CLICKHOUSE_HOST", "")
PORT = int(os.environ.get("SQL_GATEWAY_IT_CLICKHOUSE_PORT", "8123"))
ADMIN_USER = os.environ.get("SQL_GATEWAY_IT_CLICKHOUSE_USER", "default")
ADMIN_PASSWORD = os.environ.get("SQL_GATEWAY_IT_CLICKHOUSE_PASSWORD", "")
# Read as a boolean, not as "any non-empty string": REQUIRED=0 or false has to mean off.
REQUIRED = os.environ.get("SQL_GATEWAY_IT_REQUIRED", "").strip().lower() not in {
    "",
    "0",
    "false",
    "no",
    "off",
}

PROJECT_A = "proj_a"
PROJECT_B = "proj_b"
PROJECT_SEM = "proj_sem"
PROJECT_CAP = "proj_cap"
# Not "proj_err": test_widget_projection seeds its own tenant of that name with the same
# span ids and timestamps, and two versions tied on ch_update_time make the view's dedup
# pick either one.
PROJECT_ERR = "proj_sql_gateway_err"
# A project id containing the query id's separator, and the project id it starts with. The
# views' tenant check cuts the tenant off the query id by length, so each reads only its own
# rows.
PROJECT_SEP_PREFIX = "proj_sep"
PROJECT_SEP = f"{PROJECT_SEP_PREFIX}:inside"
# Neighbours in one large insert, so the middle project spans granules whose date ranges are
# known on both sides. That is the layout primary-key pruning can act on, which a handful of
# rows in one granule never is.
PROJECTS_WIDE = ("wide_a", "wide_b", "wide_c")
WIDE_TRACES_PER_PROJECT = 20_000

# The read-only profile caps result rows at this, CONST, in the bootstrap SQL.
PROFILE_MAX_RESULT_ROWS = 100_000

# Timezone-aware on purpose: clickhouse-connect reads a naive datetime as the CLIENT's
# local time, which moves every boundary row by the runner's UTC offset.
T0 = datetime(2026, 9, 1, 10, 0, 0, tzinfo=UTC)
V1 = datetime(2026, 9, 10, 0, 0, 0, tzinfo=UTC)
V2 = datetime(2026, 9, 11, 0, 0, 0, tzinfo=UTC)

# The merge case lives alone in its own month, and the test merges only that partition.
# A table-wide OPTIMIZE would also collapse the versions other semantic tests seed, so a
# test reading them after it would pass on a physically different table than it set up.
EVAL_T0 = datetime(2026, 6, 15, 10, 0, 0, tzinfo=UTC)
EVAL_PARTITION = int(EVAL_T0.strftime("%Y%m"))


# `trace_ids` is declared by the spans view only. The traces view ignores it, as
# ClickHouse does any argument a view does not declare, so one constant serves both.
OPEN_BOUNDS = (
    "start_time = toDateTime64('1900-01-01 00:00:00.000', 3), "
    "end_time = toDateTime64('2299-12-31 23:59:59.999', 3), "
    "trace_ids = []"
)

#: A direct view call naming PROJECT_B, which user SQL can never write (the rewriter
#: refuses a view name). These go to the database with no rewriter involved, standing in
#: for a validator or rewriter defect that lets SQL through naming another project: the
#: service's query id still names the authenticated project, so the views answer with
#: nothing. That is no defence against a leaked read-only password, since whoever holds
#: it also chooses the query id.
DIRECT_CALLS = {
    "spans": "SELECT count() FROM spans_public_v1(project_id = {p:String}, " + OPEN_BOUNDS + ")",
    "traces": "SELECT count() FROM traces_public_v1(project_id = {p:String}, " + OPEN_BOUNDS + ")",
}


def _seeded_count(seeded: Seeded, table: str, project: str) -> int:
    return len((seeded.spans if table == "spans" else seeded.traces)[project])


def _direct_count(gateway: Gateway, table: str, project: str, query_id: str | None) -> int:
    # The id exactly as given, or none at all, rather than one the helper builds.
    return gateway.ro.query(
        DIRECT_CALLS[table], parameters={"p": project}, query_id=query_id
    ).result_rows[0][0]


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "integration: needs explicitly configured live database services"
    )


def _statements(sql: str) -> list[str]:
    """Split a goose file or bootstrap script into statements, Up section only.

    Comment lines are dropped first: several carry semicolons in prose. No statement in
    these files puts a semicolon inside a string literal, which this split relies on.
    """
    sql = sql.split("-- +goose Down")[0]
    sql = "\n".join(line for line in sql.splitlines() if not line.lstrip().startswith("--"))
    return [s.strip() for s in sql.split(";") if s.strip()]


def _connect(username: str, password: str, database: str | None = None) -> Client:
    return clickhouse_connect.get_client(
        host=HOST,
        port=PORT,
        username=username,
        password=password,
        database=database or "",
        autogenerate_session_id=False,
    )


def explain_reads(
    client: Client,
    sql: str,
    parameters: dict | None = None,
    settings: dict | None = None,
    *,
    query_id: str | None = None,
) -> list[tuple[str, set[str]]]:
    """Each table or projection read in a query's plan, with the primary-key columns its
    index lookup uses.

    Reads the JSON plan. The text plan is meant for people, and ClickHouse 26.7 redrew it.
    Settings the server does not know are left out, so the suite runs on older servers too.
    """
    if settings:
        known = client.query(
            "SELECT name FROM system.settings WHERE name IN {names:Array(String)}",
            parameters={"names": list(settings)},
        ).result_rows
        settings = {name: settings[name] for (name,) in known}
    if query_id is not None:
        # The driver accepts the request's query ID here, outside system.settings.
        settings = {**(settings or {}), "query_id": query_id}
    rows = client.query(
        f"EXPLAIN json = 1, indexes = 1 {sql}", parameters=parameters, settings=settings or None
    ).result_rows
    reads: list[tuple[str, set[str]]] = []

    def walk(node: dict) -> None:
        if node["Node Type"] == "ReadFromMergeTree":
            primary = (i for i in node.get("Indexes", []) if i["Type"] == "PrimaryKey")
            reads.append((node["Description"], {k for i in primary for k in i.get("Keys", [])}))
        for child in node.get("Plans", []):
            walk(child)

    for query in json.loads("\n".join(line for (line,) in rows)):
        walk(query["Plan"])
    return reads


@dataclass(frozen=True)
class Seeded:
    """What was written per project, so every assertion compares against known ids."""

    spans: dict[str, set[str]]
    traces: dict[str, set[str]]


@dataclass
class Gateway:
    admin: Client
    ro: ClickHouseClient
    seeded: Seeded
    #: Runs every bootstrap script again, with the same account passwords, as a second
    #: clickhouse-init over an existing server would.
    rerun_bootstrap: Callable[[], None]

    def ro_query(self, project: str, sql: str, **kw):
        """A query as the read-only account, carrying *project*'s tenant query id as the
        service sends it. Without one the views' tenant check (migration 020) reads nothing."""
        return self.ro.query(sql, query_id=tenant_query_id(project), **kw)


def _span(project, span_id, trace_id, start, **kw):
    return {
        "span_id": span_id,
        "trace_id": trace_id,
        "parent_span_id": kw.get("parent"),
        "project_id": project,
        "span_start_time": start,
        "span_end_time": start + timedelta(milliseconds=kw.get("duration_ms", 250)),
        "name": kw.get("name", f"{span_id}-name"),
        "span_kind": kw.get("kind", "LLM"),
        "status": kw.get("status", "OK"),
        "error_type": kw.get("error_type", ""),
        "model_name": kw.get("model", "gpt-test"),
        "input_tokens": 10,
        "output_tokens": 20,
        "total_tokens": 30,
        "metadata": kw.get("metadata", '{"tier": "pro"}'),
        "source": kw.get("source", "user"),
        "is_evaluation": kw.get("is_evaluation", 0),
        "ch_update_time": kw.get("updated", V1),
    }


def _trace(project, trace_id, start, **kw):
    return {
        "trace_id": trace_id,
        "project_id": project,
        "trace_start_time": start,
        "name": kw.get("name", f"{trace_id}-name"),
        "user_id": "user-1",
        "session_id": "session-1",
        "metadata": '{"env": "test"}',
        "source": kw.get("source", "user"),
        "is_evaluation": kw.get("is_evaluation", 0),
        "ch_update_time": kw.get("updated", V1),
    }


def _insert(admin: Client, table: str, rows: list[dict]) -> None:
    columns = list(rows[0])
    admin.insert(table, [[r[c] for c in columns] for r in rows], column_names=columns)


def _seed(admin: Client) -> Seeded:
    spans: dict[str, set[str]] = {}
    traces: dict[str, set[str]] = {}

    # Two tenants with different sizes and disjoint id prefixes, so a leak shows up both as
    # a foreign id and as a wrong count.
    for project, prefix, n_traces in ((PROJECT_A, "a", 10), (PROJECT_B, "b", 12)):
        trace_rows, span_rows = [], []
        for i in range(n_traces):
            trace_id = f"{prefix}-t{i}"
            start = T0 + timedelta(days=i % 4)
            trace_rows.append(_trace(project, trace_id, start))
            for j in range(3):
                span_id = f"{trace_id}-s{j}"
                parent = None if j == 0 else f"{trace_id}-s0"
                kind = "LLM" if j == 1 else "CHAIN"
                span_rows.append(
                    _span(
                        project,
                        span_id,
                        trace_id,
                        start + timedelta(seconds=j),
                        parent=parent,
                        kind=kind,
                    )
                )
        _insert(admin, "traces", trace_rows)
        _insert(admin, "spans", span_rows)
        traces[project] = {r["trace_id"] for r in trace_rows}
        spans[project] = {r["span_id"] for r in span_rows}

    # Semantics tenant. Each case is inserted separately so versions land in different
    # parts and a merge has something to collapse.
    sem = PROJECT_SEM
    _insert(admin, "traces", [_trace(sem, "sem-user", T0)])
    boundary = {
        "sem-b0831": datetime(2026, 8, 31, 23, 59, 59, 999000, tzinfo=UTC),
        "sem-b0901": datetime(2026, 9, 1, 0, 0, 0, tzinfo=UTC),
        "sem-b0901h": datetime(2026, 9, 1, 0, 0, 0, 500000, tzinfo=UTC),
        "sem-b0904": datetime(2026, 9, 4, 23, 59, 59, 999000, tzinfo=UTC),
        "sem-b0905": datetime(2026, 9, 5, 0, 0, 0, tzinfo=UTC),
    }
    _insert(admin, "spans", [_span(sem, sid, "sem-user", ts) for sid, ts in boundary.items()])

    # One span, corrected later to a different start time: different sort keys, so no
    # merge ever collapses the two versions and only the view's dedup can.
    _insert(
        admin,
        "spans",
        [_span(sem, "sem-dedup", "sem-user", T0 + timedelta(days=1), name="v1", updated=V1)],
    )
    _insert(
        admin,
        "spans",
        [
            _span(
                sem,
                "sem-dedup",
                "sem-user",
                T0 + timedelta(days=1, minutes=5),
                name="v2",
                updated=V2,
            )
        ],
    )

    # Internal traffic, and a span retracted to internal by a newer version.
    _insert(admin, "traces", [_trace(sem, "sem-internal", T0, source="internal")])
    _insert(admin, "spans", [_span(sem, "sem-internal-s0", "sem-internal", T0, source="internal")])
    _insert(admin, "spans", [_span(sem, "sem-retract", "sem-user", T0, updated=V1)])
    _insert(
        admin, "spans", [_span(sem, "sem-retract", "sem-user", T0, source="internal", updated=V2)]
    )

    # An evaluation trace whose trace row is later rewritten unflagged on the same day, so a
    # merge physically deletes the flagged version. The scorer span keeps the flag.
    _insert(admin, "traces", [_trace(sem, "sem-eval", EVAL_T0, is_evaluation=1, updated=V1)])
    _insert(admin, "traces", [_trace(sem, "sem-eval", EVAL_T0, is_evaluation=0, updated=V2)])
    _insert(
        admin,
        "spans",
        [
            _span(sem, "sem-eval-scorer", "sem-eval", EVAL_T0, kind="EVALUATOR", is_evaluation=1),
            _span(
                sem,
                "sem-eval-child",
                "sem-eval",
                EVAL_T0 + timedelta(seconds=1),
                parent="sem-eval-scorer",
            ),
        ],
    )

    # Error types, in a tenant of their own so no other case's counts move. Two types
    # with different counts, and an OK span whose empty type must stay out of an
    # ERROR-only breakdown.
    _insert(admin, "traces", [_trace(PROJECT_ERR, "err-t0", T0)])
    _insert(
        admin,
        "spans",
        [
            _span(PROJECT_ERR, "err-s0", "err-t0", T0),
            *[
                _span(
                    PROJECT_ERR,
                    f"err-s{i}",
                    "err-t0",
                    T0 + timedelta(seconds=i),
                    parent="err-s0",
                    status="ERROR",
                    error_type=error_type,
                )
                for i, error_type in enumerate(("TimeoutError", "TimeoutError", "KeyError"), 1)
            ],
        ],
    )

    # Enough rows to exceed the profile's result-row cap.
    admin.command(
        f"INSERT INTO spans (span_id, trace_id, project_id, span_start_time, name, span_kind, usage_details) "
        f"SELECT concat('cap-s', toString(number)), 'cap-t0', '{PROJECT_CAP}', "
        f"toDateTime64('2026-09-02 00:00:00', 3), 'n', 'CHAIN', map() "
        f"FROM numbers({PROFILE_MAX_RESULT_ROWS + 50})"
    )
    # Wide traces: three projects in one insert, twenty seconds apart, all in March 2026 so no
    # other case shares their partition. One insert of this size already spans several
    # granules, so nothing needs merging.
    admin.command(
        "INSERT INTO traces (trace_id, project_id, trace_start_time, name) "
        f"SELECT concat('wide-t', toString(number)), "
        f"['{PROJECTS_WIDE[0]}', '{PROJECTS_WIDE[1]}', '{PROJECTS_WIDE[2]}'][number % 3 + 1], "
        "toDateTime64('2026-03-01 00:00:00', 3) + toIntervalSecond(number * 20), 'n' "
        f"FROM numbers({WIDE_TRACES_PER_PROJECT * len(PROJECTS_WIDE)})"
    )
    # The separator case: a project id containing ':' beside the project id it starts with.
    for project in (PROJECT_SEP, PROJECT_SEP_PREFIX):
        trace_id = f"{project}-t0"
        _insert(admin, "traces", [_trace(project, trace_id, T0)])
        span_rows = [_span(project, f"{trace_id}-s{j}", trace_id, T0) for j in range(2)]
        _insert(admin, "spans", span_rows)
        traces[project] = {trace_id}
        spans[project] = {r["span_id"] for r in span_rows}
    return Seeded(spans=spans, traces=traces)


def _drop_everything(root: Client) -> None:
    """Remove the test database and the two server-wide accounts.

    Accounts and the settings profile outlive the database, and grants are recorded by
    name, so leaving them behind hands the next run a read-only account carrying more
    access than the bootstrap script gives it. Each statement is independent: a run that
    failed partway through has only some of these to remove, and one that is already
    gone must not stop the rest.
    """
    for statement in (
        f"DROP DATABASE IF EXISTS {DATABASE}",
        "DROP USER IF EXISTS sql_gateway_ro, sql_gateway_writer",
        "DROP SETTINGS PROFILE IF EXISTS sql_readonly_profile",
    ):
        try:
            root.command(statement)
        except Exception:
            pass


@pytest.fixture(scope="session")
def gateway() -> Iterator[Gateway]:
    if not HOST:
        if REQUIRED:
            pytest.fail("SQL_GATEWAY_IT_REQUIRED is set but SQL_GATEWAY_IT_CLICKHOUSE_HOST is not")
        pytest.skip("SQL_GATEWAY_IT_CLICKHOUSE_HOST is not set")

    root = _connect(ADMIN_USER, ADMIN_PASSWORD)
    # Accounts are dropped as well as the database. Grants are recorded by name and outlive
    # the objects they name, so a grant left by an earlier run would silently hand this run
    # a read-only account with more access than the bootstrap script gives it.
    # The database goes first, since its views name the writer as their DEFINER.
    root.command(f"DROP DATABASE IF EXISTS {DATABASE}")
    root.command("DROP USER IF EXISTS sql_gateway_ro, sql_gateway_writer")
    root.command("DROP SETTINGS PROFILE IF EXISTS sql_readonly_profile")
    root.command(f"CREATE DATABASE {DATABASE}")
    admin = None
    try:
        admin = _connect(ADMIN_USER, ADMIN_PASSWORD, DATABASE)

        # Accounts first, exactly as clickhouse-init does: migration 012 names the writer as
        # the views' DEFINER, and grants are name-based so they precede the objects.
        # Every bootstrap script, in the order clickhouse-init runs them. The read-only account
        # lives in sql_gateway_users.sql or in its own sql_gateway_readonly.sql depending on the
        # revision, so the files are read if present and the account is then required to exist,
        # rather than this fixture hardcoding where it is defined.
        # The read-only account's password: a random token, never a human password.
        ro_token = secrets.token_hex(16)
        writer_hash = hashlib.sha256(secrets.token_bytes(32)).hexdigest()
        # SHA-256 is not a choice here: ClickHouse's IDENTIFIED WITH sha256_hash
        # accepts exactly this digest, so a password-hashing KDF cannot be used.
        ro_hash = hashlib.sha256(ro_token.encode()).hexdigest()

        def run_bootstrap() -> None:
            for name in ("sql_gateway_users.sql", "sql_gateway_readonly.sql"):
                path = BOOTSTRAP / name
                if not path.exists():
                    continue
                script = (
                    path.read_text()
                    .replace("__WRITER_HASH__", writer_hash)
                    .replace("__RO_HASH__", ro_hash)
                    .replace("__DB__", DATABASE)
                )
                for statement in _statements(script):
                    admin.command(statement)

        run_bootstrap()
        provisioned = {row[0] for row in root.query("SELECT name FROM system.users").result_rows}
        assert {"sql_gateway_writer", "sql_gateway_ro"} <= provisioned, (
            f"the bootstrap SQL did not create both gateway accounts: {sorted(provisioned)}"
        )

        for migration in sorted(MIGRATIONS.glob("[0-9]*.sql")):
            for statement in _statements(migration.read_text()):
                admin.command(statement)

        seeded = _seed(admin)
        ro = ClickHouseClient(_connect("sql_gateway_ro", ro_token, DATABASE))
    except Exception:
        # Setup leaves a database, two server-wide accounts and a settings profile
        # behind if it stops partway. The next run drops them first, but a developer
        # reading the server in between should not find this fixture's leftovers, and
        # a shared server should not accumulate them.
        if admin is not None:
            admin.close()
        _drop_everything(root)
        root.close()
        raise

    try:
        yield Gateway(admin=admin, ro=ro, seeded=seeded, rerun_bootstrap=run_bootstrap)
    finally:
        ro.close()
        _drop_everything(root)
        admin.close()
        root.close()
