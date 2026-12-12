"""ClickHouse client using clickhouse-connect."""

import logging
from calendar import monthrange
from collections import defaultdict
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime, timedelta
from itertools import islice
from typing import Any, cast

import clickhouse_connect
from clickhouse_connect.driver.client import Client
from clickhouse_connect.driver.query import QueryResult

from shared.config import settings

logger = logging.getLogger(__name__)

_PARTITION_LIMIT_SETTING = "max_partitions_per_insert_block"
_SECONDS_PER_DAY = 86_400
_PARTITION_LOOKUP_SIZE = 4096
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


def _clickhouse_epoch_second(value: datetime | str | int) -> int:
    # Match the DateTime64(3) encoder, including naive datetimes in the client
    # timezone and integer values supplied as epoch milliseconds.
    if isinstance(value, int):
        return value // 1000
    if isinstance(value, str):
        value = datetime.fromisoformat(value)
    return int(value.timestamp())


def _combine_partitions(
    partitions: Iterable[list[list[Any]]], limit: int
) -> Iterator[list[list[Any]]]:
    groups = iter(partitions)
    while batch := list(islice(groups, limit)):
        yield batch[0] if len(batch) == 1 else [row for partition in batch for row in partition]


class ClickHouseClient:
    """ClickHouse client wrapper for trace data operations."""

    def __init__(self, client: Client, default_settings: dict[str, Any] | None = None):
        self._client = client
        # Applied to every query this wrapper issues, unless the caller overrides the
        # same key. Empty for normal clients; used by the SQL gateway's self-host
        # fallback to carry the resource caps that the read-only user would otherwise
        # get from its CONST settings profile.
        self._default_settings = default_settings or {}

    def with_default_settings(self, default_settings: dict[str, Any]) -> "ClickHouseClient":
        """A view of this client that applies ``default_settings`` to every query.

        Shares the underlying connection rather than opening a second one, so the
        caps travel with the handle without giving the SQL gateway its own pool or
        imposing them on the shared client every other caller uses.
        """
        return ClickHouseClient(self._client, default_settings)

    @classmethod
    def from_settings(cls) -> "ClickHouseClient":
        """Create client from centralized settings (full-privilege user)."""
        ch = settings.clickhouse
        return cls._build(ch.user, ch.password)

    @classmethod
    def readonly_from_settings(cls) -> "ClickHouseClient":
        """Create a client authenticated as the read-only SQL gateway user.

        Raises unless both ``CLICKHOUSE_RO_USER`` and ``CLICKHOUSE_RO_PASSWORD`` are set.
        Callers wanting the cloud-fatal / self-host-fallback behavior must use
        ``get_readonly_clickhouse_client`` instead.
        """
        ch = settings.clickhouse
        if not _readonly_configured():
            raise RuntimeError(
                "readonly_from_settings() requires CLICKHOUSE_RO_USER and CLICKHOUSE_RO_PASSWORD "
                "to be set; use get_readonly_clickhouse_client() for the configured fallback "
                "behavior."
            )
        return cls._build(ch.ro_user, ch.ro_password)

    @classmethod
    def _build(cls, username: str, password: str) -> "ClickHouseClient":
        ch = settings.clickhouse
        client = clickhouse_connect.get_client(
            host=ch.host,
            port=ch.port,
            username=username,
            password=password,
            database=ch.database,
            # Disable the sticky server-side session so this shared singleton client
            # can serve concurrent queries (the two-phase trace view fans out a
            # skeleton + many per-span /io requests at once). Otherwise clickhouse-
            # connect raises "concurrent queries within the same session". Our usage
            # is stateless reads/inserts/DDL — no temp tables or session SETs — so
            # this is a no-op semantically — just the standard sessionless, pooled
            # shared-client pattern used by mature ClickHouse-backed services.
            autogenerate_session_id=False,
        )
        return cls(client)

    def insert_traces_batch(self, traces: list[dict[str, Any]]) -> None:
        """Insert multiple trace records.

        Args:
            traces (list[dict[str, Any]]): Trace records; an optional
                "source" field distinguishes detector self-traces from
                customer traffic and defaults to "user". An optional
                "ch_update_time" field sets the record's ReplacingMergeTree
                version; it defaults to the insert time.
        """
        if not traces:
            return

        now = datetime.now(UTC)
        rows = []
        for t in traces:
            rows.append(
                [
                    t["trace_id"],
                    t["project_id"],
                    t["trace_start_time"],
                    t["name"],
                    t.get("source", "user"),
                    t.get("user_id"),
                    t.get("session_id"),
                    t.get("git_ref"),
                    t.get("git_repo"),
                    t.get("input"),
                    t.get("output"),
                    t.get("metadata"),
                    now,  # ch_create_time
                    t.get("ch_update_time") or now,  # ch_update_time
                    t.get("environment"),
                    1 if t.get("is_evaluation") else 0,
                ]
            )

        self._insert_monthly_batch(
            "traces",
            rows,
            column_names=[
                "trace_id",
                "project_id",
                "trace_start_time",
                "name",
                "source",
                "user_id",
                "session_id",
                "git_ref",
                "git_repo",
                "input",
                "output",
                "metadata",
                "ch_create_time",
                "ch_update_time",
                "environment",
                "is_evaluation",
            ],
            start_column="trace_start_time",
        )

    def insert_signal_assignments(self, rows: list[dict[str, Any]]) -> None:
        """Insert signal assignment rows (the query copy of Postgres signal_hits).

        Args:
            rows (list[dict[str, Any]]): One dict per hit with project_id,
                detector_id, run_id, trace_id, signal_id, embedding (list of
                floats, empty when the hit has none), score and
                criteria_version (either may be None), and assigned_at (an
                aware datetime).
        """
        if not rows:
            return
        columns = [
            "project_id",
            "detector_id",
            "run_id",
            "trace_id",
            "signal_id",
            "embedding",
            "score",
            "criteria_version",
            "assigned_at",
        ]
        self._client.insert(
            "signal_assignments",
            [[r[c] for c in columns] for r in rows],
            column_names=columns,
        )

    def delete_given_up_signal_assignments(self, project_id: str, run_ids: list[str]) -> None:
        """Delete the give-up rows (empty ``signal_id``) of these runs, so the
        signal assignment worker reads the hits as waiting again.

        Args:
            project_id (str): Project of the runs.
            run_ids (list[str]): Runs whose give-up rows are deleted; rows that
                place a hit in a signal are never touched.
        """
        if not run_ids:
            return
        self._client.command(
            """
            DELETE FROM signal_assignments
            WHERE project_id = {project_id:String}
              AND signal_id = ''
              AND run_id IN {run_ids:Array(String)}
            """,
            parameters={"project_id": project_id, "run_ids": run_ids},
            # Wait until the rows are gone on every replica before returning,
            # so a hit is waiting again by the time the sweeper reads it.
            settings={"lightweight_deletes_sync": 2},
        )

    def insert_spans_batch(self, spans: list[dict[str, Any]]) -> None:
        """Insert multiple span records.

        Args:
            spans (list[dict[str, Any]]): Span records; an optional
                "source" field distinguishes detector self-traces from
                customer traffic and defaults to "user". An optional
                "ch_update_time" field sets the record's ReplacingMergeTree
                version; it defaults to the insert time.
        """
        if not spans:
            return

        now = datetime.now(UTC)
        rows = []
        for s in spans:
            rows.append(
                [
                    s["span_id"],
                    s["trace_id"],
                    s.get("parent_span_id"),
                    s["project_id"],
                    s["span_start_time"],
                    s.get("span_end_time"),
                    s["name"],
                    s["span_kind"],
                    s.get("source", "user"),
                    s.get("status", "OK"),
                    s.get("status_message"),
                    s.get("error_type", ""),
                    s.get("model_name"),
                    s.get("cost"),
                    s.get("input_tokens"),
                    s.get("output_tokens"),
                    s.get("total_tokens"),
                    s.get("usage_details") or {},
                    s.get("input"),
                    s.get("output"),
                    s.get("metadata"),
                    s.get("git_source_file"),
                    s.get("git_source_line"),
                    s.get("git_source_function"),
                    now,  # ch_create_time
                    s.get("ch_update_time") or now,  # ch_update_time
                    s.get("environment"),
                    1 if s.get("is_evaluation") else 0,
                ]
            )

        self._insert_monthly_batch(
            "spans",
            rows,
            column_names=[
                "span_id",
                "trace_id",
                "parent_span_id",
                "project_id",
                "span_start_time",
                "span_end_time",
                "name",
                "span_kind",
                "source",
                "status",
                "status_message",
                "error_type",
                "model_name",
                "cost",
                "input_tokens",
                "output_tokens",
                "total_tokens",
                "usage_details",
                "input",
                "output",
                "metadata",
                "git_source_file",
                "git_source_line",
                "git_source_function",
                "ch_create_time",
                "ch_update_time",
                "environment",
                "is_evaluation",
            ],
            start_column="span_start_time",
        )

    def _insert_monthly_batch(
        self, table: str, rows: list[list[Any]], column_names: list[str], *, start_column: str
    ) -> None:
        if len(rows) > 1 and _PARTITION_LIMIT_SETTING in self._client.server_settings:
            chunks = self._partition_insert_rows(table, rows, column_names, start_column)
            if chunks is not None:
                context = self._client.create_insert_context(table, column_names=column_names)
                for chunk in chunks:
                    self._client.insert(data=chunk, context=context)
                return
        self._client.insert(table, rows, column_names=column_names)

    def _partition_insert_rows(
        self, table: str, rows: list[list[Any]], column_names: list[str], start_column: str
    ) -> Iterator[list[list[Any]]] | None:
        time_index = column_names.index(start_column)
        first = _EPOCH + timedelta(seconds=_clickhouse_epoch_second(rows[0][time_index]))
        month_start = (first.date().replace(day=1) - _EPOCH.date()).days * _SECONDS_PER_DAY
        month_days = monthrange(first.year, first.month)[1]
        # Away from either UTC month boundary, no server zone can move a row
        # into another month. Normal batches need neither a query nor a copy.
        lo = month_start + _SECONDS_PER_DAY
        hi = month_start + (month_days - 1) * _SECONDS_PER_DAY
        if all(lo <= _clickhouse_epoch_second(row[time_index]) < hi for row in rows):
            return None

        # The server can change a user profile after the connection was made.
        limit_query = f"SELECT getSetting('{_PARTITION_LIMIT_SETTING}')"
        limit = int(cast(int | str, self._client.command(limit_query)))
        if limit == 0 or len(rows) <= limit:
            return None

        seconds = {_clickhouse_epoch_second(row[time_index]) for row in rows}
        if len(seconds) <= limit:
            return None
        seconds_iter = iter(seconds)
        months: dict[int, int] = {}
        # A timestamp column can carry a timezone different from the server's.
        # Ask ClickHouse for its type's zone without reading rows from the table.
        partition_zone = self._client.query(
            "SELECT timezoneOf(any({column:Identifier})) FROM {table:Identifier} WHERE 0",
            parameters={"column": start_column, "table": table},
        ).first_row[0]
        # Bounded arrays stay small enough to inline in the SQL body.
        while batch := list(islice(seconds_iter, _PARTITION_LOOKUP_SIZE)):
            result = self._client.query(
                "SELECT ts, toYYYYMM(fromUnixTimestamp64Milli(toInt64(ts) * 1000, %(zone)s))"
                " FROM (SELECT arrayJoin(%(seconds)s) AS ts)",
                parameters={"seconds": batch, "zone": partition_zone},
            )
            months.update(result.result_rows)
        if len(set(months.values())) <= limit:
            return None

        by_month: dict[int, list[list[Any]]] = defaultdict(list)
        for row in rows:
            by_month[months[_clickhouse_epoch_second(row[time_index])]].append(row)
        return _combine_partitions(by_month.values(), limit)

    def query(
        self,
        query: str,
        parameters: dict[str, Any] | None = None,
        settings: dict[str, Any] | None = None,
    ) -> QueryResult:
        """Execute a query and return the result.

        ``parameters`` and ``settings`` are different channels: parameters
        bind *data* into the SQL's placeholders, settings tell the ClickHouse
        server *how* it may execute this one query.

        Args:
            query (str): SQL text, optionally with ``{name:Type}`` server-side
                parameter bindings.
            parameters (dict[str, Any] | None): Values for the server-side
                bindings.
            settings (dict[str, Any] | None): Per-query ClickHouse execution
                settings, equivalent to a trailing ``SETTINGS ...`` clause on
                the SQL (e.g. ``{"max_execution_time": 10}`` makes the server
                abort this query once ~10s elapse — checked at data-processing
                checkpoints, not a hard wall-clock kill — with a
                TIMEOUT_EXCEEDED error, which surfaces here as a raised
                exception). Scoped to the single query: other queries, the
                session, and the server config are unaffected. ``None`` means
                server/session defaults. Note a ``readonly = 1`` user cannot
                apply per-query settings at all: the server rejects the query
                rather than ignoring the setting, so the SQL gateway's
                read-only caps come from its settings profile instead.

        Returns:
            QueryResult: The clickhouse-connect query result.
        """
        # Defaults are applied LAST so they win. They are caps, not preferences: the
        # self-host fallback sets them precisely because no settings profile is enforcing
        # them server-side, and a caller that could override one could raise it or pass 0,
        # which ClickHouse reads as unlimited. A caller wanting a stricter limit should
        # lower the configured cap rather than pass a per-query override.
        merged = {**(settings or {}), **self._default_settings}
        return self._client.query(query, parameters=parameters, settings=merged or None)

    def command(self, sql: str, parameters: dict[str, Any] | None = None) -> None:
        """Run a statement that returns no rows, such as ``ALTER TABLE ... DELETE``.

        Args:
            sql (str): SQL text, optionally with ``{name:Type}`` server-side
                parameter bindings.
            parameters (dict[str, Any] | None): Values for the server-side
                bindings.
        """
        self._client.command(sql, parameters=parameters)

    def close(self) -> None:
        """Close the client connection."""
        self._client.close()


# Singleton instances
_client: ClickHouseClient | None = None
_ro_client: ClickHouseClient | None = None


def get_clickhouse_client() -> ClickHouseClient:
    """Get or create the singleton ClickHouse client (full-privilege user)."""
    global _client
    if _client is None:
        _client = ClickHouseClient.from_settings()
    return _client


def _readonly_configured() -> bool:
    """Whether the read-only gateway identity is usable, which needs both halves.

    The user alone is not enough. Compose defaults ``CLICKHOUSE_RO_USER`` to the account
    name so that setting only the password turns the gateway on, and it provisions that
    account only when the password is set. A user with no password is therefore an account
    that does not exist, and logging in as it would fail every gateway query with an
    authentication error instead of the explicit refusal or fallback below.
    """
    ch = settings.clickhouse
    return bool(ch.ro_user and ch.ro_password)


def get_readonly_clickhouse_client() -> ClickHouseClient:
    """Get or create the singleton read-only ClickHouse client for the SQL gateway.

    Uses the dedicated read-only user (``CLICKHOUSE_RO_USER`` / ``CLICKHOUSE_RO_PASSWORD``)
    when configured. When it is NOT configured:

    * **Cloud mode** (billing enabled, ``ENABLE_BILLING`` != ``"false"``): fail fast —
      we refuse to run user SQL through a privileged client in a multi-tenant deployment.
    * **Self-host / dev** (``ENABLE_BILLING=false``): fall back to the default client and
      log a loud warning.

    Tenant isolation still depends on the application binding the authenticated
    project_id into the view call; DB grants do not enforce the tenant choice.
    """
    global _ro_client
    if _ro_client is not None:
        return _ro_client

    if _readonly_configured():
        _ro_client = ClickHouseClient.readonly_from_settings()
        return _ro_client

    # No read-only user configured. Lazy import avoids coupling this module to the
    # enterprise license gate at import time.
    from ee.license import is_billing_enabled

    if is_billing_enabled():
        raise RuntimeError(
            "CLICKHOUSE_RO_USER and CLICKHOUSE_RO_PASSWORD are required in cloud mode "
            "(ENABLE_BILLING != 'false') for the public SQL gateway, but they are not both set. "
            "Refusing to execute user SQL through a privileged ClickHouse client."
        )

    logger.warning(
        "SQL gateway FALLBACK: CLICKHOUSE_RO_USER / CLICKHOUSE_RO_PASSWORD are not both set; "
        "using the default (privileged) "
        "ClickHouse client. This is acceptable for local/dev/self-host only; cloud deployments "
        "MUST set both CLICKHOUSE_RO_USER and CLICKHOUSE_RO_PASSWORD."
    )
    # The caps normally come from the read-only user's CONST settings profile. Without
    # that user there is no profile, so without this the fallback runs user SQL with no
    # execution-time, result-row, result-byte or memory limit at all. A privileged client
    # is the one kind that CAN take them per query -- readonly = 1 is what forbids it.
    ch = settings.clickhouse
    _ro_client = get_clickhouse_client().with_default_settings(
        {
            "max_execution_time": ch.sql_max_execution_time,
            "max_result_rows": ch.sql_max_result_rows,
            "max_result_bytes": ch.sql_max_result_bytes,
            "max_memory_usage": ch.sql_max_memory_usage,
        }
    )
    return _ro_client
