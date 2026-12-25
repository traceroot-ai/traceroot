"""Celery task definitions.

This module defines the async tasks that process trace data from S3 to ClickHouse.
"""

import json
import logging
import threading
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import partial

from rest.sql_utils import to_utc_naive
from shared.enums import SpanKind
from worker.celery_app import app
from worker.staged_batch import UndecodableBatchError, load_staged_batch
from worker.trace_activity import schedule_trace_activity_report

logger = logging.getLogger(__name__)

#: Version for a placeholder trace row (a batch without the trace's root span). It
#: sorts below every receive time, so a root-bearing row replaces it in either order.
#: ch_update_time is DateTime64(3): receive times in the same millisecond tie, and
#: merges and FINAL then keep the row inserted last.
PLACEHOLDER_TRACE_VERSION = datetime(1970, 1, 1, tzinfo=UTC)


def _json_serializer(obj: object) -> str:
    """JSON serializer for datetime objects in span dicts."""
    if isinstance(obj, datetime):
        return obj.isoformat()
    raise TypeError(f"Object of type {type(obj)} is not JSON serializable")


def _publish_live_spans(spans: list[dict], project_id: str) -> None:
    """Publish spans to Redis for live trace streaming.

    Groups spans by trace_id and publishes to per-trace channels.
    Never raises — Redis failures must not break the ingest pipeline.
    """
    try:
        import redis as redis_lib

        from shared.config import settings

        # Create a fresh Redis connection per call — do NOT use the singleton
        # get_redis_client() here because Celery uses prefork and module-level
        # singletons created before/across fork() crash on macOS (SIGABRT).
        redis_client = redis_lib.from_url(settings.redis.url, decode_responses=True)

        # Group spans by trace_id
        by_trace: dict[str, list[dict]] = defaultdict(list)
        for span in spans:
            by_trace[span["trace_id"]].append(span)

        for trace_id, trace_spans in by_trace.items():
            channel = f"trace:live:{project_id}:{trace_id}"

            # Publish spans
            payload = json.dumps(
                {"type": "spans", "spans": trace_spans},
                default=_json_serializer,
            )
            redis_client.publish(channel, payload)

            # Check if trace is complete (root span with end time)
            for span in trace_spans:
                if span.get("parent_span_id") is None and span.get("span_end_time") is not None:
                    redis_client.publish(
                        channel,
                        json.dumps({"type": "trace_complete"}),
                    )
                    break

        redis_client.close()

    except Exception:
        logger.warning("Failed to publish live spans to Redis", exc_info=True)


# The span kinds that are model calls. Ingest prices both: it sets the model, tokens and cost.
_MODEL_CALL_KINDS = frozenset({SpanKind.LLM, SpanKind.DECISION})

# The span kinds that run work of their own. A model call beneath one is another call, not a
# second view of the model-call span above it.
_NESTED_WORK_KINDS = frozenset({SpanKind.TOOL, SpanKind.AGENT})


@dataclass
class LlmMetrics:
    """The totals of one part of an evaluation trace, the task or its scorers: its model
    calls, and in ``cost`` also what its other spans reported."""

    cost: float = 0.0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    llm_calls: int = 0
    llm_duration_ms: int = 0
    # The calls that ended up with a cost. A call without one adds nothing to ``cost``,
    # for want of a price and not because it was free.
    priced_llm_calls: int = 0


@dataclass(frozen=True)
class EvalTraceMetrics:
    """One evaluation trace, split into the CANDIDATE TASK and the scorer subtree."""

    task: LlmMetrics
    scorer: LlmMetrics


def _eval_metrics_by_trace(rows) -> dict[str, EvalTraceMetrics]:
    """Per-trace model-call metrics, kept apart for the task and for the scorer subtree.

    An evaluation trace is ``EVALUATION(root) -> TASK -> SCORER`` (see the SDK eval
    engine). A scorer can itself call an LLM — an ``llm_judge`` self-instruments its
    model call, and a hand-rolled ``@scorer`` function may call a provider directly —
    and that LLM span lands in the SAME trace under the SCORER span. Folding it into the
    result would over-report what it costs to run the CANDIDATE, so a SCORER span and its
    whole subtree are the scorer's, and every other span is the task's. ``task`` is the
    candidate alone; ``scorer`` is what grading it cost.

    That split is why tokens are derived HERE rather than summed off the trace: an
    llm_judge's prompt and completion tokens are the judge's own accounting, and are a
    different number from the system under test's. Summing the trace naively would
    silently bill the candidate for grading itself.

    Calls, tokens, LLM time and cost count each model call once. A model-call span (LLM or
    DECISION) wraps a call only when that call is reached without passing a TOOL or AGENT
    span. A span that wraps a call is not a call of its own: two instrumentors on one call
    (LangChain's ChatOpenAI span around the OpenAI client's span) count once, and a step
    around several calls (``agent_step``) counts as those calls. A call beneath a tool or an
    agent is another call, made while the span above it stayed open (Google ADK runs its
    tools and sub-agents that way), so that span is a call of its own if it reported usage
    or a price, and isn't counted if it reported neither. The LLM time of a call left open
    this way leaves out the moments a call beneath it was running, which are that call's.

    A model-call span's own cost counts if it is a call or the ancestor one borrows from
    (below). The cost of a step around several calls is one price for all of them. It adds
    nothing when each of them has a price. When one has none, the step adds what its cost
    exceeds the cost it wraps by, so the money isn't lost, and the call stays unpriced. The
    cost of a tool or an agent beneath the step is apart from it, as their calls are.

    A cost on any other span is part of ``cost`` too, as it is of the trace's own total,
    but the span is not a call and is neither counted nor priced as one. A TOOL's cost is
    the tool's own price, so all of it is added. Any other span (an agent, a step, the task
    itself) may report a total that already covers the spans beneath it, so it adds only
    what its cost exceeds theirs by.

    A call borrows only from its sole wrapper: the nearest model-call ancestor in its part,
    provided that ancestor wraps this call and no other. An ancestor around several calls
    has a total for all of them, so it is never borrowed from. Tokens and cost are borrowed
    separately:

    - Tokens: a counted call that reported no usage takes its sole wrapper's tokens, if
      that wrapper reported usage. Streaming often leaves the client span without usage
      while the framework span around it has it. A call that reported usage keeps its own.
    - Cost: a counted call with no cost of its own takes its sole wrapper's cost, whether
      or not it reported tokens. A framework span can name a model the catalog prices
      where the client span names one it doesn't.

    Ingest estimates the tokens of most spans that reported none from their text, and
    prices the estimate unless the span reported its cost. A call's estimated tokens give
    way to the ones its sole wrapper reported, and its estimated price gives way to its sole
    wrapper's cost. An estimated price never stands beside reported tokens, and a wrapper's
    estimate is never lent. A cost the span reported is kept whatever its tokens are (see
    ``_price_is_estimated``). Only the sole wrapper is asked: an estimate stands when the
    figures were reported further up, or on a step around several calls.

    A cost of 0 on a span with no tokens at all is not a price (see ``_price``), on the
    call and on the wrapper alike. Such a call takes its sole wrapper's cost, or, with no
    wrapper, stays unpriced.

    A call is priced when it ends up with a cost.

    The two parts are worked out apart, as if the link from each scorer subtree to its
    parent were cut, so a judge call never hides or borrows from a task span above its
    SCORER.

    ``rows`` are ``(trace_id, span_id, parent_span_id, span_kind, cost, input_tokens,
    output_tokens, total_tokens, span_start_time, span_end_time, usage_details,
    model_name)``. A span row that appears more than once is one span. A part with no model
    call folds to all-zero.
    """
    per_trace: dict[str, dict] = defaultdict(
        lambda: {"children": defaultdict(list), "parents": {}, "spans": {}}
    )
    for (
        trace_id,
        span_id,
        parent_span_id,
        span_kind,
        cost,
        input_tokens,
        output_tokens,
        total_tokens,
        span_start_time,
        span_end_time,
        usage_details,
        model_name,
    ) in rows:
        t = per_trace[trace_id]
        t["spans"][span_id] = {
            "kind": span_kind,
            "cost": cost,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "total_tokens": total_tokens,
            # Ingest fills this map whenever the span reported its tokens, and leaves it
            # empty when it estimated them.
            "reported": bool(usage_details),
            "model": model_name,
            "start": span_start_time,
            "end": span_end_time,
        }
        if parent_span_id:
            t["children"][parent_span_id].append(span_id)
            t["parents"][span_id] = parent_span_id

    result: dict[str, EvalTraceMetrics] = {}
    for trace_id, t in per_trace.items():
        in_scorer: set[str] = set()
        stack = [sid for sid, sp in t["spans"].items() if sp["kind"] == SpanKind.SCORER]
        while stack:
            sid = stack.pop()
            if sid in in_scorer:
                continue
            in_scorer.add(sid)
            stack.extend(t["children"].get(sid, ()))

        # Each span's parent within its own part. Only a scorer subtree's top span has a
        # parent in the other part, so cutting those links keeps every walk below in one.
        parents = {
            sid: parent
            for sid, parent in t["parents"].items()
            if (sid in in_scorer) == (parent in in_scorer)
        }

        # One bottom-up pass over the tree: a span is taken once all its children have
        # been, and hands its totals to its parent, so the work grows with the number of
        # spans and not with spans times depth. ``calls_under`` is how many calls a span
        # wraps, so a usage-less call only borrows from an ancestor whose usage is that
        # call's alone. ``above_a_call`` also has the spans whose calls are all beneath a
        # tool or an agent. ``children_first`` keeps the order the spans were taken in, for
        # the steps below.
        spans = t["spans"]
        calls: set[str] = set()
        calls_under: dict[str, int] = defaultdict(int)
        above_a_call: set[str] = set()
        children_first: list[str] = []
        children_left = dict.fromkeys(spans, 0)
        for parent in parents.values():
            if parent in children_left:
                children_left[parent] += 1
        ready = [sid for sid, left in children_left.items() if not left]
        while ready:
            sid = ready.pop()
            children_first.append(sid)
            sp = spans[sid]
            if (
                sp["kind"] in _MODEL_CALL_KINDS
                and not calls_under[sid]
                and (sid not in above_a_call or _has_usage(sp) or _price(sp) is not None)
            ):
                calls.add(sid)
            parent = parents.get(sid)
            if parent is None:
                continue
            if sid in calls:
                calls_under[parent] += 1
            elif sp["kind"] not in _NESTED_WORK_KINDS:
                calls_under[parent] += calls_under[sid]
            if sid in calls or sid in above_a_call:
                above_a_call.add(parent)
            if parent in children_left:
                children_left[parent] -= 1
                if not children_left[parent]:
                    ready.append(parent)

        # A span still waiting on a child sits on a loop of parent links, which no tracer
        # sends but a project can. Every span of a loop is above the whole loop and all
        # that hangs off it, itself included, so each takes the loop's calls and none of
        # them is a call of its own.
        for sid, left in children_left.items():
            if not left:
                continue
            loop = [sid]
            while parents[loop[-1]] != sid:
                loop.append(parents[loop[-1]])
            children_first.extend(loop)
            calls_on_loop = sum(calls_under[s] for s in loop)
            for s in loop:
                children_left[s] = 0
                calls_under[s] = calls_on_loop

        # The calls nearest beneath each call. Every span is taken after its parent here, so
        # the parent's nearest call above is known.
        call_above: dict[str, str | None] = {}
        within: dict[str, list[dict]] = defaultdict(list)
        for sid in reversed(children_first):
            parent = parents.get(sid)
            above = parent if parent in calls else call_above.get(parent)
            call_above[sid] = above
            if sid in calls and above is not None:
                within[above].append(spans[sid])

        task, scorer = LlmMetrics(), LlmMetrics()
        call_costs: dict[str, float] = {}
        for sid, sp in spans.items():
            # Token counts and call/latency/cost accounting are model-call-span facts.
            # Keying them on span_kind rather than "has tokens" keeps llm_calls honest for
            # a model call whose provider reported no usage.
            if sid not in calls:
                continue
            part = scorer if sid in in_scorer else task
            part.llm_calls += 1
            wrapper = _sole_wrapper(sid, spans, parents, calls_under)
            # Tokens and cost are borrowed separately: a call can report tokens without a
            # price, or a price without tokens.
            usage = sp
            if wrapper is not None and _reported_usage(wrapper) and not _reported_usage(sp):
                usage = wrapper
            part.prompt_tokens += int(usage["input_tokens"] or 0)
            part.completion_tokens += int(usage["output_tokens"] or 0)
            part.total_tokens += int(usage["total_tokens"] or 0)
            cost = None if _price_is_estimated(sp) else _price(sp)
            if cost is None and wrapper is not None and not _price_is_estimated(wrapper):
                cost = _price(wrapper)
            if cost is None and usage is sp:
                cost = _price(sp)
            if cost is not None:
                call_costs[sid] = cost
                part.priced_llm_calls += 1
            part.llm_duration_ms += _own_ms(sp, within[sid])

        # What is already billed beneath each span in its part. ``wrapped_cost`` leaves out
        # what lies beneath a tool or an agent, and ``wraps_unpriced`` has the spans that
        # wrap a call still without a price.
        cost_under: dict[str, float] = defaultdict(float)
        wrapped_cost: dict[str, float] = defaultdict(float)
        wraps_unpriced: set[str] = set()
        for sid in children_first:
            sp = spans[sid]
            price = _price(sp)
            billed = price or 0.0
            unpriced = sid in wraps_unpriced
            if sid in calls:
                billed = call_costs.get(sid, 0.0)
                unpriced = sid not in call_costs
            elif sp["kind"] in _MODEL_CALL_KINDS:
                billed = max(0.0, billed - wrapped_cost[sid]) if unpriced else 0.0
                unpriced = unpriced and price is None
            elif sp["kind"] != SpanKind.TOOL:
                billed = max(0.0, billed - cost_under[sid])
            part = scorer if sid in in_scorer else task
            part.cost += billed
            parent = parents.get(sid)
            if parent is None:
                continue
            cost_under[parent] += cost_under[sid] + billed
            if sp["kind"] not in _NESTED_WORK_KINDS:
                wrapped_cost[parent] += wrapped_cost[sid] + billed
                if unpriced:
                    wraps_unpriced.add(parent)

        result[trace_id] = EvalTraceMetrics(task=task, scorer=scorer)
    return result


def _own_ms(call: dict, within: list[dict]) -> int:
    """The call's duration, less what the calls ``within`` it cover of it, each moment once.
    Sub-agents can run at the same time, and can outlive the call that started them.

    An unfinished span has no end time; it contributes no duration rather than being treated
    as instantaneous, and covers nothing."""
    if call["start"] is None or call["end"] is None:
        return 0
    own = call["end"] - call["start"]
    covered_to = call["start"]
    finished = [c for c in within if c["start"] is not None and c["end"] is not None]
    for inner in sorted(finished, key=lambda c: c["start"]):
        start, end = max(inner["start"], covered_to), min(inner["end"], call["end"])
        if end > start:
            own -= end - start
            covered_to = end
    return max(0, round(own.total_seconds() * 1000))


def _has_usage(span: dict) -> bool:
    """Whether the span has tokens, reported or estimated."""
    return any(span[k] for k in ("input_tokens", "output_tokens", "total_tokens"))


def _reported_usage(span: dict) -> bool:
    return span["reported"] and _has_usage(span)


def _price_is_estimated(span: dict) -> bool:
    """Whether the span's cost is the price ingest gave the tokens it estimated, and not a
    cost the span reported.

    The row doesn't say which, but ingest prices an estimate from the two token counts it
    stores, so a cost the estimate doesn't come to was reported, a 0 included. Where the
    catalog's price for the model has changed since, an estimate's price no longer matches
    and is kept as if it had been reported.

    A span whose response reported Fast or Flex has its estimate priced on that tier. The
    columns read here leave out the metadata ingest records the tier in, so each tier's
    estimate is tried after Standard's."""
    if span["reported"] or not _has_usage(span) or span["cost"] is None:
        return False
    from worker.tokens.pricing import estimated_cost

    model = span["model"] or ""
    tokens = (int(span["input_tokens"] or 0), int(span["output_tokens"] or 0))
    estimates = (
        estimated_cost(model, *tokens, service_tier=tier) for tier in (None, "priority", "flex")
    )
    # The column keeps nine decimals and cuts off the rest.
    return any(e is not None and abs(float(span["cost"]) - e) < 2e-9 for e in estimates)


def _price(span: dict) -> float | None:
    """The span's cost if it is a real price, else None.

    A cost of 0 on a span with no tokens at all is missing telemetry, not a free call:
    ingest prices a call with no usage and no captured text from zero tokens, and a priced
    model then stores exactly 0. A 0 on a span with tokens is a real price.
    """
    cost = span["cost"]
    if cost is None or (not cost and not _has_usage(span)):
        return None
    return float(cost)


def _sole_wrapper(sid: str, spans: dict, parents: dict, calls_under: dict) -> dict | None:
    """The nearest model-call ancestor of counted call ``sid`` when that ancestor wraps
    only this call, else None. ``parents`` maps each span to its parent in the same part
    of the trace, so the ancestor is never the other part's.

    The walk passes only spans that wrap this call alone and stops at the first that wraps
    more, so no span is passed for two calls, and the walks for every call in a trace take
    one step per span between them."""
    parent = parents.get(sid)
    seen: set[str] = set()
    while parent is not None and parent not in seen and calls_under[parent] == 1:
        seen.add(parent)
        kind = spans[parent]["kind"] if parent in spans else None
        if kind in _MODEL_CALL_KINDS:
            # The nearest model-call ancestor decides; nothing above it is this call's alone.
            return spans[parent]
        if kind in _NESTED_WORK_KINDS:
            return None
        parent = parents.get(parent)
    return None


# The metric columns are Postgres INTEGER. A value outside that range raises inside the
# batch's transaction and rolls back every trace's cost and stamp with it, so the same
# rows fail again on every tick. One bad span is enough: a start time of 0 puts
# llm_duration_ms near 1.7e12. Call counts can't get there: each is at most the trace's
# span rows, which this worker holds in memory.
_PG_INT4_MAX = 2_147_483_647


def _int4_or_none(value: int, column: str, project_id: str, trace_id: str) -> int | None:
    """Return ``value`` if it fits a Postgres INTEGER, else None (stored as NULL)."""
    if 0 <= value <= _PG_INT4_MAX:
        return value
    # The result rows are keyed by (project_id, trace_id), so naming both lets the NULL be
    # traced back to the row and the span that produced it.
    logger.warning(
        "eval cost derivation: %s=%d is out of INTEGER range for project %s trace %s, storing NULL",
        column,
        value,
        project_id,
        trace_id,
    )
    return None


_PG_POOL = None
_PG_POOL_LOCK = threading.Lock()


def _get_pg_pool():
    """A lazily-created, thread-safe Postgres connection pool for the worker.

    Cost derivation runs once per eval-bearing batch; opening a fresh
    ``psycopg2.connect`` each time is pure connection churn. A small module-level
    ``ThreadedConnectionPool`` reuses connections across batches within a worker process.
    """
    global _PG_POOL
    if _PG_POOL is None:
        with _PG_POOL_LOCK:
            if _PG_POOL is None:
                from psycopg2 import pool as _pg_pool

                from shared.config import settings

                _PG_POOL = _pg_pool.ThreadedConnectionPool(
                    1, 8, settings.database_url, connect_timeout=5
                )
    return _PG_POOL


# Write at most once per 30s of receive time, so a busy project doesn't rewrite its row on every batch.
# The stored time can trail the latest batch by up to 30s, the same as the workspace tables' refresh.
_INGESTION_WRITE_INTERVAL = timedelta(seconds=30)


def _record_project_ingestion(project_id: str, received_at: datetime) -> None:
    """Advance a project's ingestion time without regressing on retries or older batches.

    A busy project writes its row at most once per 30 seconds of receive time.

    The caller handles failures as advisory bookkeeping; this function owns transaction cleanup.

    Args:
        project_id (str): The project whose customer telemetry was successfully stored.
        received_at (datetime): Server receive time of the batch, in UTC.

    Returns:
        None: The timestamp has been committed.
    """
    # Prisma stores these dates as UTC timestamp-without-time-zone values.
    timestamp = to_utc_naive(received_at)
    pool = _get_pg_pool()
    conn = pool.getconn()
    broken = False
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                """
                    SET LOCAL statement_timeout = '5s';
                    UPDATE projects
                    SET last_ingested_at = %s
                    WHERE id = %s AND delete_time IS NULL
                      AND (last_ingested_at IS NULL OR last_ingested_at < %s)
                """,
                (timestamp, project_id, timestamp - _INGESTION_WRITE_INTERVAL),
            )
        conn.commit()
    except Exception:
        broken = True
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    finally:
        pool.putconn(conn, close=broken)


def _update_eval_result_costs(project_id: str, trace_ids: set[str], ch_client) -> None:
    """Denormalize each evaluation trace's CANDIDATE-TASK cost onto its EvaluationResult.

    The SDK doesn't report per-case cost, so we derive it from the costs on the trace's
    spans, scoped to the candidate task (the scorer subtree is kept apart — see
    ``_eval_metrics_by_trace`` for why). This lets the runs table read ``result.cost``
    directly. The scorer subtree's own cost and call count are stored beside it, with how
    many calls in each part carried a price, so a run can tell judge overhead and unpriced
    calls apart from the candidate's cost.

    The priced-call counts and ``scorer_llm_calls`` are real counts, 0 included, written
    for every result whose trace had spans; a result whose trace had none is only stamped,
    so NULL there with ``scorer_metrics_derived_at`` set means no spans were found, or a
    result from before these columns.
    ``scorer_cost`` is NULL when no scorer call was priced and no other scorer span
    reported a cost, else the real sum (0 allowed).

    These columns have their own marker, ``scorer_metrics_derived_at``. The comment on the
    stamp below says how the three markers let the backfill find a row an older worker
    wrote last.

    Idempotent + self-healing: recomputed on every batch, so late-arriving spans
    correct the total in BOTH directions. That two-way property is the point — under
    ``BatchSpanProcessor`` a parent exports after its children, so a scorer's LLM child
    routinely lands in an earlier batch than the SCORER span itself. In that window
    nothing seeds the exclusion set and the total is over-reported; the next batch brings
    the SCORER and the recomputed total drops. Skipping the write whenever the new total
    is 0 would freeze that over-report permanently, so the write is unconditional and
    ``NULLIF`` preserves the "a cost-less trace leaves ``cost`` NULL" intent instead.

    Ingest re-derives only for a batch that holds an eval-kind span, so a late batch of
    LLM spans alone (processed after the batch with the TASK, on another worker or after
    a retry) does not correct it here. Each write records how many spans it was taken
    over in ``derived_span_count``, and ``backfill_eval_result_costs`` re-derives a
    result whose trace has gained spans since.

    LIMITATION — this is driven entirely off ingest, so it self-heals only for late
    SPANS, not for a late RESULT ROW. The two writers are independent: spans arrive
    SDK -> BatchSpanProcessor -> S3 -> Celery, while the ``evaluation_results`` row is
    POSTed from a different service. If every span batch for a trace is processed before
    its result row exists, the lookup below returns empty on each one and nothing ever
    revisits it — ``cost`` stays NULL despite fully-priced LLM spans sitting in
    ClickHouse. ``backfill_eval_result_costs`` closes that gap by re-running this
    derivation for not-yet-derived result rows; it keys off the ``cost_derived_at`` and
    ``scorer_metrics_derived_at`` markers stamped below (NOT ``cost IS NULL``), so a
    zero-cost trace settles after one pass instead of being re-swept forever.

    NOTE: once the SDK reports an authoritative per-result cost OR token counts, this
    derivation must DEFER to them rather than overwrite — it exists only because those
    per-result values are absent from the wire today. Derivation is a stand-in for a
    value the SDK may later report, never a competing source of truth for one it does.
    """
    if not trace_ids:
        return
    try:
        pg_pool = _get_pg_pool()
        conn = pg_pool.getconn()
    except Exception:
        logger.warning("eval cost derivation: no Postgres connection", exc_info=True)
        return
    broken = False
    try:
        with conn.cursor() as cur:
            # Only the batch's trace_ids that are evaluation results — bounded lookup.
            cur.execute(
                "SELECT DISTINCT trace_id FROM evaluation_results "
                "WHERE project_id = %s AND trace_id = ANY(%s)",
                (project_id, list(trace_ids)),
            )
            eval_trace_ids = [r[0] for r in cur.fetchall()]
            # No result rows yet for this batch's traces — nothing to write; the read
            # transaction is still ended by the commit below so the pooled connection
            # is handed back clean (not idle-in-transaction).
            if eval_trace_ids:
                # Pull the full span tree (not just cost-bearing spans) so the scorer
                # subtree can be identified and summed apart from the task.
                rows = ch_client.query(
                    "SELECT trace_id, span_id, parent_span_id, span_kind, cost,"
                    " input_tokens, output_tokens, total_tokens,"
                    " span_start_time, span_end_time, usage_details, model_name FROM spans FINAL"
                    " WHERE project_id = {pid:String} AND trace_id IN {ids:Array(String)}",
                    parameters={"pid": project_id, "ids": eval_trace_ids},
                ).result_rows

                # How many spans each trace's metrics were taken over, so the backfill
                # can tell when spans landed after this read (``_traces_with_new_spans``).
                span_ids: dict[str, set[str]] = defaultdict(set)
                for row in rows:
                    span_ids[row[0]].add(row[1])

                for trace_id, m in _eval_metrics_by_trace(rows).items():
                    task, scorer = m.task, m.scorer
                    int4 = partial(_int4_or_none, project_id=project_id, trace_id=trace_id)
                    # Written unconditionally — see the docstring. NULLIF keeps a genuinely
                    # cost-less (or model-call-less) trace at NULL rather than a misleading
                    # 0, while still letting an over-reported total be corrected
                    # back down. Every metric here shares that property, so they are written
                    # in one statement. The counts and scorer_cost take no NULLIF: their 0
                    # is real, and scorer_cost is NULL only when nothing there had a cost.
                    cur.execute(
                        "UPDATE evaluation_results SET cost = NULLIF(%s, 0),"
                        " prompt_tokens = NULLIF(%s, 0), completion_tokens = NULLIF(%s, 0),"
                        " total_tokens = NULLIF(%s, 0), llm_calls = NULLIF(%s, 0),"
                        " llm_duration_ms = NULLIF(%s, 0), priced_llm_calls = %s,"
                        " scorer_cost = %s, scorer_llm_calls = %s,"
                        " scorer_priced_llm_calls = %s, derived_span_count = %s,"
                        " update_time = now()"
                        " WHERE project_id = %s AND trace_id = %s",
                        (
                            task.cost,
                            int4(task.prompt_tokens, "prompt_tokens"),
                            int4(task.completion_tokens, "completion_tokens"),
                            int4(task.total_tokens, "total_tokens"),
                            task.llm_calls,
                            int4(task.llm_duration_ms, "llm_duration_ms"),
                            task.priced_llm_calls,
                            scorer.cost if scorer.priced_llm_calls or scorer.cost else None,
                            scorer.llm_calls,
                            scorer.priced_llm_calls,
                            len(span_ids[trace_id]),
                            project_id,
                            trace_id,
                        ),
                    )
                # Mark EVERY examined result row as derivation-attempted — a state distinct
                # from `cost IS NULL`, so a zero-cost trace (NULLIF above) or one whose
                # spans never landed settles instead of being re-swept by the backfill
                # forever. Ingest never filters on these columns, so the late-SPAN
                # self-healing above is unaffected. ``backfill_eval_result_costs`` reads
                # them, and so does the run read (frontend/ui/src/lib/eval/run-read.ts),
                # which splits a run's results into processed and pending by
                # ``scorer_metrics_derived_at``.
                #
                # One marker per set of derived columns, because older workers write a
                # subset during a deploy. A worker from before the LLM metrics stamps
                # `cost_derived_at` only, and one from before the scorer split stamps
                # `metrics_derived_at` too but never `scorer_metrics_derived_at`.
                #
                # `now()` is the transaction's start time, so this statement gives the
                # three markers one value, and they are equal when this derivation wrote
                # the row last. A row an older worker handled before it reads
                # `scorer_metrics_derived_at IS NULL`. A row it rewrote after it carries
                # that worker's own time in the markers it stamps, so they differ from
                # `scorer_metrics_derived_at`. The backfill selects both kinds and derives
                # them again here. A row from before the marker's migration reads
                # 1970-01-01, which the backfill leaves alone, so its stored cost isn't
                # rewritten. Late spans still derive it here and replace that value.
                cur.execute(
                    "UPDATE evaluation_results SET cost_derived_at = now(),"
                    " metrics_derived_at = now(), scorer_metrics_derived_at = now()"
                    " WHERE project_id = %s AND trace_id = ANY(%s)",
                    (project_id, eval_trace_ids),
                )
        conn.commit()
    except Exception:
        broken = True
        # rollback() on an already-dead connection can itself raise; swallow that so the
        # finally still runs and the poisoned connection is evicted, not recycled.
        try:
            conn.rollback()
        except Exception:
            logger.warning("eval cost derivation: rollback failed", exc_info=True)
        logger.warning("eval cost derivation failed", exc_info=True)
    finally:
        # Close (evict) a connection that errored rather than return a possibly-broken
        # handle to the pool for the next borrower to trip over.
        pg_pool.putconn(conn, close=broken)


#: How long after a derivation the backfill still looks for spans it missed. A late batch
#: is one processed after its sibling, by a second worker or after a retry (the backoff
#: totals under a minute), so it lands within minutes of the derivation.
_RECHECK_WINDOW = "1 hour"

#: The most pages of ``batch_size`` derived results one backfill run rechecks.
_RECHECK_MAX_PAGES = 20


def _recently_derived(cur, batch_size: int) -> dict[str, dict[str, int]]:
    """Each trace derived within ``_RECHECK_WINDOW``, by project, with the fewest spans
    any of its results was derived over.

    Paged newest first on ``(cost_derived_at, id)``, so a run sees every result in the
    window rather than only the newest ``batch_size``, up to ``_RECHECK_MAX_PAGES``
    pages. A result from before ``derived_span_count`` reads 0, so it is derived once
    more if its trace has spans. Backed by ``ix_eval_result_recheck``.
    """
    seen: dict[str, dict[str, int]] = defaultdict(dict)
    after: tuple | None = None
    for _ in range(_RECHECK_MAX_PAGES):
        keyset = " AND (cost_derived_at, id) < (%s, %s)" if after else ""
        cur.execute(
            "SELECT id, project_id, trace_id, derived_span_count, cost_derived_at"
            " FROM evaluation_results"
            f" WHERE cost_derived_at > now() - interval '{_RECHECK_WINDOW}'"
            f" AND trace_id IS NOT NULL{keyset}"
            " ORDER BY cost_derived_at DESC, id DESC"
            " LIMIT %s",
            (*(after or ()), batch_size),
        )
        page = cur.fetchall()
        for _id, project_id, trace_id, count, _derived_at in page:
            traces = seen[project_id]
            traces[trace_id] = min(traces.get(trace_id, count or 0), count or 0)
        if len(page) < batch_size:
            break
        after = (page[-1][4], page[-1][0])
    else:
        logger.warning(
            "eval cost backfill: more than %d results derived within %s; rechecked the newest",
            _RECHECK_MAX_PAGES * batch_size,
            _RECHECK_WINDOW,
        )
    return seen


def _traces_with_new_spans(
    ch_client, project_id: str, seen: dict[str, int], batch_size: int
) -> set[str]:
    """The traces that now hold more spans than their last derivation read.

    ``seen`` maps a trace to ``derived_span_count``. Distinct span ids, so a span stored
    twice by a retried batch counts once, as in the derivation's FINAL read.
    """
    stale: set[str] = set()
    ids = list(seen)
    for start in range(0, len(ids), batch_size):
        rows = ch_client.query(
            "SELECT trace_id, uniqExact(span_id) FROM spans"
            " WHERE project_id = {pid:String} AND trace_id IN {ids:Array(String)}"
            " GROUP BY trace_id",
            parameters={"pid": project_id, "ids": ids[start : start + batch_size]},
        ).result_rows
        stale.update(trace_id for trace_id, count in rows if count > seen[trace_id])
    return stale


@app.task(name="worker.ingest_tasks.backfill_eval_result_costs")
def backfill_eval_result_costs(batch_size: int = 500) -> dict:
    """Reconcile eval-result costs that ingest could not fill.

    Cost is normally derived at span-ingest, but a result row that COMMITS AFTER its spans
    were already processed is never revisited (see the LIMITATION note on
    ``_update_eval_result_costs``) and stays ``cost = NULL`` despite priced LLM spans
    sitting in ClickHouse. This periodic sweep re-runs that same derivation for recent
    NOT-YET-DERIVED results (``cost_derived_at IS NULL``), grouped by project. Because
    derivation stamps ``cost_derived_at`` regardless of the resulting cost, a zero-cost
    trace settles after one pass instead of being re-swept forever; bounded to
    ``batch_size`` newest-first rows within a recent window (backed by the partial index
    ``ix_eval_result_cost_backfill``), the next run picks up any remainder.

    The same sweep re-derives, at any age, every result created since the scorer columns
    were added that this derivation did not write last (the marker rule is on the stamp in
    ``_update_eval_result_costs``). Each derivation stamps whatever it finds, so once no
    older worker runs, each pass shrinks that set by up to ``batch_size`` rows until it is
    empty. Results from before the columns keep the cost they have.

    It also re-derives a result derived within ``_RECHECK_WINDOW`` whose trace now holds
    more spans than that derivation read: a batch of LLM spans processed after the batch
    with the TASK span carries no eval-kind span, so ingest does not re-derive for it.

    Requires a Celery *beat* process to be scheduled (see ``celery_app.beat_schedule``).
    """
    from collections import defaultdict

    from db.clickhouse.client import get_clickhouse_client

    try:
        pg_pool = _get_pg_pool()
        conn = pg_pool.getconn()
    except Exception:
        logger.warning("eval cost backfill: no Postgres connection", exc_info=True)
        return {"projects": 0, "traces": 0}
    rows: list = []
    recheck: dict[str, dict[str, int]] = {}
    broken = False
    try:
        with conn.cursor() as cur:
            # Candidates are NOT-YET-DERIVED results (cost_derived_at IS NULL), not
            # `cost IS NULL` — the latter also matches zero-cost traces that were already
            # derived, which would be re-swept every tick and could starve a genuinely
            # late row behind them. ORDER BY create_time DESC processes the newest (most
            # likely still-arriving) candidates first so no row is indefinitely skipped;
            # the recent-window bound keeps the scan on the partial index small. See
            # migration ``ix_eval_result_cost_backfill``.
            cur.execute(
                "SELECT project_id, trace_id FROM evaluation_results "
                "WHERE cost_derived_at IS NULL AND trace_id IS NOT NULL "
                "AND create_time > now() - interval '7 days' "
                "ORDER BY create_time DESC "
                "LIMIT %s",
                (batch_size,),
            )
            rows = list(cur.fetchall())
            # Results that the scorer split was never derived for, or that an older worker
            # rewrote after it was, but none from before the split's migration, which marked
            # those 1970-01-01. A separate query so each selection stays on its own partial
            # index and a backlog of one cannot take the other's batch.
            # The markers are compared with <>, not >: an older worker stamps its own
            # transaction's start time, which can be earlier than the time a derivation
            # here stamped even when the older worker wrote last. The WHERE is the
            # predicate of `ix_eval_result_scorer_metrics_backfill` term for term, so the
            # planner can prove the index covers it.
            cur.execute(
                "SELECT project_id, trace_id FROM evaluation_results "
                "WHERE (scorer_metrics_derived_at IS NULL"
                " OR (scorer_metrics_derived_at <> TIMESTAMP '1970-01-01'"
                " AND (cost_derived_at <> scorer_metrics_derived_at"
                " OR metrics_derived_at <> scorer_metrics_derived_at)))"
                " AND trace_id IS NOT NULL "
                "ORDER BY create_time DESC "
                "LIMIT %s",
                (batch_size,),
            )
            rows.extend(cur.fetchall())
            recheck = _recently_derived(cur, batch_size)
        conn.commit()
    except Exception:
        broken = True
        try:
            conn.rollback()
        except Exception:
            logger.warning("eval cost backfill: rollback failed", exc_info=True)
        logger.warning("eval cost backfill query failed", exc_info=True)
        rows = []
        recheck = {}
    finally:
        pg_pool.putconn(conn, close=broken)

    by_project: dict[str, set[str]] = defaultdict(set)
    for project_id, trace_id in rows:
        by_project[project_id].add(trace_id)
    if not by_project and not recheck:
        return {"projects": 0, "traces": 0}

    ch_client = get_clickhouse_client()
    for project_id, seen in recheck.items():
        try:
            by_project[project_id] |= _traces_with_new_spans(
                ch_client, project_id, seen, batch_size
            )
        except Exception:
            logger.warning(
                "eval cost backfill: span recheck failed for project %s", project_id, exc_info=True
            )
    by_project = {p: ids for p, ids in by_project.items() if ids}
    if not by_project:
        return {"projects": 0, "traces": 0}
    traces = 0
    for project_id, trace_ids in by_project.items():
        _update_eval_result_costs(project_id, trace_ids, ch_client)
        traces += len(trace_ids)
    logger.info(
        "eval cost backfill: reconciled %d trace(s) across %d project(s)", traces, len(by_project)
    )
    return {"projects": len(by_project), "traces": traces}


def _quarantine_on_failure(self, exc, task_id, args, kwargs, einfo) -> None:
    """Move the batch to events/failed/; Celery calls this only once a task fails for good."""
    from rest.services.s3 import get_s3_service
    from worker.ingest_quarantine import quarantine_batch

    # A raising on_failure makes Celery run it again with this error, so log instead.
    try:
        # Celery passes the arguments as the task was queued: by keyword or by position.
        s3_key = kwargs["s3_key"] if "s3_key" in kwargs else args[0]
        quarantine_batch(get_s3_service(), s3_key)
    except Exception:
        logger.error("Could not quarantine the batch of task %s", task_id, exc_info=True)


@app.task(
    bind=True,
    autoretry_for=(Exception,),
    # Stored bytes that don't decode fail the same way on every attempt.
    dont_autoretry_for=(UndecodableBatchError,),
    retry_backoff=True,
    retry_backoff_max=600,  # Max 10 minutes between retries
    max_retries=5,
    on_failure=_quarantine_on_failure,
)
def process_s3_traces(self, s3_key: str, project_id: str, received_at: str | None = None) -> dict:
    """Process OTEL traces from S3 and insert into ClickHouse.

    This task:
    1. Downloads the staged batch from S3 and loads it as OTLP JSON, decoding a
       ``.pb`` or ``.pb.gz`` body first
    2. Transforms it to ClickHouse format
    3. Batch inserts traces and spans

    Args:
        s3_key: S3 key of the staged batch; its suffix names the format
        project_id: Project ID for the traces
        received_at: ISO-8601 UTC time the API received the batch. The inserted
            spans and root-bearing traces are versioned by it, so a batch sent later
            wins over one sent earlier whatever order they are processed in. A task
            queued without it versions them by insert time

    Returns:
        Dict with counts of inserted traces and spans
    """
    # Import here to avoid circular imports and ensure fresh connections
    from db.clickhouse.client import get_clickhouse_client
    from rest.services.s3 import get_s3_service
    from worker.otel_transform import transform_otel_to_clickhouse

    logger.info(f"Processing S3 traces: {s3_key} for project {project_id}")

    try:
        # 1. Download from S3
        s3_service = get_s3_service()
        otel_data = load_staged_batch(s3_service, s3_key)
        logger.debug(f"Downloaded OTEL data from {s3_key}")

        # 2. Transform to ClickHouse format
        traces, spans = transform_otel_to_clickhouse(otel_data, project_id)
        logger.info(f"Transformed {len(traces)} traces and {len(spans)} spans from {s3_key}")

        # Before anything reads the rows, so every reader sees references, not images.
        # Off unless ATTACHMENT_ENABLED is set; ATTACHMENT_PROJECT_IDS can narrow it.
        from shared.config import settings

        if settings.attachments.applies_to(project_id):
            from worker.attachment_extraction import extract_attachments

            extract_attachments(s3_service, project_id, traces, spans)

        root_bearing_trace_ids = {s["trace_id"] for s in spans if s.get("parent_span_id") is None}
        # None falls back to the insert time; #2863 removes this by storing it on the object.
        version = datetime.fromisoformat(received_at) if received_at else None

        # 3. Insert into ClickHouse
        if traces or spans:
            ch_client = get_clickhouse_client()

            if traces:
                # Only insert a trace record if this batch contains the root span
                # OR the trace is genuinely new (no existing ClickHouse record).
                # Intermediate batches without the root span must not overwrite a
                # correctly-named trace record with a wrong name.
                trace_records_missing_root = [
                    t for t in traces if t["trace_id"] not in root_bearing_trace_ids
                ]
                if trace_records_missing_root:
                    ids = [t["trace_id"] for t in trace_records_missing_root]
                    # project_id is the sort-key prefix, and trace_id carries no skip
                    # index — so without this predicate the probe cannot prune and
                    # becomes a FINAL scan of every project in the table to answer a
                    # question about one. Still O(project), not O(batch): nothing
                    # bounds trace_start_time here.
                    result = ch_client.query(
                        "SELECT DISTINCT trace_id FROM traces FINAL"
                        " WHERE project_id = {project_id:String}"
                        " AND trace_id IN {ids:Array(String)}",
                        parameters={"ids": ids, "project_id": project_id},
                    )
                    existing_ids = {row[0] for row in result.result_rows}
                    traces = [
                        t
                        for t in traces
                        if t["trace_id"] in root_bearing_trace_ids
                        or t["trace_id"] not in existing_ids
                    ]

                if traces:
                    for t in traces:
                        t["ch_update_time"] = (
                            version
                            if t["trace_id"] in root_bearing_trace_ids
                            else PLACEHOLDER_TRACE_VERSION
                        )
                    ch_client.insert_traces_batch(traces)
                    logger.info(f"Inserted {len(traces)} traces into ClickHouse")

            if spans:
                # Copies, so the spans published to the live view below don't gain the field.
                ch_client.insert_spans_batch([{**s, "ch_update_time": version} for s in spans])
                logger.info(f"Inserted {len(spans)} spans into ClickHouse")

                # Denormalize eval-trace cost onto EvaluationResult (runs-table Cost).
                #
                # Gated on the batch actually containing evaluation spans. The batch
                # already knows the answer in memory (otel_transform set is_evaluation
                # from the span kind), so gating costs nothing — whereas calling
                # unconditionally puts a Postgres connect + round trip on the main
                # product's ingest hot path, per S3 object, per worker, only to learn
                # "no eval results" for the >99% of batches that carry ordinary traces.
                eval_trace_ids = {s["trace_id"] for s in spans if s.get("is_evaluation")}
                if eval_trace_ids:
                    try:
                        _update_eval_result_costs(project_id, eval_trace_ids, ch_client)
                    except Exception as e:
                        logger.error(f"eval cost derivation errored: {e}", exc_info=True)

        # Trigger detector runs (fire-and-forget, non-blocking). The batch that
        # carries a trace's root span triggers detection exactly once — a Redis
        # lock keyed on (project, trace) dedups against ingest-task retries and
        # duplicate root delivery. Batches without the root span are ignored
        # here; the worker waits out the quiescence window before evaluating,
        # so late spans need no enqueue.
        if root_bearing_trace_ids:
            try:
                from worker.detector_tasks import enqueue_detector_runs

                enqueue_detector_runs(project_id, root_bearing_trace_ids)
            except Exception as e:
                logger.error(f"Failed to call detector tasks: {e}", exc_info=True)

        # 4. Publish to Redis for live trace streaming
        if spans:
            _publish_live_spans(spans, project_id)

        if traces or spans:
            # Record advisory activity after detection and live publication.
            try:
                _record_project_ingestion(project_id, version or datetime.now(UTC))
            except Exception:
                logger.error(
                    "Failed to record ingestion time for project %s from %s",
                    project_id,
                    s3_key,
                    exc_info=True,
                )

        # 5. Tell the web app this project received traces, at most once per UTC day:
        # the day the API received the batch, however long it waited in the queue.
        # Only a batch whose spans were written gets here. The report is queued as its
        # own task, retried on its own, and queuing it never raises.
        if spans:
            schedule_trace_activity_report(project_id, version)

        return {
            "s3_key": s3_key,
            "project_id": project_id,
            "traces": len(traces),
            "spans": len(spans),
        }

    except Exception as e:
        logger.error(f"Failed to process {s3_key}: {e}", exc_info=True)
        raise  # Re-raise to trigger Celery retry
