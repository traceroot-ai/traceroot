"""The span population an alert measures, shared by every surface that inspects it.

An alert does not select spans by when they *started*. The OpenTelemetry batch
exporter stores a span when it ends, so a rule evaluating ``[start, end)`` must
bucket completed spans by ``span_end_time``. The 30-second scheduler offset is
an ingestion-lateness grace; it is not a substitute for that semantic.

A bounded ``span_start_time`` lower bound accompanies the end predicate. It is
what lets ClickHouse prune the monthly partitions and granules of its
start-time-ordered projection, and it is an explicit, documented limitation:
a span that started more than :data:`MAX_ALERT_SPAN_LOOKBACK` before the window
is not counted. Keeping the bound in this one module means the evaluator, the
live preview and the Slack trace link cannot drift into different limits.
"""

from datetime import datetime, timedelta

# The longest span an alert can count. Also the widest start-time scan an alert
# adds to a window: a 1m rule reads 61 minutes, a 2h rule reads 3 hours.
MAX_ALERT_SPAN_LOOKBACK = timedelta(hours=1)

# A trace's root span can start well before the spans that complete inside an
# alert window. The trace-level relation is keyed by the QUALIFYING SPANS (an
# inner join), but `traces` is partitioned by month and sorted by
# (project_id, trace_start_time, trace_id), so it still needs a time guard to
# prune partitions. This wider guard is only an efficiency bound — never the
# semantic qualifier — and is documented as a limitation alongside the span
# lookback. 24h covers traces that run across a day boundary without turning
# the lookup into an all-history project scan.
MAX_ALERT_TRACE_LOOKBACK = timedelta(hours=24)

# When this key is set to "span_end" in a trace-list parameter map, the span
# scans use the alert's end-keyed window. The Slack alert trace link sets it,
# and GET /projects/{id}/traces also accepts span_time_basis=span_end directly.
ALERT_SPAN_WINDOW = "span_time_basis"


def alert_scan_start(window_start: datetime) -> datetime:
    """The bounded lower start-time bound for one alert window."""
    return window_start - MAX_ALERT_SPAN_LOOKBACK


def alert_trace_scan_start(window_start: datetime) -> datetime:
    """The efficiency guard for the trace relation of an end-keyed window.

    Only the span relation decides whether a trace qualifies; this wider bound
    exists so the monthly partitions of `traces` can be pruned.
    """
    return window_start - MAX_ALERT_TRACE_LOOKBACK


def alert_span_time_predicate(
    *,
    alias: str = "",
    start_param: str = "start_time",
    end_param: str = "end_time",
    scan_param: str = "scan_start_time",
) -> str:
    """The WHERE terms selecting completed spans for one alert window.

    The interval is half-open on ``span_end_time``. ``span_start_time`` is
    bounded on both sides purely so the start-time-ordered projection and the
    monthly partitions remain prunable; a NULL ``span_end_time`` never satisfies
    a comparison and is therefore excluded, as an incomplete span must be.

    Args:
        alias: Optional table alias (``"s."`` style, including the dot).
        start_param: Bound parameter for the inclusive end-time lower bound.
        end_param: Bound parameter for the exclusive end-time upper bound.
        scan_param: Bound parameter for the start-time lookback.

    Returns:
        str: SQL terms joined by ``AND`` (no leading ``AND``).
    """
    prefix = alias  # e.g. "s."; empty for an unaliased scan.
    return " AND ".join(
        (
            f"{prefix}span_end_time >= {{{start_param}:DateTime64(3)}}",
            f"{prefix}span_end_time < {{{end_param}:DateTime64(3)}}",
            f"{prefix}span_start_time >= {{{scan_param}:DateTime64(3)}}",
            f"{prefix}span_start_time < {{{end_param}:DateTime64(3)}}",
        )
    )
