"""Build one OTLP trace per trial and make its usage count exactly once.

Harbor's own converter turns a trajectory into spans. It puts totals on agent spans AND
per-step values on LLM spans, and TraceRoot adopts the reported cost of every span that is
not an aggregate, so converter output must be normalized before it is sent.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Any

from harbor_atif2otel.convert import convert_trajectory
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue
from opentelemetry.proto.trace.v1.trace_pb2 import ResourceSpans, ScopeSpans, Span, Status

from .ids import trace_id_hex
from .jobdir import Trial

COST = "llm.cost.total"
TOK_PROMPT = "llm.token_count.prompt"
TOK_COMPLETION = "llm.token_count.completion"
TOK_TOTAL = "llm.token_count.total"
TOK_CACHE = "llm.token_count.prompt_details.cache_read"
KIND = "openinference.span.kind"
OP = "gen_ai.operation.name"
TOKEN_KEYS = (TOK_PROMPT, TOK_COMPLETION, TOK_TOTAL, TOK_CACHE)
COST_TOLERANCE = 1e-7


@dataclass
class BuiltTrace:
    request: ExportTraceServiceRequest
    trace_id: str
    span_count: int
    cost_total: float | None
    cost_case: str  # none | A | B | B-residual | B-conflict | fallback
    warnings: list[str] = field(default_factory=list)


def _get(span: Span, key: str) -> Any:
    for kv in span.attributes:
        if kv.key == key:
            which = kv.value.WhichOneof("value")
            return getattr(kv.value, which) if which else None
    return None


def _remove(span: Span, key: str) -> Any:
    value = _get(span, key)
    kept = [kv for kv in span.attributes if kv.key != key]
    del span.attributes[:]
    span.attributes.extend(kept)
    return value


def _set(span: Span, key: str, value: Any) -> None:
    _remove(span, key)
    av = AnyValue()
    if isinstance(value, bool):
        av.bool_value = value
    elif isinstance(value, int):
        av.int_value = value
    elif isinstance(value, float):
        av.double_value = value
    else:
        av.string_value = str(value)
    span.attributes.append(KeyValue(key=key, value=av))


def _sid(*parts: str) -> bytes:
    return hashlib.sha256(":".join(parts).encode()).digest()[:8]


def _ns(trial: Trial, which: str) -> int:
    t = trial.started_at if which == "start" else (trial.finished_at or trial.started_at)
    return int(t.timestamp() * 1_000_000_000) if t else 0


def _descendants(span_id: bytes, children: dict[bytes, list[Span]]) -> list[Span]:
    out: list[Span] = []
    stack = list(children.get(span_id, []))
    while stack:
        s = stack.pop()
        out.append(s)
        stack.extend(children.get(s.span_id, []))
    return out


def _fallback(trial: Trial) -> ResourceSpans:
    start, end = _ns(trial, "start"), _ns(trial, "end")
    span = Span(
        trace_id=bytes.fromhex(trace_id_hex(trial.uuid)),
        span_id=_sid(trial.uuid, "root"),
        name=trial.agent_name,
        kind=Span.SPAN_KIND_INTERNAL,
        start_time_unix_nano=start,
        end_time_unix_nano=max(start, end),
        status=Status(code=Status.STATUS_CODE_OK),
    )
    _set(span, KIND, "AGENT")
    if trial.model:
        _set(span, "llm.model_name", trial.model)
    _set(span, "input.value", trial.task_name)
    _set(span, "output.value", "no trajectory recorded for this trial")
    if trial.n_input_tokens is not None:
        _set(span, TOK_PROMPT, trial.n_input_tokens)
    if trial.n_output_tokens is not None:
        _set(span, TOK_COMPLETION, trial.n_output_tokens)
    if trial.n_cache_tokens is not None:
        _set(span, TOK_CACHE, trial.n_cache_tokens)
    return ResourceSpans(scope_spans=[ScopeSpans(spans=[span])])


def build_trace(trial: Trial) -> BuiltTrace:
    """Build one trial's OTLP trace so its Harbor cost is counted exactly once.

    Args:
        trial: the trial whose trajectory (or recorded usage) becomes the trace.

    Returns:
        The request, trace id, span count, cost total and cost case.
    """
    warnings: list[str] = []
    case = "none"
    if trial.trajectory:
        traj = dict(trial.trajectory)
        if trial.subagent_trajectories and not traj.get("subagent_trajectories"):
            traj["subagent_trajectories"] = trial.subagent_trajectories
        rs = convert_trajectory(traj, trace_seed=trial.uuid, service_name="harbor")
    else:
        rs = _fallback(trial)
        case = "fallback"
        warnings.append("no trajectory: minimal trace carries the trial's recorded usage")
    spans = [s for ss in rs.scope_spans for s in ss.spans]
    start_ns, end_ns = _ns(trial, "start"), _ns(trial, "end")
    for s in spans:  # deterministic times: Harbor's own, never import time
        if s.start_time_unix_nano == 0:
            s.start_time_unix_nano = start_ns
        s.end_time_unix_nano = max(s.end_time_unix_nano, s.start_time_unix_nano)
    children: dict[bytes, list[Span]] = {}
    for s in spans:
        if s.parent_span_id:
            children.setdefault(s.parent_span_id, []).append(s)
    roots = [s for s in spans if not s.parent_span_id]
    root = roots[0]
    # 1. Aggregates (agent, turn, subagent roots) that restate usage their LLM descendants
    #    already carry: keep the numbers as plain metadata and out of the usage attributes.
    for s in spans:
        if _get(s, KIND) == "LLM":
            continue
        desc = [d for d in _descendants(s.span_id, children) if _get(d, KIND) == "LLM"]
        if _get(s, COST) is not None and any(_get(d, COST) is not None for d in desc):
            _set(s, "harbor.reported_cost_total", _remove(s, COST))
            _set(s, OP, "invoke_agent")
        if any(_get(s, k) is not None for k in TOKEN_KEYS) and any(
            _get(d, TOK_PROMPT) is not None or _get(d, TOK_COMPLETION) is not None for d in desc
        ):
            for k in TOKEN_KEYS:
                v = _remove(s, k)
                if v is not None:
                    _set(s, "harbor." + k.rsplit(".", 1)[-1] + "_total", v)
            _set(s, OP, "invoke_agent")
    # 2. Make the trial's recorded cost appear exactly once.
    counted = [c for c in (_get(s, COST) for s in spans) if isinstance(c, (int, float))]
    s_total = float(sum(counted)) if counted else None
    t_total = trial.cost_usd
    if t_total is not None:
        if s_total is None:
            _set(root, COST, float(t_total))
            case = "fallback" if case == "fallback" else "A"
            _remove(root, OP)  # sole cost carrier: must not be treated as an aggregate
        elif abs(s_total - t_total) <= COST_TOLERANCE:
            has_breakdown = any(_get(x, KIND) == "LLM" and _get(x, COST) is not None for x in spans)
            if case != "fallback":
                case = "B" if has_breakdown else "A"
            if case == "A":
                _remove(root, OP)
        elif s_total < t_total:
            extra = Span(
                trace_id=root.trace_id,
                span_id=_sid(trial.uuid, "unattributed"),
                parent_span_id=root.span_id,
                name="unattributed usage",
                kind=Span.SPAN_KIND_INTERNAL,
                start_time_unix_nano=root.end_time_unix_nano,
                end_time_unix_nano=root.end_time_unix_nano,
                status=Status(code=Status.STATUS_CODE_OK),
            )
            _set(extra, KIND, "LLM")
            _set(extra, COST, float(t_total - s_total))
            rs.scope_spans[0].spans.append(extra)
            case = "B-residual"
            warnings.append("step costs sum below the trial cost; residual added as one span")
        else:
            case = "B-conflict"
            warnings.append(
                f"cost_conflict: step costs {s_total!r} exceed the trial cost {t_total!r}"
            )
    else:
        case = "none" if case != "fallback" else "fallback"
    # The trial cost is the authority. An LLM span with no reported cost would otherwise get a
    # list price derived from its tokens on top of it, so pin those to an explicit zero.
    if t_total is not None:
        for s in spans:
            if _get(s, KIND) == "LLM" and _get(s, COST) is None:
                _set(s, COST, 0.0)
    # 3. Trace-level facts
    if (start_ns, end_ns) != (0, 0):  # the root spans Harbor's own trial window
        root.start_time_unix_nano = start_ns
        root.end_time_unix_nano = max(end_ns, start_ns)
    _set(root, "harbor.trial_uuid", trial.uuid)
    _set(root, "harbor.task_name", trial.task_name)
    if trial.exceptions:
        root.status.code = Status.STATUS_CODE_ERROR
        root.status.message = ", ".join(trial.exception_types)[:500]
    all_spans = [s for ss in rs.scope_spans for s in ss.spans]
    final = [c for c in (_get(s, COST) for s in all_spans) if isinstance(c, (int, float))]
    request = ExportTraceServiceRequest(resource_spans=[rs])
    return BuiltTrace(
        request,
        trace_id_hex(trial.uuid),
        len(all_spans),
        float(sum(final)) if final else None,
        case,
        warnings,
    )
