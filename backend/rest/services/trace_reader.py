"""Service for reading traces from ClickHouse."""

import math
import threading
import time
from datetime import UTC, datetime, timedelta
from typing import Literal

from db.clickhouse import get_clickhouse_client
from db.clickhouse.query_settings import READ_QUERY_SETTINGS
from rest.services.alert_window import ALERT_SPAN_WINDOW, MAX_ALERT_SPAN_LOOKBACK
from rest.services.filters.translate import (
    Predicate,
    build_conditions,
    completed_span_trace_ids,
)
from rest.sql_utils import escape_ilike, to_utc_naive
from shared.enums import EVALUATION_SPAN_KINDS
from shared.secret_redaction import METADATA_WITHHELD_KEY
from shared.span_attributes import (
    SPAN_IDS_PATH,
    SPAN_PATH,
    SPAN_TREE_ATTRIBUTES,
)
from worker.tokens.buckets import TokenBuckets, reconcile_cache_write_1h
from worker.tokens.pricing import (
    SERVICE_TIER_METADATA_KEY,
    cost_breakdown_from_buckets,
    get_model_price,
    normalize_service_tier,
)

# Lookback for the trace-detail spans query lower bound:
# span_start_time >= trace_start_time - this value.
# This gives room for clock skew and small differences between the stored
# trace_start_time and the true earliest span start time. Increase it if spans
# can validly start before the stored trace_start_time. Since spans are split by
# month with toYYYYMM(span_start_time), values under about a month usually skip
# the same old monthly partitions.
TRACE_SPAN_LOOKBACK_HOURS = 1

# Default lookback for a span scan that arrives with no lower time bound (the filtered
# trace list AND the categorical distinct-values dropdown). Those scan spans, so an
# unbounded window is a full-project span scan — the OOM-prone class. The dashboard
# always sends at least its default window, so this only bounds direct API callers and
# open-ended custom ranges. Matches the UI's own default preset ("Last 24 hours").
DEFAULT_SPAN_SCAN_LOOKBACK_HOURS = 24

# How far before a window's start the evaluation exclusion looks for flagged rows (see
# _evaluation_trace_ids). Must exceed the longest evaluation case: a case still running
# this long after its first flagged row can leak its in-window rows at the leading edge.
EVALUATION_EXCLUSION_PADDING_HOURS = 24

# Markers stored in spans.source / traces.source. Customer traffic carries 'user' (the
# column's DEFAULT); internal telemetry carries a marker of its own.
USER_SOURCE = "user"
DETECTOR_SOURCE = "detector"
AGENT_SOURCE = "agent"
# Sources a caller may opt into by name. Anything else resolves to customer traffic.
INTERNAL_SOURCES = frozenset({DETECTOR_SOURCE, AGENT_SOURCE})

# Distinct-value dropdown scan: cap the returned options, and briefly cache each
# (column, window) so repeatedly opening the same filter does not re-scan spans.
DISTINCT_VALUES_LIMIT = 100
DISTINCT_VALUES_CACHE_MAX = 256
DISTINCT_VALUES_CACHE_TTL_SECONDS = 30


def customer_traffic_only(alias: str = "") -> str:
    """WHERE condition restricting a spans/traces scan to customer traffic.

    Single definition of the rule: every customer-facing read that scans spans or traces
    calls this rather than spelling the comparison out, so a new surface can't quietly
    ship without it.

    Asserts ``source = 'user'`` rather than the negated comparison against the
    detector marker deliberately. That inequality is fail-open — a second internal
    marker (an RCA or assistant self-trace, say) would pass it and leak into customer
    lists, sessions and dropdowns until every call site was revisited. Naming the one
    value that IS customer traffic excludes any future internal marker the day it is
    introduced.

    Args:
        alias (str): Table alias qualifying the column (e.g. ``"t"``), or ``""`` when the
            scan is unaliased.

    Returns:
        str: A WHERE-clause condition.
    """
    column = f"{alias}.source" if alias else "source"
    return f"{column} = '{USER_SOURCE}'"


def _padded_window(time_column: str, start_param: str | None, end_param: str | None) -> str:
    """``time_column`` bounds for one half of ``_evaluation_trace_ids``.

    The start is padded back (see ``EVALUATION_EXCLUSION_PADDING_HOURS``); the end is
    unpadded and inclusive (see ``_evaluation_trace_ids``).

    Args:
        time_column (str): The scanned table's own start column.
        start_param (str | None): Name of the window-start parameter, or ``None``.
        end_param (str | None): Name of the window-end parameter, or ``None``.

    Returns:
        str: One ``" AND ..."`` term per given side, or ``""`` when neither is given.
    """
    pad = f"INTERVAL {EVALUATION_EXCLUSION_PADDING_HOURS} HOUR"
    bounds = ""
    if start_param is not None:
        bounds += f" AND {time_column} >= {{{start_param}:DateTime64(3)}} - {pad}"
    if end_param is not None:
        bounds += f" AND {time_column} <= {{{end_param}:DateTime64(3)}}"
    return bounds


def _evaluation_trace_ids(
    start_param: str | None, end_param: str | None, *, target_trace: bool = False
) -> str:
    """Sub-select of every offline-evaluation ``trace_id`` in a project, around a window.

    The one definition of "which traces are evaluations", shared by every read-path
    exclusion below. KEYED ON ``is_evaluation``, deliberately not on ``environment``.
    ``environment`` is the customer's own deployment tag — free text passed straight
    through from ``TRACEROOT_ENVIRONMENT`` — so overloading it as the evaluation marker
    would make a team that names a pre-prod stack "evaluation" lose its entire trace list.
    ``is_evaluation`` is set by ingest only for spans the SDK's eval engine stamped, so a
    customer's own span kind cannot collide with it. It is ``UInt8 DEFAULT 0``, never NULL.

    A trace_id SET, never a predicate on a deduped row: ingest makes the flag monotonic
    only within a batch, so a later batch carrying only non-eval-kind spans rewrites the
    trace row with ``is_evaluation = 0`` and a newer ``ch_update_time``. Membership hides
    the trace whatever order the writes arrived in.

    Built from BOTH tables when there is a window start or a specific trace ID, like the SQL
    gateway's ``VIEW_EVALUATION_EXCLUSION`` (see ``rest.services.sql.schema`` for the full
    argument). A ``traces``-only set loses a trace two ordinary ways: a background merge
    keeps only the newer, unflagged ``traces`` row of a same-day pair and physically
    deletes the flagged one; and a batch
    with no root span for an existing trace drops its trace record while still inserting
    its spans, so the flagged rows never reach ``traces`` at all. Span rows never collapse
    into each other (``span_id`` is in the sort key) and a span's flag comes from its own
    kind, so the flagged span row survives both.

    Each half is bounded to the window, its start moved back by
    ``EVALUATION_EXCLUSION_PADDING_HOURS``, so it prunes to the window's partitions. The
    leading padding keeps the set complete at the window's start: an in-window row of an
    evaluation trace can belong to a case whose flagged rows started before the window.
    No trailing padding is needed: every row of an evaluation trace sits under an
    EVALUATION or TASK span that starts no later than it does, and a ``traces`` row
    starts at its batch's earliest span, so the flagged row of any trace with an
    in-window row starts at or before that row. The end bound is inclusive so the set
    covers the outer window whatever its own end operator; widening the set can only
    drop rows the outer window already does. A ``traces`` side with no parameter is
    unbounded, as the outer scan is.

    The spans half matches on ``span_kind`` rather than ``is_evaluation``: ingest sets
    the span flag from exactly these kinds, but only ``span_kind`` is carried by the
    ``spans_no_io_by_start_time`` projection, so a windowed spans half prunes through
    the projection instead of reading every granule of the window's months from the
    trace_id-ordered base table.

    The ``spans`` half needs a window start or a bound trace ID. With neither it would
    read the project's whole span history on every request, since an upper bound alone
    prunes no partition below it. An open-ended project-wide caller gets just the
    ``traces`` half. This reads all history only on plans with unlimited retention or over
    internal-secret traffic. Every list router clamps a missing ``start_after`` to the plan's retention
    cutoff (``rest.retention``), the filter dropdowns default a lookback, and the widget
    and detector-chart windows are always bound. Accepted miss: such a read can show an
    evaluation trace whose flagged ``traces`` row was merged away or never written.

    Args:
        start_param (str | None): Name of the window-start parameter, or ``None``.
        end_param (str | None): Name of the window-end parameter, or ``None``.
        target_trace (bool): Restrict both tables to the bound ``trace_id``.
            This also makes the span check possible without a time window.

    Returns:
        str: A parenthesised ``SELECT trace_id ...`` sub-select, with the ``spans`` half
        joined by ``UNION DISTINCT`` when ``start_param`` is given or ``target_trace`` is true.
    """
    kinds = ", ".join(f"'{kind}'" for kind in sorted(EVALUATION_SPAN_KINDS))
    # Table names spelled out, never templated: test_source_consumers finds a scan by its
    # literal table name and judges it under the innermost `def` above it, so a templated
    # or nested-helper scan would slip past that audit.
    target = " AND trace_id = {trace_id:String}" if target_trace else ""
    sub_selects = [
        "SELECT trace_id FROM traces WHERE project_id = {project_id:String} AND is_evaluation = 1"
        + target
        + _padded_window("trace_start_time", start_param, end_param)
    ]
    if start_param is not None or target_trace:
        sub_selects.append(
            "SELECT trace_id FROM spans WHERE project_id = {project_id:String}"
            f" AND span_kind IN ({kinds})"
            + target
            + _padded_window("span_start_time", start_param, end_param)
        )
    return "(" + " UNION DISTINCT ".join(sub_selects) + ")"


def _evaluation_exclusion(params: dict) -> str:
    """SQL condition removing offline-evaluation traces from a ``traces AS t`` scan.

    See ``_evaluation_trace_ids`` for what counts as an evaluation trace and why the set
    reads both tables. Because the condition never reads the deduped row it is safe in a
    SHARED where-clause, so the page and count queries agree by construction rather than
    by both picking the same tie-break.

    Args:
        params (dict): Query parameters for this statement. Must already contain
            ``project_id``; ``start_after`` / ``end_before`` bound the sub-select when the
            caller set them, and only ``start_after`` admits its ``spans`` half.

    Returns:
        str: A condition for the ``traces AS t`` where-clause.
    """
    start = "start_after" if "start_after" in params else None
    end = "end_before" if "end_before" in params else None
    return f"t.trace_id NOT IN {_evaluation_trace_ids(start, end)}"


def windowed_evaluation_exclusion(start_param: str, end_param: str) -> str:
    """SQL condition removing offline-evaluation traces from a window-bounded scan.

    For static SQL whose window always arrives as named ``DateTime64(3)`` parameters (the
    widget base relations, which back dashboard tiles and metric alerts). Unqualified
    ``trace_id``: callers place this in a scan whose only ``trace_id`` is the scanned
    table's own. See ``_evaluation_trace_ids`` for the set itself.

    Args:
        start_param (str): Name of the window-start parameter (inclusive).
        end_param (str): Name of the window-end parameter (exclusive).

    Returns:
        str: A WHERE-clause condition.
    """
    return f"trace_id NOT IN {_evaluation_trace_ids(start_param, end_param)}"


def _floor_minute(dt: datetime | None) -> datetime | None:
    """Truncate a datetime to the whole minute (for the distinct-values cache key)."""
    return dt.replace(second=0, microsecond=0) if dt is not None else None


def default_lookback_start(normalized_end: datetime | None) -> datetime:
    """Default lower bound for an otherwise-unbounded span scan.

    A fixed lookback before the window's end (``normalized_end``) — or before now when
    the window is open-ended — so the filtered list and the discovery scans share one
    symmetric default and neither ever scans spans all-time. Public for the discovery
    module, which defaults its own window to the same bound.

    Args:
        normalized_end (datetime | None): Naive-UTC upper bound of the active window,
            or ``None`` for an open-ended window.

    Returns:
        datetime: Naive-UTC lower bound, ``lookback`` hours before the upper bound/now.
    """
    upper = normalized_end if normalized_end is not None else datetime.now(UTC).replace(tzinfo=None)
    return upper - timedelta(hours=DEFAULT_SPAN_SCAN_LOOKBACK_HOURS)


# The tier the spans query reports when a span's stored metadata cannot show its tier:
# metadata that is not a JSON object (free text, a list, a number), which ingest
# stores as sent, or the object ingest stores in place of metadata whose redaction
# failed. Missing metadata, or any other object without a tier, means Standard: ingest
# records a Fast or Flex tier in it.
TIER_NOT_RECORDABLE = "unknown"


def _breakdown_that_adds_up(
    prices: dict | None, buckets: TokenBuckets, cost: float, tier: str | None
) -> dict[str, float] | None:
    """The breakdown on ``tier`` that sums to ``cost``: the long card first, then the
    short card, which spans summing several calls are stored on. None if neither."""
    for long_context in (True, False):
        details = (
            cost_breakdown_from_buckets(
                prices, buckets, long_context=long_context, service_tier=tier
            )
            or {}
        )
        # `cost` is Decimal64(9), so storage rounding stays far below this, while a
        # caller-reported cost or a since-changed list price differs by much more.
        if math.isclose(sum(details.values()), cost, abs_tol=1e-8):
            return details
    return None


def _same_split(a: dict[str, float], b: dict[str, float]) -> bool:
    return a.keys() == b.keys() and all(math.isclose(a[k], b[k], abs_tol=1e-9) for k in a)


def span_cost_details(
    model_name: str | None,
    input_tokens: int | None,
    output_tokens: int | None,
    usage_details: dict[str, int],
    cost: float | None,
    service_tier: str | None = None,
) -> dict[str, float]:
    """Per-category dollar breakdown for a stored span.

    Rebuilds the disjoint token buckets from the stored GROSS input_tokens and the
    cache counts in usage_details, then prices each bucket with the model's current
    rates, on the service tier ingest recorded in the span's metadata, or Standard
    when none was recorded. When the metadata could not hold a tier
    (``TIER_NOT_RECORDABLE``), Standard, Fast and Flex are each tried, and the
    breakdown is shown only if every one that adds up splits the cost the same way.
    Display-only: returned only when the values sum to the span's stored `cost`, so a
    caller-reported cost or a since-changed rate yields {}. Returns {} when the model
    has no known prices or the span has no cost.
    """
    if not model_name or cost is None:
        return {}
    cache_read = int(usage_details.get("cache_read_tokens", 0) or 0)
    cache_write = int(usage_details.get("cache_write_tokens", 0) or 0)
    # Optional 1-hour cache-write portion (absent for spans with no 1-hour writes and
    # for any emitter that doesn't report it). Reconciled against the write total with
    # the same rule used at ingest, so a stored breakdown can't over-count.
    cache_write_1h = reconcile_cache_write_1h(
        cache_write,
        int(usage_details.get("cache_write_1h_tokens", 0) or 0),
    )
    buckets = TokenBuckets(
        input_uncached=max((input_tokens or 0) - cache_read - cache_write, 0),
        output=output_tokens or 0,
        cache_read=cache_read,
        cache_write=cache_write,
        cache_write_1h=cache_write_1h,
    )
    prices = get_model_price(model_name)
    if service_tier != TIER_NOT_RECORDABLE:
        # The recorded tier, or Standard (None) when none was recorded.
        tier = normalize_service_tier(service_tier)
        return _breakdown_that_adds_up(prices, buckets, cost, tier) or {}
    found = [
        details
        for tier in (None, "priority", "flex")
        if (details := _breakdown_that_adds_up(prices, buckets, cost, tier))
    ]
    # Two cards that add up to the same cost can still split it differently; then the
    # span's real split is unknown, so none is shown.
    if found and all(_same_split(found[0], details) for details in found[1:]):
        return found[0]
    return {}


def _extract_span_path_attr(attribute: str) -> str:
    """SQL that pulls one span-path attribute out of the stored metadata blob.

    `metadata` is Nullable(String); JSONExtract cannot return an Array from a
    Nullable argument, hence the ifNull. Missing keys, a NULL blob, malformed
    JSON and non-object JSON all yield an empty array.
    """
    # The name is interpolated into SQL, so it must come from the constants — the
    # same "never trust the caller" rule the filter translator applies.
    if attribute not in SPAN_TREE_ATTRIBUTES:
        raise ValueError(f"Not a known span-path attribute: {attribute!r}")
    return f"JSONExtract(ifNull(metadata, ''), '{attribute}', 'Array(String)')"


class TraceReaderService:
    """Read traces and spans from ClickHouse."""

    def __init__(self):
        self._client = get_clickhouse_client()
        # has_traces cache: project_id -> (expiry, result). True results use a
        # long TTL (1 hour); False results expire after 10s so the onboarding
        # poll doesn't scan all partitions every 3s. Bounded to 1024 entries.
        self._has_traces_cache: dict[str, tuple[float, bool]] = {}
        # Trace start time cache: (project, trace, customer_only) -> (expiry, datetime).
        # Only a root span's start time is cached; it is immutable once written, so
        # 1-hour TTL is safe. Bounded to 1024 entries. Changed only under its lock:
        # the image route and the live view read it from worker threads.
        self._trace_start_cache: dict[tuple[str, str, bool], tuple[float, datetime]] = {}
        self._trace_start_lock = threading.Lock()
        # Distinct-value dropdown cache: (table, project, column, floor(start), floor(end))
        # -> (expiry, rows). Short TTL; bounded to DISTINCT_VALUES_CACHE_MAX entries.
        self._distinct_cache: dict[tuple, tuple[float, list[dict]]] = {}

    def get_distinct_span_values(
        self,
        project_id: str,
        column: str,
        start_after: datetime | None = None,
        end_before: datetime | None = None,
    ) -> list[dict]:
        """Distinct values of a span column within the active window, by frequency.

        Powers the filter dropdown's categorical options (model, environment) and
        the widget builder's spans-view value dropdowns. Time-bounded and briefly
        cached so repeatedly opening the same filter does not re-scan spans.

        Args:
            project_id (str): Project that scopes the span scan (tenant isolation).
            column (str): A spans column name. MUST be a registry-resolved identifier,
                never raw user input — it is interpolated into the SQL because column
                names cannot be bound as query parameters.
            start_after (datetime | None): Lower bound on ``span_start_time``; prunes
                monthly partitions. ``None`` scans all time.
            end_before (datetime | None): Upper bound on ``span_start_time`` (exclusive),
                symmetric with the trace list's window so the dropdown never offers
                values from traces newer than the active window's end.

        Returns:
            list[dict]: ``[{"value": str, "count": int}]`` ordered by descending
            frequency, capped at ``DISTINCT_VALUES_LIMIT``.
        """
        return self._distinct_values(
            table="spans",
            time_column="span_start_time",
            dedup_keys="project_id, trace_id, span_id",
            project_id=project_id,
            column=column,
            start_after=start_after,
            end_before=end_before,
        )

    def get_distinct_trace_values(
        self,
        project_id: str,
        column: str,
        start_after: datetime | None = None,
        end_before: datetime | None = None,
    ) -> list[dict]:
        """Distinct values of a traces column within the active window, by frequency.

        The traces-table sibling of ``get_distinct_span_values`` — powers the widget
        builder's traces-view value dropdowns (trace name, user, session, environment).

        Args:
            project_id (str): Project that scopes the trace scan (tenant isolation).
            column (str): A traces column name. MUST be a registry-resolved identifier,
                never raw user input — it is interpolated into the SQL because column
                names cannot be bound as query parameters.
            start_after (datetime | None): Lower bound on ``trace_start_time``; prunes
                monthly partitions. ``None`` defaults a lookback (never all-time).
            end_before (datetime | None): Upper bound on ``trace_start_time``
                (exclusive), symmetric with the widget query window.

        Returns:
            list[dict]: ``[{"value": str, "count": int}]`` ordered by descending
            frequency, capped at ``DISTINCT_VALUES_LIMIT``.
        """
        return self._distinct_values(
            table="traces",
            time_column="trace_start_time",
            dedup_keys="project_id, trace_id",
            project_id=project_id,
            column=column,
            start_after=start_after,
            end_before=end_before,
        )

    def _distinct_values(
        self,
        table: str,
        time_column: str,
        dedup_keys: str,
        project_id: str,
        column: str,
        start_after: datetime | None,
        end_before: datetime | None,
    ) -> list[dict]:
        """Shared distinct-values scan: dedup, group, count, cache.

        Args:
            table (str): Source table (``spans`` or ``traces``) — a literal chosen by
                the public wrappers, never user input.
            time_column (str): The table's partition/time column the window bounds.
            dedup_keys (str): ``LIMIT 1 BY`` key list that identifies one logical row
                in the table's ReplacingMergeTree.
            project_id (str): Project that scopes the scan (tenant isolation).
            column (str): Registry-resolved column to enumerate (interpolated; column
                names cannot be bound as query parameters).
            start_after (datetime | None): Lower window bound on ``time_column``.
            end_before (datetime | None): Upper window bound on ``time_column``.

        Returns:
            list[dict]: ``[{"value": str, "count": int}]`` by descending frequency.
        """
        normalized_start = to_utc_naive(start_after) if start_after is not None else None
        normalized_end = to_utc_naive(end_before) if end_before is not None else None
        # Never scan unbounded (the OOM class the filtered list guards against): if no
        # lower bound was given, default one — symmetric with the filtered trace list. The UI
        # always sends a window; this bounds a direct API caller that omits one.
        if normalized_start is None:
            normalized_start = default_lookback_start(normalized_end)
        # Quantize the cache key to whole minutes so per-render jitter in the window
        # bounds (the UI recomputes "now - duration" every render) can't trivially
        # bypass the cache and force a fresh full-project GROUP BY on every open. The
        # 30s TTL already accepts this much staleness in the returned option list.
        cache_key = (
            table,
            project_id,
            column,
            _floor_minute(normalized_start),
            _floor_minute(normalized_end),
        )
        now = time.time()
        cached = self._distinct_cache.get(cache_key)
        if cached is not None and cached[0] > now:
            return cached[1]

        params: dict = {"project_id": project_id}
        # Detector self-traces carry their own model/environment/name values; excluding
        # them keeps internal telemetry out of the customer's filter dropdown options.
        inner_conditions = ["project_id = {project_id:String}", customer_traffic_only()]
        if normalized_start is not None:
            # Exact bound, no lookback back-off: this is a self-contained window scan with
            # no trace-level semi-join, so the boundary-drift false-negative reasoning that
            # SPAN_TIME_BOUND_LOOKBACK_HOURS guards against in the filtered list doesn't apply.
            inner_conditions.append(f"{time_column} >= {{start_after:DateTime64(3)}}")
            params["start_after"] = normalized_start
        if normalized_end is not None:
            inner_conditions.append(f"{time_column} < {{end_before:DateTime64(3)}}")
            params["end_before"] = normalized_end
        # Exclude evaluation traces, keyed on is_evaluation like every other read path —
        # otherwise eval-only values (models, environments, names) are offered as filter
        # options in the production trace explorer that then match nothing. The inner
        # scan is aliased `t` below so this `t.trace_id NOT IN (...)` predicate binds.
        inner_conditions.append(_evaluation_exclusion(params))
        inner_where = " AND ".join(inner_conditions)

        # Dedup ReplacingMergeTree rows to the latest version per logical row BEFORE
        # counting, so a since-updated row can't inflate a value's count or surface a stale
        # value. The column non-empty filter runs on the deduped (latest) value in the
        # outer query.
        query = f"""
            SELECT value, count() AS n
            FROM (
                SELECT {column} AS value
                FROM {table} AS t
                WHERE {inner_where}
                ORDER BY ch_update_time DESC
                LIMIT 1 BY {dedup_keys}
            )
            WHERE value IS NOT NULL AND value != ''
            GROUP BY value
            ORDER BY n DESC, value ASC
            LIMIT {DISTINCT_VALUES_LIMIT}
        """
        result = self._client.query(query, parameters=params)
        rows = [{"value": str(row[0]), "count": int(row[1])} for row in result.result_rows]
        # Bound the cache: drop expired entries, then evict oldest if still at capacity.
        self._distinct_cache = {k: v for k, v in self._distinct_cache.items() if v[0] > now}
        if len(self._distinct_cache) >= DISTINCT_VALUES_CACHE_MAX:
            self._distinct_cache.pop(next(iter(self._distinct_cache)))
        self._distinct_cache[cache_key] = (now + DISTINCT_VALUES_CACHE_TTL_SECONDS, rows)
        return rows

    _HAS_TRACES_CACHE_MAX = 1024

    def has_traces(self, project_id: str) -> bool:
        """Check if a project has ever ingested any customer spans (ignores retention).

        Scoped like the list: a project holding only internal self-traces must not
        report that traces exist while its trace list is empty.
        """
        now = time.monotonic()
        cached = self._has_traces_cache.get(project_id)
        if cached is not None:
            expiry, value = cached
            if now < expiry:
                return value

        result = self._client.query(
            "SELECT 1 FROM spans WHERE project_id = {project_id:String} "
            f"AND {customer_traffic_only()} LIMIT 1",
            parameters={"project_id": project_id},
        )
        found = len(result.result_rows) > 0
        ttl = 3600.0 if found else 10.0
        if len(self._has_traces_cache) >= self._HAS_TRACES_CACHE_MAX:
            self._has_traces_cache.pop(next(iter(self._has_traces_cache)))
        self._has_traces_cache[project_id] = (now + ttl, found)
        return found

    def first_trace_receive_time(self, project_id: str) -> datetime | None:
        """When the project's earliest stored customer span was received.

        ``ch_create_time`` is when the ingest worker wrote a span, so its minimum is
        when the project first received a trace, as far as stored spans go. Plan
        retention narrows reads and deletes nothing, so this ignores it; once spans
        are deleted, it is the oldest one left. Scoped like ``has_traces``.

        Args:
            project_id (str): Project whose customer spans to read.

        Returns:
            datetime | None: The receive time (naive UTC), or None when the project
                has no customer spans.
        """
        result = self._client.query(
            "SELECT minOrNull(ch_create_time) FROM spans "
            "WHERE project_id = {project_id:String} "
            f"AND {customer_traffic_only()}",
            parameters={"project_id": project_id},
        )
        row = result.result_rows[0] if result.result_rows else None
        return row[0] if row else None

    _TRACE_START_CACHE_MAX = 1024

    def get_trace_start_time(
        self, project_id: str, trace_id: str, *, customer_only: bool = False
    ) -> datetime | None:
        """Lightweight query: just the trace's root-span start time.

        A root's start time is immutable once written, so a found one is cached for
        1 hour. ``None`` (no root span yet) is never cached: the root may arrive
        later, and a cached ``None`` would keep hiding its start time from retention.
        Used by retention gating on by-id endpoints (span IO, live SSE, span
        attachments) without the cost of a full get_trace() skeleton fetch. With
        ``customer_only``, a root stored under an internal source never supplies the
        start, and the result is cached apart from the unscoped one.
        """
        cache_key = (project_id, trace_id, customer_only)
        now = time.monotonic()
        cached = self._trace_start_cache.get(cache_key)
        if cached is not None:
            expiry, value = cached
            if now < expiry:
                return value

        scope = f"AND {customer_traffic_only()}" if customer_only else ""
        result = self._client.query(
            f"""
            SELECT minOrNull(span_start_time)
            FROM (
                SELECT parent_span_id, span_start_time FROM spans
                WHERE project_id = {{project_id:String}}
                  AND trace_id   = {{trace_id:String}}
                  {scope}
                ORDER BY ch_update_time DESC
                LIMIT 1 BY span_id
            )
            WHERE isNull(parent_span_id)
            """,
            parameters={"project_id": project_id, "trace_id": trace_id},
        )
        rows = result.result_rows
        ts = rows[0][0] if rows else None
        if ts is None:
            return None
        # Two reads evicting at once would both choose the oldest entry, and the
        # second one's pop would fail.
        with self._trace_start_lock:
            cache = self._trace_start_cache
            if len(cache) >= self._TRACE_START_CACHE_MAX:
                cache.pop(next(iter(cache)))
            cache[cache_key] = (now + 3600.0, ts)
        return ts

    def get_trace_earliest_span_time(
        self, project_id: str, trace_id: str, *, customer_only: bool = False
    ) -> datetime | None:
        """The earliest start of any span in the trace, or ``None`` if it has none.

        Retention for a trace whose root span has not arrived: a root normally starts
        before its children, so this is the closest bound available, and it is the
        same for every span of the trace. Only each span's latest version counts, as
        in the other span readers, so an obsolete version that ClickHouse has not
        merged away yet never moves the start earlier. Scope it the way the caller
        reads the trace: with ``customer_only``, a span stored under an internal
        source never counts, and without it every span does, matching the unscoped
        root lookup in ``get_trace_start_time``. Never cached, because an earlier span
        can still arrive.
        """
        scope = f"AND {customer_traffic_only()}" if customer_only else ""
        result = self._client.query(
            f"""
            SELECT minOrNull(span_start_time)
            FROM (
                SELECT span_start_time FROM spans
                WHERE project_id = {{project_id:String}}
                  AND trace_id   = {{trace_id:String}}
                  {scope}
                ORDER BY ch_update_time DESC
                LIMIT 1 BY span_id
            )
            """,
            parameters={"project_id": project_id, "trace_id": trace_id},
        )
        rows = result.result_rows
        return rows[0][0] if rows else None

    def get_label_target_start_time(
        self, project_id: str, trace_id: str, span_id: str | None = None
    ) -> datetime | None:
        """Get the start of a customer trace that can be labeled, without reading its I/O."""
        params = {"project_id": project_id, "trace_id": trace_id}
        span_match = ""
        if span_id is not None:
            params["span_id"] = span_id
            span_match = f"""
                AND trace_id IN (
                    SELECT trace_id FROM spans
                    WHERE project_id = {{project_id:String}} AND trace_id = {{trace_id:String}}
                      AND span_id = {{span_id:String}} AND {customer_traffic_only()}
                )
            """

        rows = self._client.query(
            f"""
            SELECT trace_start_time FROM traces
            WHERE project_id = {{project_id:String}} AND trace_id = {{trace_id:String}}
              AND {customer_traffic_only()}
              AND trace_id NOT IN {_evaluation_trace_ids(None, None, target_trace=True)}
              {span_match}
            ORDER BY ch_update_time DESC
            LIMIT 1
            """,
            parameters=params,
            settings=READ_QUERY_SETTINGS,
        ).result_rows
        return rows[0][0] if rows else None

    @staticmethod
    def _trace_list_where(
        project_id: str,
        name: str | None,
        user_id: str | None,
        trace_ids: list[str] | None,
        start_after: datetime | None,
        end_before: datetime | None,
        search_query: str | None,
        filters: list[Predicate] | None,
        include_evaluations: bool,
        source_predicate: str,
        span_time_basis: Literal["span_start", "span_end"] = "span_start",
        retention_cutoff: datetime | None = None,
    ) -> tuple[str, dict]:
        """Build the shared scope for trace rows, totals, and labeled candidate IDs.

        ``span_time_basis="span_end"`` is used by the Slack alert trace link and
        by any caller of ``GET /projects/{id}/traces?span_time_basis=span_end``:
        ``start_after``/``end_before`` then describe the evaluated window in
        terms of when spans COMPLETED, and the trace-row semi-join plus every
        filter semi-join project onto that one population. It is appended to the
        shared conditions, so page and count stay consistent.

        ``retention_cutoff`` (naive UTC, from the caller's plan when finite) caps
        the end-keyed start-time scan. The one-hour alert lookback is available
        only inside the plan's retention window: a reader with a finite plan can
        never use the lookback to scan spans the plan is not allowed to read,
        while traces with a completed span inside the permitted window still
        qualify even when their root started earlier.

        Because such an old trace row stays in the population, its pre-cutoff
        identifying fields and metadata must not be readable through a filter:
        trace-level predicates (the ``user_id`` filter, the user/session search
        arms, inline registry fields and the trace half of keyed metadata) carry
        the cutoff guard. Span-level semi-joins do not — they already scan from
        the capped floor and are what keeps old roots qualifying.
        """
        # Build WHERE conditions
        conditions = ["t.project_id = {project_id:String}"]
        # Detector self-traces are internal telemetry; the customer trace list
        # (data AND count, via the shared where_clause) never shows them.
        conditions.append(source_predicate)
        params: dict = {"project_id": project_id}

        # Normalize every bound to the project's UTC convention before it reaches
        # ClickHouse. Identical instants expressed with different offsets must bind
        # to the same naive-UTC value, including the retention floor.
        normalized_start = to_utc_naive(start_after) if start_after is not None else None
        normalized_end = to_utc_naive(end_before) if end_before is not None else None
        normalized_cutoff = to_utc_naive(retention_cutoff) if retention_cutoff is not None else None
        end_basis = span_time_basis == "span_end"
        # A restricted reader can see an old trace row only because a newer span
        # completed in the window. Its pre-cutoff identifying fields must not be
        # readable through a filter either, so trace-level predicates carry the
        # same cutoff guard as the response projection. Span-level predicates are
        # deliberately excluded: their scan is already capped at the floor and
        # they must still qualify traces whose root started earlier.
        trace_guard = (
            "t.trace_start_time >= {retention_cutoff:DateTime64(3)}"
            if end_basis and normalized_cutoff is not None
            else None
        )
        if trace_guard is not None:
            params["retention_cutoff"] = normalized_cutoff

        if name:
            conditions.append("t.name ILIKE {name:String}")
            params["name"] = f"%{escape_ilike(name)}%"

        if user_id:
            user_condition = "t.user_id = {user_id:String}"
            if trace_guard is not None:
                user_condition = f"({user_condition}) AND ({trace_guard})"
            conditions.append(user_condition)
            params["user_id"] = user_id

        if trace_ids:
            conditions.append("t.trace_id IN {trace_ids:Array(String)}")
            params["trace_ids"] = list(trace_ids)

        # Date range filtering (convert to UTC naive datetime for ClickHouse)
        if end_basis:
            if normalized_start is None or normalized_end is None:
                raise ValueError("span_end time basis requires both start_after and end_before")
            # The window bounds a span's END, not the trace's start. The router
            # requires both edges for this mode. Trace rows qualify through the
            # SAME deduped span semi-join the filters use (see
            # completed_span_trace_ids); its start-time bounds keep monthly
            # partitions prunable, and the shared predicate selects the end.
            params[ALERT_SPAN_WINDOW] = "span_end"
            params["start_after"] = normalized_start
            params["end_before"] = normalized_end
            scan_start = normalized_start - MAX_ALERT_SPAN_LOOKBACK
            if normalized_cutoff is not None:
                # Retention is the hard floor: the lookback may only reach back
                # to the cutoff, never before it.
                scan_start = max(scan_start, normalized_cutoff)
            params["scan_start_time"] = scan_start
            conditions.append(completed_span_trace_ids(params))
        else:
            if normalized_start is not None:
                conditions.append("t.trace_start_time >= {start_after:DateTime64(3)}")
                params["start_after"] = normalized_start
            if normalized_end is not None:
                conditions.append("t.trace_start_time < {end_before:DateTime64(3)}")
                params["end_before"] = normalized_end

        # Multi-field keyword search (trace_id, name, session_id, user_id).
        # trace_id and name stay visible to a restricted reader; the user/session
        # arms match fields we redact on pre-cutoff rows, so they carry the guard.
        if search_query:
            visible_arms = "t.trace_id ILIKE {search_kw:String} OR t.name ILIKE {search_kw:String}"
            identifier_arms = (
                "t.session_id ILIKE {search_kw:String} OR t.user_id ILIKE {search_kw:String}"
            )
            if trace_guard is not None:
                identifier_arms = f"({identifier_arms}) AND ({trace_guard})"
            conditions.append(f"({visible_arms} OR {identifier_arms})")
            params["search_kw"] = f"%{escape_ilike(search_query)}%"

        # Filters scan spans (semi-joins), so a filtered list with no lower time bound
        # would be an unbounded full-project span scan in both the page and count queries.
        # Default a lookback window so those sub-queries prune monthly partitions, and bound
        # the trace query to the same window so the page, count, and span scans stay consistent.
        # A trace_ids lookup without filters scans no spans, so no window applies to it and
        # old named traces are still found; with filters the window applies as usual.
        if filters and start_after is None:
            params["start_after"] = default_lookback_start(normalized_end)
            conditions.append("t.trace_start_time >= {start_after:DateTime64(3)}")

        # Registry-driven attribute filters (model/cost/errors/...). Appended to the
        # SHARED conditions so they land in both the page query and the count query;
        # the span sub-queries reuse start_after (above) as a span-scan lower bound.
        conditions.extend(
            build_conditions(filters or [], params, trace_retention_guard=trace_guard)
        )

        # Hide offline-evaluation traces unless the caller opted in. Appended to the
        # SHARED conditions (it is dedup-independent, see _evaluation_exclusion) so the
        # page and the count exclude exactly the same traces.
        if not include_evaluations:
            conditions.append(_evaluation_exclusion(params))

        return " AND ".join(conditions), params

    def matching_trace_ids(
        self,
        trace_ids: list[str],
        *,
        project_id: str,
        name: str | None,
        user_id: str | None,
        start_after: datetime | None,
        end_before: datetime | None,
        search_query: str | None,
        filters: list[Predicate],
        include_evaluations: bool,
        span_time_basis: Literal["span_start", "span_end"] = "span_start",
        retention_cutoff: datetime | None = None,
    ) -> list[str]:
        """Apply the list scope to a bounded candidate batch without loading trace contents."""
        where_clause, params = self._trace_list_where(
            project_id,
            name,
            user_id,
            trace_ids,
            start_after,
            end_before,
            search_query,
            filters,
            include_evaluations,
            customer_traffic_only("t"),
            span_time_basis,
            retention_cutoff,
        )
        rows = self._client.query(
            f"SELECT DISTINCT t.trace_id FROM traces AS t WHERE {where_clause}",
            parameters=params,
            settings=READ_QUERY_SETTINGS,
        ).result_rows
        return [row[0] for row in rows]

    def list_traces(
        self,
        project_id: str,
        page: int = 0,
        limit: int = 50,
        name: str | None = None,
        user_id: str | None = None,
        trace_ids: list[str] | None = None,
        start_after: datetime | None = None,
        end_before: datetime | None = None,
        search_query: str | None = None,
        filters: list[Predicate] | None = None,
        include_evaluations: bool = False,
        span_time_basis: Literal["span_start", "span_end"] = "span_start",
        retention_cutoff: datetime | None = None,
    ) -> dict:
        """List traces with aggregated metrics from spans.

        Offline-evaluation traces are excluded by default so they do not pollute the
        production/staging Traces list; pass ``include_evaluations=True`` to include
        them. The exclusion goes into the SHARED ``conditions`` list, so it reaches the
        page query and the count query identically and ``meta.total`` always matches the
        rows the caller can page through. See :func:`_evaluation_exclusion`.

        ``trace_ids`` looks up a known set of traces (e.g. a signal's member traces).
        On its own it applies no time window, since those traces can be weeks old.
        An explicit ``start_after``/``end_before`` still applies, and ``filters`` keep
        their default lookback because their span scans need a lower bound.
        """
        offset = page * limit

        where_clause, params = self._trace_list_where(
            project_id,
            name,
            user_id,
            trace_ids,
            start_after,
            end_before,
            search_query,
            filters,
            include_evaluations,
            customer_traffic_only("t"),
            span_time_basis,
            retention_cutoff,
        )
        params.update(limit=limit, offset=offset)

        # End-keyed mode: the trace row may predate the plan cutoff (a trace whose
        # root started long ago but whose child completed in the alert window is
        # exactly what an alert must show), so the row stays. Its I/O and user/
        # session identifiers belong to the OLD trace, though, and must not be
        # served to a restricted reader — redact them. The aggregate below is
        # bounded to the same retention floor.
        end_basis = span_time_basis == "span_end"
        redact_payload = end_basis and retention_cutoff is not None
        payload_start = (
            "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, t.input, NULL)"
            if redact_payload
            else "t.input"
        )
        payload_output = (
            "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, t.output, NULL)"
            if redact_payload
            else "t.output"
        )
        payload_metadata = (
            "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, t.metadata_map, map())"
            if redact_payload
            else "t.metadata_map"
        )
        # The identifiers are as sensitive as the payload: a viewer on a finite-retention
        # plan must not read a pre-cutoff trace's user/session id just because a newer
        # child span qualified the row. ``retention_cutoff`` is bound by the shared
        # where-clause builder whenever this guard applies.
        payload_user = (
            "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, t.user_id, NULL)"
            if redact_payload
            else "t.user_id"
        )
        payload_session = (
            "if(t.trace_start_time >= {retention_cutoff:DateTime64(3)}, t.session_id, NULL)"
            if redact_payload
            else "t.session_id"
        )

        # The aggregate is bounded by the same scan floor as the candidate span
        # semi-join: no span the plan is not allowed to read may contribute a
        # count, duration, token total or cost to the returned trace.
        agg_time_bound = (
            " AND span_start_time >= {scan_start_time:DateTime64(3)}" if end_basis else ""
        )

        # Page the traces FIRST (cheap: trace metadata only, deduped via LIMIT 1 BY
        # instead of FINAL), then aggregate spans for ONLY that page's trace_ids.
        # This avoids scanning/joining every span in the project on each list call,
        # and never groups by the large input/output text columns. See #963.
        query = f"""
            WITH page AS (
                -- Dedup ReplacingMergeTree by latest ch_update_time FIRST (correctness),
                -- THEN order by start time for pagination.
                SELECT
                    trace_id, project_id, name, trace_start_time,
                    user_id, session_id, input, output, metadata_map
                FROM (
                    -- metadata_map is the TRACE row's metadata, and it is what the list's
                    -- single default-off Metadata cell renders. A metadata FILTER also
                    -- matches span-level keys, so a matched row can still show a blank
                    -- cell here; the span detail panel is the reconciliation point.
                    SELECT
                        t.trace_id, t.project_id, t.name, t.trace_start_time,
                        {payload_user} AS user_id,
                        {payload_session} AS session_id,
                        {payload_start} AS input,
                        {payload_output} AS output,
                        {payload_metadata} AS metadata_map
                    FROM traces AS t
                    WHERE {where_clause}
                    ORDER BY t.ch_update_time DESC
                    LIMIT 1 BY t.project_id, t.trace_id
                )
                -- trace_id breaks start-time ties (millisecond precision), so OFFSET
                -- pages are disjoint and repeatable: no tied trace is skipped or
                -- repeated across pages (#1747).
                ORDER BY trace_start_time DESC, trace_id DESC
                LIMIT {{limit:UInt32}} OFFSET {{offset:UInt32}}
            ),
            span_agg AS (
                SELECT
                    trace_id,
                    count(span_id) as span_count,
                    if(
                        min(span_start_time) IS NOT NULL AND max(span_end_time) IS NOT NULL,
                        dateDiff('millisecond', min(span_start_time), max(span_end_time)),
                        NULL
                    ) as duration_ms,
                    countIf(status = 'ERROR') as error_count,
                    sum(input_tokens) as total_input_tokens,
                    sum(output_tokens) as total_output_tokens,
                    sum(cost) as total_cost
                FROM (
                    SELECT trace_id, span_id, status, span_start_time, span_end_time,
                           input_tokens, output_tokens, cost
                    FROM spans
                    WHERE project_id = {{project_id:String}}
                      AND trace_id IN (SELECT trace_id FROM page)
                      {agg_time_bound}
                    ORDER BY ch_update_time DESC
                    LIMIT 1 BY project_id, trace_id, span_id
                )
                GROUP BY trace_id
            )
            SELECT
                p.trace_id,
                p.project_id,
                p.name,
                p.trace_start_time,
                p.user_id,
                p.session_id,
                sa.span_count,
                sa.duration_ms,
                sa.error_count,
                p.input,
                p.output,
                sa.total_input_tokens,
                sa.total_output_tokens,
                sa.total_cost,
                p.metadata_map
            FROM page AS p
            LEFT JOIN span_agg AS sa ON p.trace_id = sa.trace_id
            ORDER BY p.trace_start_time DESC, p.trace_id DESC
        """

        # Bounded by the shared read settings, page and count alike. Most span-level
        # filters project cleanly through the spans no-I/O projection, but a keyed
        # metadata predicate cannot: metadata_map is deliberately absent from that
        # projection (see migrations/009_add_metadata_map.sql), so the predicate falls
        # back to the base table, whose ordering prunes by time only weakly — and it runs
        # twice per request, here and in the count below. A scan that wide must hit an
        # execution cap rather than run until the client gives up.
        result = self._client.query(query, parameters=params, settings=READ_QUERY_SETTINGS)
        rows = result.result_rows

        # Get total count (count(DISTINCT) dedupes ReplacingMergeTree rows; no FINAL).
        # The evaluation exclusion rides in {where_clause} — shared with the page above.
        count_query = f"""
            SELECT count(DISTINCT t.trace_id)
            FROM traces AS t
            WHERE {where_clause}
        """
        count_result = self._client.query(
            count_query, parameters=params, settings=READ_QUERY_SETTINGS
        )
        total = count_result.result_rows[0][0] if count_result.result_rows else 0

        # Convert rows to dicts
        data = []
        for row in rows:
            data.append(
                {
                    "trace_id": row[0],
                    "project_id": row[1],
                    "name": row[2],
                    "trace_start_time": row[3],
                    "user_id": row[4],
                    "session_id": row[5],
                    "span_count": row[6] or 0,
                    "duration_ms": float(row[7]) if row[7] is not None else None,
                    "error_count": int(row[8]) if row[8] is not None else 0,
                    "input": row[9],
                    "output": row[10],
                    "total_input_tokens": int(row[11]) if row[11] is not None else 0,
                    "total_output_tokens": int(row[12]) if row[12] is not None else 0,
                    "total_cost": float(row[13]) if row[13] is not None else 0.0,
                    "metadata_map": dict(row[14]) if row[14] else {},
                }
            )

        return {
            "data": data,
            "meta": {"page": page, "limit": limit, "total": total},
        }

    def get_trace(self, project_id: str, trace_id: str, source: str | None = None) -> dict | None:
        """Get single trace with span skeletons (no per-span I/O).

        Returns trace metadata plus lightweight span skeletons that omit the
        large free-text input/output blobs. This keeps the payload sub-MB even
        for large traces. Per-span I/O is fetched on demand via get_span_io().
        Columnar storage means dropping those columns from the SELECT avoids
        reading them entirely — no schema change needed.

        Each span's ``metadata`` is NOT the stored blob: ClickHouse extracts
        only the SDK span-path attributes from it and the query re-packs them
        into a small JSON object under the same key. The dashboard needs them to
        rebuild the tree of an in-flight trace, whose children are exported
        before their parents. Requesting the ``metadata`` field group replaces
        this subset with the full blob (see ``rest.projection``); the public
        routes drop it entirely, since API clients build trees from
        ``parent_span_id`` (see ``drop_span_tree_metadata``).

        Trace-level input/output/metadata (on the trace row) are kept: they're
        small and already present.

        Args:
            project_id (str): Project that owns the trace.
            trace_id (str): Trace to fetch.
            source (str | None): "detector" or "agent" restricts the read to
                that internal source. Anything else — including None —
                restricts it to customer traffic; reading internal telemetry
                is opt-in, never a default.

        Returns:
            dict | None: The trace with span skeletons, or None when no row
                matches the id and the resolved source scope.
        """
        # Fixed internal predicate (never user input), interpolated into both
        # queries — same whitelist pattern as the IO column projection.
        #
        # There is deliberately no unscoped branch. A self-trace's id is the dashless
        # detector run id, which the runs surface shows the customer, so an unscoped
        # by-id read is directly reachable: it would serve internal telemetry (detector
        # prompt, judge transcript) from the public trace endpoint and its export, for a
        # trace the public list already hides. Defaulting to customer traffic means a
        # caller has to opt in to internal telemetry rather than opt out of it.
        #
        # This gates the trace and its span skeletons only. The on-demand span-I/O
        # readers below, unless asked for customer traffic only, and the live SSE route
        # are source-agnostic, and nothing routes them through this predicate: `/io` and
        # the live route read with the trace id from the URL. Don't read this comment as
        # covering every span read in the file.
        if source in INTERNAL_SOURCES:
            source_condition = f"source = '{source}'"
        else:
            source_condition = customer_traffic_only()
        source_predicate = f"AND {source_condition}"

        # Fetch trace
        # Dedup the ReplacingMergeTree row without FINAL: keep the latest version
        # of this trace_id.
        trace_query = f"""
            SELECT
                trace_id, project_id, name, trace_start_time,
                user_id, session_id, git_ref, git_repo, input, output, metadata
            FROM traces
            WHERE project_id = {{project_id:String}} AND trace_id = {{trace_id:String}}
            {source_predicate}
            ORDER BY ch_update_time DESC
            LIMIT 1 BY trace_id
        """
        trace_result = self._client.query(
            trace_query,
            parameters={"project_id": project_id, "trace_id": trace_id},
        )

        if not trace_result.result_rows:
            return None

        row = trace_result.result_rows[0]
        trace = {
            "trace_id": row[0],
            "project_id": row[1],
            "name": row[2],
            "trace_start_time": row[3],
            "user_id": row[4],
            "session_id": row[5],
            "git_ref": row[6],
            "git_repo": row[7],
            "input": row[8],
            "output": row[9],
            "metadata": row[10],
        }

        # Build the span skeleton query. The optional trace_start_time lower
        # bound lets ClickHouse prune old span partitions before the trace.
        spans_conditions = [
            "project_id = {project_id:String}",
            "trace_id = {trace_id:String}",
            # Unconditional: both branches above resolve to a predicate, so there is no
            # unscoped state to guard for. A truthiness check here would read as though
            # one still existed.
            source_condition,
        ]
        spans_params = {"project_id": project_id, "trace_id": trace_id}
        if trace["trace_start_time"] is not None:
            # Lower-bound the spans scan by the trace start time so ClickHouse
            # can skip old monthly span partitions. The spans table uses
            # PARTITION BY toYYYYMM(span_start_time), and trace_id is not in the
            # sort key, so without a time bound every trace open can scan all
            # monthly partitions for the project. Keep this lower-bound only,
            # with no upper bound, so late or streaming child spans are still
            # returned. The lookback covers clock skew and trace start drift. If
            # trace_start_time is null, skip the bound because correctness
            # should not depend on it.
            spans_conditions.append(
                "span_start_time >= {trace_start_time:DateTime64(3)} "
                f"- INTERVAL {TRACE_SPAN_LOOKBACK_HOURS} HOUR"
            )
            spans_params["trace_start_time"] = to_utc_naive(trace["trace_start_time"])

        spans_where_clause = " AND ".join(spans_conditions)

        # Fetch span skeletons — omit the large input/output blobs and the full
        # metadata bag (fetched per-span on demand instead). usage_details is
        # kept (small map) to derive cost_details. Duration is derived on the
        # client from start/end so in-progress spans can grow against `now()`
        # for live traces.
        # span_start_time is DateTime64(3) (ms), so sub-ms parallel siblings tie;
        # the span_end_time + span_id tie-breakers give a stable, deterministic
        # order (clients sort the same way — keep these columns in sync).
        #
        # `metadata` here is NOT the stored blob: the subquery extracts just the
        # SDK span-path attributes and the outer SELECT re-packs them into a
        # small JSON object under the same key the client already parses. The
        # client needs them to synthesize pending ancestors for spans whose
        # parents have not been exported yet (children export first — spans are
        # only exported when they end). Extracting in ClickHouse keeps the full
        # attribute bag off the wire; on LLM-heavy traces it is ~4x smaller.
        # The subquery must project every path column the outer SELECT reads —
        # referencing them by alias means a missing projection fails loudly
        # instead of silently returning the wrong shape.
        # The service tier ingest priced the span at is read from the same blob, so
        # cost_details uses the rates the stored cost used. It is '' for Standard, and
        # TIER_NOT_RECORDABLE when the stored metadata cannot show the tier.
        spans_query = f"""
            SELECT
                span_id, trace_id, parent_span_id, name, span_kind,
                span_start_time, span_end_time, status, status_message,
                model_name, cost, input_tokens, output_tokens, total_tokens,
                usage_details,
                if(
                    empty(tree_ids_path) AND empty(tree_name_path),
                    NULL,
                    toJSONString(map(
                        '{SPAN_IDS_PATH}', tree_ids_path,
                        '{SPAN_PATH}', tree_name_path
                    ))
                ) AS metadata,
                git_source_file, git_source_line, git_source_function, error_type,
                priced_service_tier
            FROM (
                SELECT
                    span_id, trace_id, parent_span_id, name, span_kind,
                    span_start_time, span_end_time, status, status_message,
                    model_name, cost, input_tokens, output_tokens, total_tokens,
                    usage_details,
                    {_extract_span_path_attr(SPAN_IDS_PATH)} AS tree_ids_path,
                    {_extract_span_path_attr(SPAN_PATH)} AS tree_name_path,
                    git_source_file, git_source_line, git_source_function, error_type,
                    if(
                        metadata IS NULL
                            OR (JSONType(ifNull(metadata, '')) = 'Object'
                                AND NOT JSONHas(ifNull(metadata, ''), '{METADATA_WITHHELD_KEY}')),
                        JSONExtractString(ifNull(metadata, ''), '{SERVICE_TIER_METADATA_KEY}'),
                        '{TIER_NOT_RECORDABLE}'
                    ) AS priced_service_tier
                FROM spans
                WHERE {spans_where_clause}
                ORDER BY ch_update_time DESC
                LIMIT 1 BY span_id
            )
            ORDER BY span_start_time ASC, span_end_time ASC, span_id ASC
        """
        spans_result = self._client.query(
            spans_query,
            parameters=spans_params,
        )

        spans = []
        for row in spans_result.result_rows:
            cost = float(row[10]) if row[10] is not None else None
            input_tokens = int(row[11]) if row[11] is not None else None
            output_tokens = int(row[12]) if row[12] is not None else None
            usage_details = dict(row[14]) if row[14] else {}
            spans.append(
                {
                    "span_id": row[0],
                    "trace_id": row[1],
                    "parent_span_id": row[2],
                    "name": row[3],
                    "span_kind": row[4],
                    "span_start_time": row[5],
                    "span_end_time": row[6],
                    "status": row[7],
                    "status_message": row[8],
                    "model_name": row[9],
                    "cost": cost,
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "total_tokens": int(row[13]) if row[13] is not None else None,
                    "usage_details": usage_details,
                    "cost_details": span_cost_details(
                        row[9], input_tokens, output_tokens, usage_details, cost, row[20]
                    ),
                    # Already reduced to the span-path subset by the query.
                    "metadata": row[15],
                    "git_source_file": row[16],
                    "git_source_line": int(row[17]) if row[17] is not None else None,
                    "git_source_function": row[18],
                    "error_type": row[19],
                }
            )

        trace["spans"] = spans
        return trace

    # Blob columns the bulk I/O reader may project, in a fixed order so the
    # generated SELECT is deterministic. Whitelist guards the f-string below.
    _IO_COLUMNS = ("input", "output", "metadata")

    def get_trace_spans_io(
        self, project_id: str, trace_id: str, columns: frozenset[str]
    ) -> dict[str, dict]:
        """Bulk-fetch the requested I/O columns for ALL spans in a trace, one query.

        The trace-wide complement to ``get_span_io``: export and agent reads need
        full per-span I/O without an N+1 fan-out of single-span calls. ``columns``
        is the projection's blob columns (from ``rest.projection.io_columns`` —
        any of ``input``/``output``/``metadata``); only those are SELECTed, so a
        narrow projection (e.g. ``metadata`` alone) never reads the other heavy
        blobs. Returns a ``{span_id: {column: value}}`` map. Callers merge it onto
        the skeleton spans from ``get_trace``; spans absent from the map keep
        whatever the skeleton carried, so a partial result never breaks
        serialization.

        Only invoked for ``io``/``metadata`` projections — the default skeleton
        read never reaches here, so this adds no cost to the dashboard path.
        """
        # Preserve a fixed column order and reject anything outside the whitelist
        # (the value is interpolated into the SQL, so never trust the caller).
        selected = [c for c in self._IO_COLUMNS if c in columns]
        if not selected:
            return {}

        select_clause = ", ".join(["span_id", *selected])
        query = f"""
            SELECT {select_clause}
            FROM (
                SELECT {select_clause}
                FROM spans
                WHERE project_id = {{project_id:String}} AND trace_id = {{trace_id:String}}
                ORDER BY ch_update_time DESC
                LIMIT 1 BY span_id
            )
        """
        result = self._client.query(
            query,
            parameters={"project_id": project_id, "trace_id": trace_id},
        )
        return {
            row[0]: {col: row[i + 1] for i, col in enumerate(selected)}
            for row in result.result_rows
        }

    def get_span_io(
        self, project_id: str, trace_id: str, span_id: str, *, customer_only: bool = False
    ) -> dict | None:
        """Fetch full input/output/metadata for a single span on demand.

        Called when the user selects a span in the UI. Returns None when the
        span does not exist (router translates that to a 404), or, with
        ``customer_only``, when it is stored under an internal source.
        """
        scope = f"AND {customer_traffic_only()}" if customer_only else ""
        query = f"""
            SELECT span_id, trace_id, input, output, metadata
            FROM spans
            WHERE project_id = {{project_id:String}}
              AND trace_id = {{trace_id:String}}
              AND span_id = {{span_id:String}}
              {scope}
            ORDER BY ch_update_time DESC
            LIMIT 1
        """
        result = self._client.query(
            query,
            parameters={
                "project_id": project_id,
                "trace_id": trace_id,
                "span_id": span_id,
            },
        )
        if not result.result_rows:
            return None
        row = result.result_rows[0]
        return {
            "span_id": row[0],
            "trace_id": row[1],
            "input": row[2],
            "output": row[3],
            "metadata": row[4],
        }

    def list_sessions(
        self,
        project_id: str,
        page: int = 0,
        limit: int = 50,
        search_query: str | None = None,
        start_after: datetime | None = None,
        end_before: datetime | None = None,
        include_evaluations: bool = False,
    ) -> dict:
        """List unique sessions with aggregated trace statistics.

        Offline-evaluation traces are excluded by default, matching ``list_traces``.
        Without this a 200-item eval run sharing one ``session_id`` would be invisible in
        Traces yet still show up here as a 200-trace session whose ``total_cost`` lands in
        the project's per-session spend — the same trace hidden in one view and charged in
        another. The exclusion also keeps ``trace_count``, the token totals and the
        ``argMin``/``argMax`` displayed I/O consistent with what Traces shows.
        """
        offset = page * limit

        # Build WHERE conditions on the traces table
        conditions = [
            "t.project_id = {project_id:String}",
            # Self-traces would otherwise inflate session counts and token/cost totals.
            customer_traffic_only("t"),
            "t.session_id IS NOT NULL",
            "t.session_id != ''",
        ]
        params: dict = {"project_id": project_id, "limit": limit, "offset": offset}

        if search_query:
            conditions.append("t.session_id ILIKE {search_kw:String}")
            params["search_kw"] = f"%{escape_ilike(search_query)}%"

        if start_after is not None:
            conditions.append("t.trace_start_time >= {start_after:DateTime64(3)}")
            params["start_after"] = to_utc_naive(start_after)

        if end_before is not None:
            conditions.append("t.trace_start_time < {end_before:DateTime64(3)}")
            params["end_before"] = to_utc_naive(end_before)

        # Shared by every CTE below (session_page, traces_dedup) AND the count query, so
        # the paged sessions, their aggregates and meta.total all see the same traces.
        # Kept in a local because the I/O-backfill query further down builds its own
        # traces scan and must hide the same traces (an eval trace must not supply a
        # session's displayed input/output).
        eval_exclusion = "" if include_evaluations else _evaluation_exclusion(params)
        if eval_exclusion:
            conditions.append(eval_exclusion)

        where_clause = " AND ".join(conditions)

        # Page the sessions FIRST (cheap: trace metadata only, deduped via LIMIT 1 BY
        # instead of FINAL), then dedupe the traces for that page of sessions and
        # aggregate spans for only those trace_ids. Avoids the full traces x spans
        # FINAL join + group-by-on-text over the whole project on each call. See #963.
        query = f"""
            WITH session_page AS (
                SELECT t.session_id
                FROM (
                    SELECT t.session_id, t.trace_start_time
                    FROM traces AS t
                    WHERE {where_clause}
                    ORDER BY t.ch_update_time DESC
                    LIMIT 1 BY t.project_id, t.trace_id
                ) AS t
                GROUP BY t.session_id
                ORDER BY max(t.trace_start_time) DESC, t.session_id DESC
                LIMIT {{limit:UInt32}} OFFSET {{offset:UInt32}}
            ),
            traces_dedup AS (
                SELECT
                    t.session_id, t.trace_id, t.trace_start_time, t.user_id,
                    t.input as trace_input, t.output as trace_output
                FROM traces AS t
                WHERE {where_clause}
                  AND t.session_id IN (SELECT session_id FROM session_page)
                ORDER BY t.ch_update_time DESC
                LIMIT 1 BY t.project_id, t.trace_id
            ),
            span_agg AS (
                SELECT
                    trace_id,
                    if(
                        min(span_start_time) IS NOT NULL AND max(span_end_time) IS NOT NULL,
                        dateDiff('millisecond', min(span_start_time), max(span_end_time)),
                        NULL
                    ) as trace_duration_ms,
                    sum(input_tokens) as trace_input_tokens,
                    sum(output_tokens) as trace_output_tokens,
                    sum(cost) as trace_cost
                FROM (
                    SELECT trace_id, span_id, span_start_time, span_end_time,
                           input_tokens, output_tokens, cost
                    FROM spans
                    WHERE project_id = {{project_id:String}}
                      AND trace_id IN (SELECT trace_id FROM traces_dedup)
                    ORDER BY ch_update_time DESC
                    LIMIT 1 BY project_id, trace_id, span_id
                )
                GROUP BY trace_id
            )
            SELECT
                td.session_id,
                count(*) as trace_count,
                groupUniqArray(td.user_id) as user_ids,
                min(td.trace_start_time) as first_trace_time,
                max(td.trace_start_time) as last_trace_time,
                sum(sa.trace_duration_ms) as duration_ms,
                sum(sa.trace_input_tokens) as total_input_tokens,
                sum(sa.trace_output_tokens) as total_output_tokens,
                sum(sa.trace_cost) as total_cost,
                argMin(td.trace_input, td.trace_start_time) as trace_input,
                argMax(td.trace_output, td.trace_start_time) as trace_output
            FROM traces_dedup AS td
            LEFT JOIN span_agg AS sa ON td.trace_id = sa.trace_id
            GROUP BY td.session_id
            ORDER BY last_trace_time DESC, td.session_id DESC
        """

        result = self._client.query(query, parameters=params)

        # Total distinct sessions. Dedup traces to their latest version first (via
        # LIMIT 1 BY) so a session_id changed across versions isn't double-counted.
        count_query = f"""
            SELECT count(DISTINCT session_id)
            FROM (
                SELECT t.session_id
                FROM traces AS t
                WHERE {where_clause}
                ORDER BY t.ch_update_time DESC
                LIMIT 1 BY t.project_id, t.trace_id
            )
        """
        count_result = self._client.query(count_query, parameters=params)
        total = count_result.result_rows[0][0] if count_result.result_rows else 0

        data = []
        session_ids_needing_span_io: list[str] = []
        for row in result.result_rows:
            # Filter out empty strings from user_ids
            user_ids = [uid for uid in row[2] if uid]
            trace_input = row[9] or None
            trace_output = row[10] or None
            entry = {
                "session_id": row[0],
                "trace_count": row[1],
                "user_ids": user_ids,
                "first_trace_time": row[3],
                "last_trace_time": row[4],
                "duration_ms": float(row[5]) if row[5] is not None else None,
                "total_input_tokens": int(row[6]) if row[6] is not None else None,
                "total_output_tokens": int(row[7]) if row[7] is not None else None,
                "total_cost": float(row[8]) if row[8] is not None else None,
                "input": trace_input,
                "output": trace_output,
            }
            data.append(entry)
            if self._is_empty_io(trace_input) or self._is_empty_io(trace_output):
                session_ids_needing_span_io.append(row[0])

        # Backfill input/output from spans for sessions with empty trace-level I/O
        if session_ids_needing_span_io:
            # Dedup both sides without FINAL: resolve the sessions' traces first
            # (latest per trace), then dedup only the spans in those traces
            # (scoped via the trace_id IN subquery so we never dedup the whole
            # project), then join + aggregate.
            span_io_query = f"""
                WITH session_traces AS (
                    SELECT t.session_id, t.trace_id, t.project_id
                    FROM traces AS t
                    WHERE t.project_id = {{project_id:String}}
                      AND {customer_traffic_only("t")}
                      AND t.session_id IN ({{session_ids:Array(String)}})
                      {f"AND {eval_exclusion}" if eval_exclusion else ""}
                    ORDER BY t.ch_update_time DESC
                    LIMIT 1 BY t.project_id, t.trace_id
                ),
                spans_dedup AS (
                    SELECT trace_id, project_id, input, output, span_start_time, span_end_time
                    FROM spans
                    WHERE project_id = {{project_id:String}}
                      AND trace_id IN (SELECT trace_id FROM session_traces)
                    ORDER BY ch_update_time DESC
                    LIMIT 1 BY span_id
                )
                SELECT
                    st.session_id,
                    argMin(s.input, s.span_start_time) as first_input,
                    argMax(s.output, s.span_end_time) as last_output
                FROM session_traces AS st
                JOIN spans_dedup AS s
                    ON st.trace_id = s.trace_id AND st.project_id = s.project_id
                WHERE ((s.input != '' AND s.input != '{{}}') OR (s.output != '' AND s.output != '{{}}'))
                GROUP BY st.session_id
            """
            span_io_result = self._client.query(
                span_io_query,
                parameters={**params, "session_ids": session_ids_needing_span_io},
            )
            span_io_map: dict[str, tuple[str | None, str | None]] = {}
            for row in span_io_result.result_rows:
                span_io_map[row[0]] = (row[1], row[2])

            for entry in data:
                span_io = span_io_map.get(entry["session_id"])
                if span_io:
                    if self._is_empty_io(entry["input"]) and not self._is_empty_io(span_io[0]):
                        entry["input"] = span_io[0]
                    if self._is_empty_io(entry["output"]) and not self._is_empty_io(span_io[1]):
                        entry["output"] = span_io[1]

        return {
            "data": data,
            "meta": {"page": page, "limit": limit, "total": total},
        }

    @staticmethod
    def _is_empty_io(value: str | None) -> bool:
        """Check if an input/output value is empty or just '{}'."""
        if not value:
            return True
        stripped = value.strip()
        return stripped in ("", "{}", "null", "None")

    def get_session(
        self,
        project_id: str,
        session_id: str,
        start_after: datetime | None = None,
        end_before: datetime | None = None,
        include_evaluations: bool = False,
    ) -> dict | None:
        """Get session detail with all traces for conversation view.

        Offline-evaluation traces are excluded by default, matching ``list_sessions`` —
        the detail view must not list traces the list view already counted out, and its
        ``trace_count`` / token / cost totals are computed from ``trace_ids`` gathered
        here, so the exclusion propagates to them.
        """
        params: dict = {"project_id": project_id, "session_id": session_id}

        # Build WHERE conditions
        conditions = [
            "t.project_id = {project_id:String}",
            # Keep the conversation view consistent with the session list.
            customer_traffic_only("t"),
            "t.session_id = {session_id:String}",
        ]

        # Date range filtering
        if start_after is not None:
            conditions.append("t.trace_start_time >= {start_after:DateTime64(3)}")
            params["start_after"] = to_utc_naive(start_after)

        if end_before is not None:
            conditions.append("t.trace_start_time < {end_before:DateTime64(3)}")
            params["end_before"] = to_utc_naive(end_before)

        if not include_evaluations:
            conditions.append(_evaluation_exclusion(params))

        where_clause = " AND ".join(conditions)

        # Step 1: Get all traces for this session with basic info.
        # Dedup both sides without FINAL: dedup this session's traces first, then
        # dedup only the spans in those traces (scoped via trace_id IN, so the
        # whole project is never deduped), then LEFT JOIN + aggregate.
        traces_query = f"""
            WITH traces_dedup AS (
                SELECT
                    t.trace_id, t.project_id, t.name, t.trace_start_time,
                    t.user_id, t.input, t.output
                FROM traces AS t
                WHERE {where_clause}
                ORDER BY t.ch_update_time DESC
                LIMIT 1 BY t.project_id, t.trace_id
            ),
            spans_dedup AS (
                SELECT trace_id, project_id, span_start_time, span_end_time, status
                FROM spans
                WHERE project_id = {{project_id:String}}
                  AND trace_id IN (SELECT trace_id FROM traces_dedup)
                ORDER BY ch_update_time DESC
                LIMIT 1 BY span_id
            )
            SELECT
                t.trace_id,
                t.name,
                t.trace_start_time,
                t.user_id,
                t.input,
                t.output,
                if(
                    min(s.span_start_time) IS NOT NULL AND max(s.span_end_time) IS NOT NULL,
                    dateDiff('millisecond', min(s.span_start_time), max(s.span_end_time)),
                    NULL
                ) as duration_ms,
                if(countIf(s.status = 'ERROR') > 0, 'error', 'ok') as status
            FROM traces_dedup AS t
            LEFT JOIN spans_dedup AS s ON t.trace_id = s.trace_id AND t.project_id = s.project_id
            GROUP BY t.trace_id, t.name, t.trace_start_time, t.user_id, t.input, t.output
            ORDER BY t.trace_start_time ASC
        """
        traces_result = self._client.query(traces_query, parameters=params)

        if not traces_result.result_rows:
            return None

        traces = []
        user_ids_set: set[str] = set()
        trace_ids = []
        for row in traces_result.result_rows:
            if row[3]:  # user_id
                user_ids_set.add(row[3])
            trace_ids.append(row[0])
            traces.append(
                {
                    "trace_id": row[0],
                    "name": row[1],
                    "trace_start_time": row[2],
                    "user_id": row[3],
                    "input": row[4],
                    "output": row[5],
                    "duration_ms": float(row[6]) if row[6] is not None else None,
                    "status": row[7],
                }
            )

        # Step 2: For traces with empty input/output, fetch from root spans
        # The SDK often stores real I/O on agent_turn or root spans, not traces
        needs_span_io = any(
            self._is_empty_io(t["input"]) or self._is_empty_io(t["output"]) for t in traces
        )
        if needs_span_io and trace_ids:
            # Get the first span's input and last span's output per trace
            # (root span = no parent, or earliest AGENT span with real data)
            # Dedup spans without FINAL (latest per span_id, scoped to these
            # traces), then aggregate I/O over the deduped rows.
            span_io_query = """
                SELECT
                    trace_id,
                    argMin(input, span_start_time) as first_input,
                    argMax(output, span_end_time) as last_output
                FROM (
                    SELECT trace_id, input, output, span_start_time, span_end_time
                    FROM spans
                    WHERE project_id = {project_id:String}
                      AND trace_id IN ({trace_ids:Array(String)})
                    ORDER BY ch_update_time DESC
                    LIMIT 1 BY span_id
                )
                WHERE ((input != '' AND input != '{}') OR (output != '' AND output != '{}'))
                GROUP BY trace_id
            """
            span_io_result = self._client.query(
                span_io_query,
                parameters={**params, "trace_ids": trace_ids},
            )
            span_io_map: dict[str, tuple[str | None, str | None]] = {}
            for row in span_io_result.result_rows:
                span_io_map[row[0]] = (row[1], row[2])

            # Patch traces with span-level I/O where trace-level is empty
            for t in traces:
                span_io = span_io_map.get(t["trace_id"])
                if span_io:
                    if self._is_empty_io(t["input"]) and not self._is_empty_io(span_io[0]):
                        t["input"] = span_io[0]
                    if self._is_empty_io(t["output"]) and not self._is_empty_io(span_io[1]):
                        t["output"] = span_io[1]

        # Step 3: Get token totals from spans for all traces in this session
        # Dedup spans without FINAL (latest per span_id), then sum tokens/cost.
        tokens_query = """
            SELECT
                sum(input_tokens) as total_input_tokens,
                sum(output_tokens) as total_output_tokens,
                sum(cost) as total_cost
            FROM (
                SELECT input_tokens, output_tokens, cost
                FROM spans
                WHERE project_id = {project_id:String}
                  AND trace_id IN ({trace_ids:Array(String)})
                ORDER BY ch_update_time DESC
                LIMIT 1 BY span_id
            )
        """
        tokens_result = self._client.query(
            tokens_query,
            parameters={**params, "trace_ids": trace_ids},
        )
        token_row = (
            tokens_result.result_rows[0] if tokens_result.result_rows else (None, None, None)
        )

        first_time = traces[0]["trace_start_time"] if traces else None
        last_time = traces[-1]["trace_start_time"] if traces else None
        # Sum of individual trace durations (not wall clock time between first and last)
        valid_durations = [t["duration_ms"] for t in traces if t["duration_ms"] is not None]
        duration_ms = sum(valid_durations) if valid_durations else None

        return {
            "session_id": session_id,
            "traces": traces,
            "user_ids": sorted(user_ids_set),
            "trace_count": len(traces),
            "first_trace_time": first_time,
            "last_trace_time": last_time,
            "duration_ms": duration_ms,
            "total_input_tokens": int(token_row[0]) if token_row[0] is not None else None,
            "total_output_tokens": int(token_row[1]) if token_row[1] is not None else None,
            "total_cost": float(token_row[2]) if token_row[2] is not None else None,
        }

    def list_users(
        self,
        project_id: str,
        page: int = 0,
        limit: int = 50,
        search_query: str | None = None,
        start_after: datetime | None = None,
        end_before: datetime | None = None,
        include_evaluations: bool = False,
    ) -> dict:
        """List unique users with trace counts.

        Offline-evaluation traces are excluded by default, matching ``list_traces``, so a
        user's ``trace_count`` and token/cost totals count the same traces the Traces view
        shows. An eval run that carries a ``user_id`` would otherwise inflate that user's
        spend — and could conjure a user who has no visible traces at all.
        """
        offset = page * limit

        # Build WHERE conditions
        conditions = [
            "t.project_id = {project_id:String}",
            # A self-trace carrying a user_id would otherwise surface as a customer user.
            customer_traffic_only("t"),
            "t.user_id IS NOT NULL",
            "t.user_id != ''",
        ]
        params: dict = {"project_id": project_id, "limit": limit, "offset": offset}

        # Search by user_id
        if search_query:
            conditions.append("t.user_id ILIKE {search_kw:String}")
            params["search_kw"] = f"%{escape_ilike(search_query)}%"

        # Date range filtering
        if start_after is not None:
            conditions.append("t.trace_start_time >= {start_after:DateTime64(3)}")
            params["start_after"] = to_utc_naive(start_after)

        if end_before is not None:
            conditions.append("t.trace_start_time < {end_before:DateTime64(3)}")
            params["end_before"] = to_utc_naive(end_before)

        if not include_evaluations:
            conditions.append(_evaluation_exclusion(params))

        where_clause = " AND ".join(conditions)

        # Page the users FIRST (trace_count / last_trace_time come from traces alone,
        # deduped via LIMIT 1 BY instead of FINAL), then sum span tokens/cost for only
        # that page's users' traces. Avoids the full traces x spans FINAL join over the
        # whole project on each call. See #963.
        query = f"""
            WITH user_page AS (
                SELECT
                    user_id,
                    count(DISTINCT trace_id) as trace_count,
                    max(trace_start_time) as last_trace_time
                FROM (
                    SELECT t.user_id, t.trace_id, t.trace_start_time
                    FROM traces AS t
                    WHERE {where_clause}
                    ORDER BY t.ch_update_time DESC
                    LIMIT 1 BY t.project_id, t.trace_id
                )
                GROUP BY user_id
                ORDER BY last_trace_time DESC, user_id DESC
                LIMIT {{limit:UInt32}} OFFSET {{offset:UInt32}}
            ),
            user_traces AS (
                SELECT t.user_id, t.trace_id
                FROM traces AS t
                WHERE {where_clause}
                  AND t.user_id IN (SELECT user_id FROM user_page)
                ORDER BY t.ch_update_time DESC
                LIMIT 1 BY t.project_id, t.trace_id
            ),
            span_totals AS (
                SELECT
                    ut.user_id,
                    sum(s.input_tokens) as total_input_tokens,
                    sum(s.output_tokens) as total_output_tokens,
                    sum(s.cost) as total_cost
                FROM user_traces AS ut
                LEFT JOIN (
                    SELECT trace_id, span_id, input_tokens, output_tokens, cost
                    FROM spans
                    WHERE project_id = {{project_id:String}}
                      AND trace_id IN (SELECT trace_id FROM user_traces)
                    ORDER BY ch_update_time DESC
                    LIMIT 1 BY project_id, trace_id, span_id
                ) AS s ON ut.trace_id = s.trace_id
                GROUP BY ut.user_id
            )
            SELECT
                up.user_id,
                up.trace_count,
                up.last_trace_time,
                st.total_input_tokens,
                st.total_output_tokens,
                st.total_cost
            FROM user_page AS up
            LEFT JOIN span_totals AS st ON up.user_id = st.user_id
            ORDER BY up.last_trace_time DESC, up.user_id DESC
        """

        result = self._client.query(query, parameters=params)

        # Total distinct users. Dedup traces to their latest version first (via
        # LIMIT 1 BY) so a user_id changed across versions isn't double-counted.
        count_query = f"""
            SELECT count(DISTINCT user_id)
            FROM (
                SELECT t.user_id
                FROM traces AS t
                WHERE {where_clause}
                ORDER BY t.ch_update_time DESC
                LIMIT 1 BY t.project_id, t.trace_id
            )
        """
        count_result = self._client.query(count_query, parameters=params)
        total = count_result.result_rows[0][0] if count_result.result_rows else 0

        data = []
        for row in result.result_rows:
            data.append(
                {
                    "user_id": row[0],
                    "trace_count": row[1],
                    "last_trace_time": row[2],
                    "total_input_tokens": int(row[3]) if row[3] is not None else None,
                    "total_output_tokens": int(row[4]) if row[4] is not None else None,
                    "total_cost": float(row[5]) if row[5] is not None else None,
                }
            )

        return {
            "data": data,
            "meta": {"page": page, "limit": limit, "total": total},
        }


# Singleton instance
_service: TraceReaderService | None = None


def get_trace_reader_service() -> TraceReaderService:
    """Get or create the singleton TraceReaderService."""
    global _service
    if _service is None:
        _service = TraceReaderService()
    return _service
