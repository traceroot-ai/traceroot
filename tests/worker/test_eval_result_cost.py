"""Per-result cost derived from an evaluation trace must measure the CANDIDATE only.

The load-bearing rule: a scorer can call an LLM of its own — an ``llm_judge``
self-instruments its model call, and a hand-rolled ``@scorer`` may call a provider
directly — and that LLM span lands in the SAME trace, nested under the SCORER span.
Folding it into the result over-reports what the candidate cost to run, so the whole
scorer subtree is dropped before summing.

`rows` mirror the ClickHouse projection the worker queries:
``(trace_id, span_id, parent_span_id, span_kind, cost, input_tokens, output_tokens,
total_tokens, span_start_time, span_end_time, usage_details)``.

The same exclusion governs TOKENS, and matters more there: an llm_judge reports usage
just as a candidate model call does, so a naive trace-wide sum would bill the candidate
for grading itself.
"""

import logging
import re
from datetime import datetime, timedelta
from typing import ClassVar
from unittest.mock import MagicMock, patch

import pytest

from db.clickhouse.client import ClickHouseClient
from tests.fixtures.otel_payloads import make_attr, make_otel_payload, make_span
from worker.ingest_tasks import (
    _int4_or_none,
    _task_metrics_by_trace,
    _update_eval_result_costs,
    process_s3_traces,
)
from worker.otel_transform import transform_otel_to_clickhouse

T = "trace-1"


def _row(span_id, parent, kind, cost, *, tokens=None, ms=None, at=0, trace=T):
    """One ClickHouse span row.

    ``tokens`` is the ``(input, output, total)`` the span reported; ``ms`` a span duration in milliseconds,
    rendered as a start/end pair so the fold exercises the real subtraction, and ``at`` how
    many milliseconds into the trace the span starts.
    """
    it, ot, tt = tokens or (None, None, None)
    start = datetime(2026, 8, 24, 12, 0, 0) + timedelta(milliseconds=at)
    end = start + timedelta(milliseconds=ms) if ms is not None else None
    usage_details = {"cache_read_tokens": 0, "cache_write_tokens": 0} if tokens else {}
    return (trace, span_id, parent, kind, cost, it, ot, tt, start, end, usage_details)


def _cost(rows, trace=T):
    """The candidate-task cost, the property the original tests were written against."""
    return _task_metrics_by_trace(rows)[trace].cost


class TestScorerSubtreeIsExcluded:
    def test_llm_judge_call_under_a_scorer_is_not_charged_to_the_candidate(self):
        """The regression the whole function exists to prevent."""
        # EVALUATION -> TASK -> LLM(0.10)   (candidate)
        #            -> SCORER -> LLM(0.90) (judge — must not be charged)
        rows = [
            _row("root", None, "EVALUATION", None),
            _row("task", "root", "TASK", None),
            _row("task-llm", "task", "LLM", 0.10),
            _row("scorer", "root", "SCORER", None),
            _row("judge-llm", "scorer", "LLM", 0.90),
        ]
        assert _cost(rows) == pytest.approx(0.10)

    def test_nested_scorer_subtree_two_levels_deep_is_excluded(self):
        rows = [
            _row("root", None, "EVALUATION", None),
            _row("task", "root", "TASK", None),
            _row("task-llm", "task", "LLM", 0.25),
            _row("scorer", "root", "SCORER", None),
            _row("judge-agent", "scorer", "AGENT", None),
            _row("judge-llm", "judge-agent", "LLM", 5.00),
            _row("judge-tool", "judge-agent", "TOOL", 1.00),
        ]
        assert _cost(rows) == pytest.approx(0.25)

    def test_multiple_scorers_are_all_excluded(self):
        rows = [
            _row("root", None, "EVALUATION", None),
            _row("task", "root", "TASK", None),
            _row("task-llm", "task", "LLM", 0.40),
            _row("scorer-a", "root", "SCORER", None),
            _row("judge-a", "scorer-a", "LLM", 2.00),
            _row("scorer-b", "root", "SCORER", None),
            _row("judge-b", "scorer-b", "LLM", 3.00),
        ]
        assert _cost(rows) == pytest.approx(0.40)

    def test_a_scorer_carrying_cost_itself_is_excluded(self):
        rows = [
            _row("root", None, "EVALUATION", None),
            _row("task-llm", "root", "LLM", 0.10),
            _row("scorer", "root", "SCORER", 7.00),
        ]
        assert _cost(rows) == pytest.approx(0.10)


class TestSummingContract:
    def test_none_costs_are_absent_not_zero_and_total_is_zero(self):
        rows = [
            _row("root", None, "EVALUATION", None),
            _row("task", "root", "TASK", None),
            _row("task-llm", "task", "LLM", None),
        ]
        assert _cost(rows) == 0.0

    def test_a_span_whose_parent_is_absent_is_still_summed(self):
        """Tolerated by design — an orphan is unreachable for exclusion, but dropping it
        would silently under-report. The two-way recompute corrects it once the parent
        lands."""
        rows = [
            _row("root", None, "EVALUATION", None),
            _row("orphan-llm", "missing-parent", "LLM", 0.30),
        ]
        assert _cost(rows) == pytest.approx(0.30)

    def test_multiple_traces_in_one_batch_do_not_bleed_into_each_other(self):
        rows = [
            _row("root-a", None, "EVALUATION", None, trace="trace-a"),
            _row("llm-a", "root-a", "LLM", 0.10, trace="trace-a"),
            _row("scorer-a", "root-a", "SCORER", None, trace="trace-a"),
            _row("judge-a", "scorer-a", "LLM", 9.00, trace="trace-a"),
            _row("root-b", None, "EVALUATION", None, trace="trace-b"),
            _row("llm-b", "root-b", "LLM", 0.20, trace="trace-b"),
        ]
        assert _cost(rows, "trace-a") == pytest.approx(0.10)
        assert _cost(rows, "trace-b") == pytest.approx(0.20)


class TestLlmMetricsShareTheExclusion:
    """Tokens, call count and LLM latency obey the SAME scorer-subtree rule as cost.

    This is the reason these are derived here rather than summed off the trace: an
    llm_judge reports usage exactly as a candidate model call does, so a trace-wide sum
    would bill the candidate for grading itself — and unlike cost, token counts are
    almost always present, so the error would be visible on every judged run.
    """

    def _metrics(self, rows):
        return _task_metrics_by_trace(rows)[T]

    def test_judge_tokens_are_not_charged_to_the_candidate(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("task", "root", "TASK", None),
                _row("task-llm", "task", "LLM", 0.10, tokens=(18, 29, 47), ms=1060),
                _row("scorer", "root", "SCORER", None),
                _row("judge-llm", "scorer", "LLM", 0.90, tokens=(900, 900, 1800), ms=5000),
            ]
        )
        assert (m.prompt_tokens, m.completion_tokens, m.total_tokens) == (18, 29, 47)
        assert m.llm_calls == 1
        assert m.llm_duration_ms == 1060
        assert m.cost == pytest.approx(0.10)

    def test_several_candidate_calls_accumulate(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("a", "root", "LLM", 0.01, tokens=(10, 5, 15), ms=100),
                _row("b", "root", "LLM", 0.02, tokens=(20, 7, 27), ms=250),
            ]
        )
        assert (m.prompt_tokens, m.completion_tokens, m.total_tokens) == (30, 12, 42)
        assert m.llm_calls == 2
        assert m.llm_duration_ms == 350

    def test_a_nested_judge_subtree_contributes_nothing(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("task-llm", "root", "LLM", None, tokens=(5, 5, 10), ms=10),
                _row("scorer", "root", "SCORER", None),
                _row("judge-agent", "scorer", "AGENT", None),
                _row("judge-llm", "judge-agent", "LLM", None, tokens=(99, 99, 198), ms=9999),
            ]
        )
        assert m.total_tokens == 10
        assert m.llm_calls == 1
        assert m.llm_duration_ms == 10

    def test_llm_calls_counts_a_model_call_that_reported_no_usage(self):
        """Keyed on span_kind, not on "has tokens" — a provider that omits usage still
        made a call, and reporting 0 calls there would be wrong."""
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("silent", "root", "LLM", None, ms=40),
            ]
        )
        assert m.llm_calls == 1
        assert m.total_tokens == 0
        assert m.llm_duration_ms == 40

    def test_non_llm_spans_contribute_no_tokens_or_calls(self):
        """A TOOL/AGENT span is task work but not a model call."""
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("agent", "root", "AGENT", None, ms=500),
                _row("tool", "agent", "TOOL", None, ms=300),
                _row("llm", "agent", "LLM", 0.05, tokens=(1, 2, 3), ms=200),
            ]
        )
        assert m.llm_calls == 1
        assert m.llm_duration_ms == 200, "AGENT/TOOL wall-clock is not LLM time"
        assert m.total_tokens == 3

    def test_an_unfinished_span_contributes_no_duration(self):
        """A span still open has no end time; treating it as instantaneous is a guess,
        and the two-way recompute corrects it once the span closes."""
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("open", "root", "LLM", None, tokens=(1, 1, 2)),
            ]
        )
        assert m.llm_duration_ms == 0
        assert m.llm_calls == 1

    def test_a_trace_with_no_model_call_folds_to_zero(self):
        """Zero, which the writer turns into NULL — never a misleading 0 on the row."""
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("task", "root", "TASK", None, ms=5),
            ]
        )
        assert (m.total_tokens, m.llm_calls, m.llm_duration_ms) == (0, 0, 0)


class TestCacheTokensAreCountedOnce:
    """Ingest already stores a span's ``input_tokens`` GROSS: uncached + cache read + cache
    write (otel_transform rebuilds it from the disjoint buckets), and ``total_tokens`` as
    that plus output. A result's prompt and total tokens are those columns summed, so the
    cache buckets in ``usage_details`` must not be added on top a second time."""

    PRICES: ClassVar[dict[str, float]] = {
        "input": 0.00000125,
        "output": 0.00001,
        "cacheRead": 0.000000125,
        "cacheWrite": 0.0000015625,
    }

    def _stored_row(self, input_attr):
        """One LLM span through the real transform, projected to the worker's row."""
        span = make_span(
            "aa" * 16,
            "bb" * 8,
            attributes=[
                make_attr("openinference.span.kind", "LLM"),
                make_attr("gen_ai.system", "openai"),
                make_attr("gen_ai.request.model", "gpt-5.6-luna"),
                input_attr,
                make_attr("gen_ai.usage.output_tokens", 27),
                make_attr("gen_ai.usage.cache_read_input_tokens", 3581),
                make_attr("gen_ai.usage.cache_write_input_tokens", 834),
            ],
        )
        payload = make_otel_payload([span], scope_name="@traceroot-ai/pi-extension")
        with patch("worker.tokens.pricing.get_model_price", return_value=self.PRICES):
            _, spans = transform_otel_to_clickhouse(payload, "proj-1")
        s = spans[0]
        row = tuple(
            s.get(k)
            for k in (
                "trace_id",
                "span_id",
                "parent_span_id",
                "span_kind",
                "cost",
                "input_tokens",
                "output_tokens",
                "total_tokens",
                "span_start_time",
                "span_end_time",
                "usage_details",
            )
        )
        return s, row

    @pytest.mark.parametrize(
        ("input_attr", "gross_input"),
        [
            # Net emitter (Pi): input excludes cache; the 3 uncached tokens floor to 0.
            (make_attr("gen_ai.usage.input_tokens", 3), 3581 + 834),
            # Gross emitter: input already contains both cache buckets.
            (make_attr("llm.token_count.prompt", 3 + 3581 + 834), 3 + 3581 + 834),
        ],
    )
    def test_prompt_tokens_equal_the_stored_cache_inclusive_input(self, input_attr, gross_input):
        s, row = self._stored_row(input_attr)
        assert s["input_tokens"] == gross_input
        m = _task_metrics_by_trace([row])[row[0]]
        assert m.prompt_tokens == s["input_tokens"]
        assert m.completion_tokens == 27
        assert m.total_tokens == s["total_tokens"] == gross_input + 27
        assert m.cost == pytest.approx(s["cost"])

    def test_cache_counts_are_not_added_to_an_already_gross_row(self):
        m = _task_metrics_by_trace(
            [
                _row("root", None, "EVALUATION", None),
                # 3 uncached + 3581 cache read + 834 cache write, stored gross.
                _row("llm", "root", "LLM", 0.01, tokens=(4418, 27, 4445), ms=10),
            ]
        )[T]
        assert (m.prompt_tokens, m.total_tokens) == (4418, 4445)


class TestEachModelCallIsCountedOnce:
    """Two instrumentors on one call, or an LLM-kind step wrapper around several calls, nest
    LLM spans in each other; counting every LLM span counts those calls twice. A call beneath
    a tool or an agent is another call: the LLM span above it stayed open while they ran."""

    def _metrics(self, rows):
        return _task_metrics_by_trace(rows)[T]

    def test_two_instrumentors_on_one_call_count_as_one_call(self):
        # LangChain's ChatOpenAI span around the OpenAI client's span, same usage on both.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("chain", "root", "LLM", None, tokens=(18, 29, 47), ms=1100),
                _row("client", "chain", "LLM", None, tokens=(18, 29, 47), ms=1060),
            ]
        )
        assert m.llm_calls == 1
        assert (m.prompt_tokens, m.completion_tokens, m.total_tokens) == (18, 29, 47)
        assert m.llm_duration_ms == 1060

    def test_an_llm_kind_step_wrapper_counts_its_calls_not_itself(self):
        # An agent_step wrapper classified LLM spans 30 s around five 5 s model calls.
        calls = [
            _row(f"call-{i}", "step", "LLM", None, tokens=(10, 5, 15), ms=5000) for i in range(5)
        ]
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("step", "root", "LLM", None, ms=30_000),
                *calls,
            ]
        )
        assert m.llm_calls == 5
        assert m.total_tokens == 75
        assert m.llm_duration_ms == 25_000

    def test_two_instrumentors_on_one_call_count_once_through_a_chain_span(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("framework", "root", "LLM", None, tokens=(18, 29, 47), ms=1100),
                _row("chain", "framework", "SPAN", None),
                _row("client", "chain", "LLM", None, tokens=(18, 29, 47), ms=1060),
            ]
        )
        assert (m.llm_calls, m.total_tokens, m.llm_duration_ms) == (1, 47, 1060)

    def test_a_call_that_stays_open_over_an_agent_called_as_a_tool_is_its_own(self):
        # Google ADK 1.39 and 2.9: the orchestrator's call runs its tools before it ends.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("agent", "root", "AGENT", None),
                _row("asks", "agent", "LLM", None, tokens=(1000, 100, 1100), ms=900),
                _row("tool", "asks", "TOOL", None, ms=600),
                _row("run", "tool", "SPAN", None, ms=590),
                _row("child", "run", "AGENT", None, ms=580),
                _row("answers", "child", "LLM", None, tokens=(1000, 100, 1100), ms=500),
                _row("final", "agent", "LLM", None, tokens=(1000, 100, 1100), ms=200),
            ]
        )
        assert (m.llm_calls, m.total_tokens) == (3, 3300)
        # The 500 ms are the child's: they don't count again in the 900 ms call around it.
        assert m.llm_duration_ms == 400 + 500 + 200

    def test_a_call_that_stays_open_over_a_hand_over_to_a_sub_agent_is_its_own(self):
        # Google ADK 1.39: the sub-agent runs inside the call that handed over to it.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("hands-over", "root", "LLM", None, tokens=(1000, 100, 1100), ms=900),
                _row("transfer", "hands-over", "TOOL", None, ms=10),
                _row("child", "hands-over", "AGENT", None, ms=700),
                _row("asks", "child", "LLM", None, tokens=(1000, 100, 1100), ms=400),
                _row("lookup", "asks", "TOOL", None, ms=100),
                _row("answers", "child", "LLM", None, tokens=(1000, 100, 1100), ms=200, at=400),
            ]
        )
        assert (m.llm_calls, m.total_tokens) == (3, 3300)
        assert m.llm_duration_ms == 300 + 400 + 200

    @pytest.mark.parametrize(
        ("inner", "total_ms"),
        [
            # (starts at, lasts): the outer call runs from 0 to 1000 ms.
            pytest.param([(300, 500)], 500 + 500, id="one-inside"),
            pytest.param([(300, 700), (300, 700)], 300 + 1400, id="two-at-the-same-time"),
            pytest.param([(200, 400), (500, 300)], 400 + 700, id="overlapping"),
            pytest.param([(100, 800), (300, 100)], 200 + 900, id="one-within-the-other"),
            pytest.param([(800, 3200)], 800 + 3200, id="outlives-the-outer-call"),
            pytest.param([(1500, 2500)], 1000 + 2500, id="starts-after-it-ended"),
            pytest.param([(800, None)], 1000, id="never-finished"),
        ],
    )
    def test_a_call_left_open_loses_only_the_time_the_calls_beneath_it_cover(self, inner, total_ms):
        usage = {"tokens": (5, 5, 10)}
        rows = [
            _row("root", None, "EVALUATION", None),
            _row("outer", "root", "LLM", None, ms=1000, **usage),
        ]
        for i, (at, ms) in enumerate(inner):
            rows.append(_row(f"tool-{i}", "outer", "TOOL", None, ms=ms, at=at))
            rows.append(_row(f"inner-{i}", f"tool-{i}", "LLM", None, ms=ms, at=at, **usage))
        m = self._metrics(rows)
        assert (m.llm_calls, m.llm_duration_ms) == (1 + len(inner), total_ms)

    def test_a_framework_span_that_stays_open_over_a_tool_still_wraps_its_own_call(self):
        # Each call is seen by the framework, which has the usage, and by the client, which
        # streamed and has none.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("outer", "root", "LLM", None, tokens=(5, 3, 8)),
                _row("outer-client", "outer", "LLM", None),
                _row("tool", "outer", "TOOL", None),
                _row("inner", "tool", "LLM", None, tokens=(20, 10, 30)),
                _row("inner-client", "inner", "LLM", None),
            ]
        )
        assert (m.llm_calls, m.total_tokens) == (2, 38)

    def test_usage_on_the_framework_span_alone_keeps_the_call_that_stays_open(self):
        # The client span is the one left open over the tool, and it reported nothing. The
        # call is still the framework span's, and it counts once.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("framework", "root", "LLM", None, tokens=(5, 3, 8)),
                _row("client", "framework", "LLM", None),
                _row("tool", "client", "TOOL", None),
                _row("inner", "tool", "LLM", None, tokens=(20, 10, 30)),
            ]
        )
        assert (m.llm_calls, m.total_tokens) == (2, 38)

    def test_a_price_alone_makes_a_call_of_a_span_above_a_tool(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("outer", "root", "LLM", 0.10),
                _row("tool", "outer", "TOOL", None),
                _row("inner", "tool", "LLM", 0.05, tokens=(1, 2, 3)),
            ]
        )
        assert m.llm_calls == 2
        assert m.cost == pytest.approx(0.15)

    def test_a_span_that_reported_nothing_is_not_a_call_when_its_tool_makes_one(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("outer", "root", "LLM", None, ms=900),
                _row("tool", "outer", "TOOL", None, ms=500),
                _row("inner", "tool", "LLM", None, tokens=(1, 2, 3), ms=400),
            ]
        )
        assert m.llm_calls == 1
        assert m.llm_duration_ms == 400

    def test_a_judge_call_under_a_scorer_does_not_hide_a_candidate_call(self):
        # The scorer subtree is excluded before the nesting is worked out.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("task-llm", "root", "LLM", None, tokens=(5, 5, 10), ms=10),
                _row("scorer", "task-llm", "SCORER", None),
                _row("judge-llm", "scorer", "LLM", None, tokens=(99, 99, 198), ms=9999),
            ]
        )
        assert m.llm_calls == 1
        assert m.total_tokens == 10

    def test_cost_is_still_summed_over_every_priced_span(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("chain", "root", "LLM", 0.10),
                _row("client", "chain", "LLM", 0.10),
            ]
        )
        assert m.cost == pytest.approx(0.20)


class TestAUsageLessCallBorrowsItsWrappersUsage:
    """Streaming often leaves the client's LLM span without usage while the framework's
    LLM span around it has it. The call is still counted once, at the inner span, but its
    tokens come from the nearest LLM ancestor — as long as that ancestor wraps only this
    call, so a step wrapper's total for several calls is never borrowed."""

    def _metrics(self, rows):
        return _task_metrics_by_trace(rows)[T]

    def test_the_outer_spans_usage_stands_for_a_usage_less_inner_call(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("chain", "root", "LLM", None, tokens=(18, 29, 47), ms=1100),
                _row("client", "chain", "LLM", None, ms=1060),
            ]
        )
        assert m.llm_calls == 1
        assert (m.prompt_tokens, m.completion_tokens, m.total_tokens) == (18, 29, 47)
        assert m.llm_duration_ms == 1060

    def test_the_lookup_passes_through_non_llm_spans(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("framework", "root", "LLM", None, tokens=(3, 4, 7)),
                _row("chain", "framework", "SPAN", None),
                _row("client", "chain", "LLM", None),
            ]
        )
        assert (m.llm_calls, m.total_tokens) == (1, 7)

    @pytest.mark.parametrize("kind", ["TOOL", "AGENT"])
    def test_a_call_beneath_a_tool_or_an_agent_borrows_nothing_from_above_it(self, kind):
        # The outer span's 7 tokens are its own call's, so the inner call has none.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("outer", "root", "LLM", None, tokens=(3, 4, 7)),
                _row("nested", "outer", kind, None),
                _row("inner", "nested", "LLM", None),
            ]
        )
        assert (m.llm_calls, m.total_tokens) == (2, 7)

    def test_the_inner_spans_own_usage_wins(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("chain", "root", "LLM", None, tokens=(100, 100, 200)),
                _row("client", "chain", "LLM", None, tokens=(1, 2, 3)),
            ]
        )
        assert m.total_tokens == 3

    def test_a_wrapper_around_several_calls_is_not_borrowed_from(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("step", "root", "LLM", None, tokens=(50, 50, 100)),
                _row("call-a", "step", "LLM", None, tokens=(20, 20, 40)),
                _row("call-b", "step", "LLM", None),
            ]
        )
        assert m.llm_calls == 2
        assert m.total_tokens == 40

    def test_only_the_nearest_llm_ancestor_is_consulted(self):
        # The step wraps only this call, but the chain between them reported nothing, so
        # nothing further up is taken to be this call's usage.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("step", "root", "LLM", None, tokens=(9, 9, 18)),
                _row("chain", "step", "LLM", None),
                _row("client", "chain", "LLM", None),
            ]
        )
        assert (m.llm_calls, m.total_tokens) == (1, 0)

    def test_cost_is_unchanged_by_the_fallback(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("chain", "root", "LLM", 0.10, tokens=(18, 29, 47)),
                _row("client", "chain", "LLM", None),
            ]
        )
        assert m.cost == pytest.approx(0.10)


TRACE_HEX = "aa" * 16
PROMPT = "The quarterly figures show a steady rise. " * 100
ANSWER = "word " * 400
# Ingest estimates a Claude call at four characters a token.
PROMPT_ESTIMATE, ANSWER_ESTIMATE = len(PROMPT) // 4, len(ANSWER) // 4


def _span(number, parent, kind="LLM", *, output=None, usage=None, failed=False):
    """One span as an instrumentor sends it. An LLM span always records its model and its
    prompt, and ``output`` and ``usage`` (input, output) only when given."""
    attributes = [make_attr("openinference.span.kind", kind)]
    if kind in ("EVALUATION", "TASK", "SCORER"):
        attributes = [make_attr("traceroot.span.type", kind.lower())]
    if kind == "LLM":
        attributes += [
            make_attr("llm.model_name", "claude-sonnet-4-20250514"),
            make_attr("input.value", PROMPT),
        ]
    if output is not None:
        attributes.append(make_attr("output.value", output))
    if usage is not None:
        attributes += [
            make_attr("llm.token_count.prompt", usage[0]),
            make_attr("llm.token_count.completion", usage[1]),
        ]
    return make_span(
        TRACE_HEX,
        f"{number:016x}",
        name=f"span-{number}",
        parent_span_id_hex=parent and f"{parent:016x}",
        attributes=attributes,
        status_code=2 if failed else 0,
    )


def _ingested_result(*spans):
    """The columns the worker writes for a trace whose spans went through the real ingest
    transform, the real row building and the worker's own query. Only ingest makes
    estimates, so a row written by hand can't show one."""
    stored = []
    driver, ch = MagicMock(), MagicMock()
    driver.insert.side_effect = lambda _table, rows, column_names, **_: stored.extend(
        dict(zip(column_names, row, strict=True)) for row in rows
    )
    payload = make_otel_payload([_span(1, None, "EVALUATION"), _span(2, 1, "TASK"), *spans])
    prices = {"input": 0.000001, "output": 0.00001}
    with patch("worker.tokens.pricing.get_model_price", return_value=prices):
        ClickHouseClient(driver).insert_spans_batch(
            transform_otel_to_clickhouse(payload, "proj-1")[1]
        )

    def query(sql, parameters):
        columns = sql.removeprefix("SELECT ").split(" FROM ")[0].split(",")
        return MagicMock(result_rows=[tuple(row[c.strip()] for c in columns) for row in stored])

    ch.query.side_effect = query
    conn, cur = MagicMock(), MagicMock()
    cur.fetchall.return_value = [(TRACE_HEX,)]
    conn.cursor.return_value.__enter__.return_value = cur
    with patch("psycopg2.connect", return_value=conn):
        _update_eval_result_costs("proj-1", {TRACE_HEX}, ch)
    ((sql, params),) = [c[0] for c in cur.execute.call_args_list if "NULLIF" in c[0][0]]
    return dict(zip(re.findall(r"(\w+) = (?:NULLIF\()?%s", sql.split(" WHERE ")[0]), params))


def _tokens(result):
    return tuple(result[k] for k in ("prompt_tokens", "completion_tokens", "total_tokens"))


class TestAnEstimateGivesWayToReportedUsage:
    """Ingest estimates a model call's tokens from its text when its span reported none. That
    estimate must not pass for reported usage: a streamed LangChain call to Anthropic with
    both integrations on has the prompt's estimate and no output on the client's span, and
    the real counts on LangChain's span around it."""

    @pytest.mark.parametrize("output", [None, ANSWER], ids=["prompt-only", "prompt-and-answer"])
    def test_a_streamed_call_takes_what_its_wrapper_reported(self, output):
        result = _ingested_result(
            _span(3, 2, output=ANSWER, usage=(2054, 500)), _span(4, 3, output=output)
        )
        assert result["llm_calls"] == 1
        assert _tokens(result) == (2054, 500, 2554)

    def test_a_chain_between_the_two_changes_nothing(self):
        result = _ingested_result(
            _span(3, 2, output=ANSWER, usage=(2054, 500)), _span(4, 3, "CHAIN"), _span(5, 4)
        )
        assert (result["llm_calls"], _tokens(result)) == (1, (2054, 500, 2554))

    def test_a_call_that_reported_its_usage_keeps_it(self):
        result = _ingested_result(
            _span(3, 2, output=ANSWER, usage=(9, 9)),
            _span(4, 3, output=ANSWER, usage=(2054, 500)),
        )
        assert (result["llm_calls"], _tokens(result)) == (1, (2054, 500, 2554))

    def test_a_call_keeps_its_estimate_when_its_wrapper_has_only_an_estimate_too(self):
        result = _ingested_result(_span(3, 2, output=ANSWER + ANSWER), _span(4, 3, output=ANSWER))
        assert result["llm_calls"] == 1
        assert _tokens(result)[:2] == (PROMPT_ESTIMATE, ANSWER_ESTIMATE)

    def test_a_call_with_no_wrapper_keeps_its_estimate(self):
        result = _ingested_result(_span(3, 2, output=ANSWER))
        assert _tokens(result)[:2] == (PROMPT_ESTIMATE, ANSWER_ESTIMATE)

    def test_calls_that_share_a_wrapper_keep_their_estimates(self):
        result = _ingested_result(
            _span(3, 2, usage=(5000, 900)),
            _span(4, 3, output=ANSWER),
            _span(5, 3, output=ANSWER),
        )
        assert result["llm_calls"] == 2
        assert _tokens(result)[:2] == (2 * PROMPT_ESTIMATE, 2 * ANSWER_ESTIMATE)

    @pytest.mark.parametrize("kind", ["TOOL", "AGENT"])
    def test_a_call_beneath_a_tool_or_an_agent_keeps_its_estimate(self, kind):
        # The outer span's tokens are its own call's, which stayed open while the tool ran.
        result = _ingested_result(
            _span(3, 2, output=ANSWER, usage=(2054, 500)),
            _span(4, 3, kind),
            _span(5, 4, output=ANSWER),
        )
        assert result["llm_calls"] == 2
        assert _tokens(result)[:2] == (2054 + PROMPT_ESTIMATE, 500 + ANSWER_ESTIMATE)

    def test_a_wrappers_estimate_is_never_lent(self):
        # The provider refused the call, so nothing was used, but the framework recorded an
        # empty answer on its span and ingest estimated the prompt.
        result = _ingested_result(_span(3, 2, output="{}", failed=True), _span(4, 3, failed=True))
        assert (result["llm_calls"], _tokens(result)) == (1, (0, 0, 0))


class TestDecisionSpansAreModelCalls:
    """Ingest prices a DECISION span like an LLM span: it carries the model, the tokens and
    the cost. Its calls, tokens and time must count too, or a task whose model calls are
    DECISION spans stores a cost with NULL calls and tokens."""

    def _metrics(self, rows):
        return _task_metrics_by_trace(rows)[T]

    def test_a_priced_decision_span_under_the_task_is_one_call(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("task", "root", "TASK", None),
                _row("decide", "task", "DECISION", 0.03, tokens=(12, 4, 16), ms=300),
            ]
        )
        assert m.llm_calls == 1
        assert (m.prompt_tokens, m.completion_tokens, m.total_tokens) == (12, 4, 16)
        assert m.llm_duration_ms == 300
        assert m.cost == pytest.approx(0.03)

    def test_a_decision_wrapping_an_llm_span_for_the_same_call_counts_once(self):
        # Same shape as two instrumentors on one call: the inner span is the call.
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("task", "root", "TASK", None),
                _row("decide", "task", "DECISION", None, tokens=(12, 4, 16), ms=320),
                _row("client", "decide", "LLM", None, tokens=(12, 4, 16), ms=300),
            ]
        )
        assert m.llm_calls == 1
        assert (m.prompt_tokens, m.completion_tokens, m.total_tokens) == (12, 4, 16)
        assert m.llm_duration_ms == 300

    def test_a_usage_less_llm_call_borrows_its_decision_wrappers_usage(self):
        m = self._metrics(
            [
                _row("root", None, "EVALUATION", None),
                _row("task", "root", "TASK", None),
                _row("decide", "task", "DECISION", None, tokens=(12, 4, 16), ms=320),
                _row("client", "decide", "LLM", None, ms=300),
            ]
        )
        assert m.llm_calls == 1
        assert (m.prompt_tokens, m.completion_tokens, m.total_tokens) == (12, 4, 16)


class TestWriteIsUnconditional:
    """`if cost <= 0: continue` froze an over-report permanently. Under
    BatchSpanProcessor a parent exports after its children, so a scorer's LLM child can
    land in an earlier batch than the SCORER span; that batch has nothing to seed the
    exclusion set and writes an inflated cost. The batch that finally brings the SCORER
    recomputes 0.0 — and must be allowed to write it back."""

    def _run(self, rows):
        ch = MagicMock()
        ch.query.return_value.result_rows = rows
        conn, cur = MagicMock(), MagicMock()
        cur.fetchall.return_value = [(T,)]
        conn.cursor.return_value.__enter__.return_value = cur
        with patch("psycopg2.connect", return_value=conn):
            _update_eval_result_costs("proj-1", {T}, ch)
        # The per-trace COST write (NULLIF), not the separate `cost_derived_at` marking
        # UPDATE that stamps every examined row (asserted in test_ingest_tasks.py).
        return [c for c in cur.execute.call_args_list if "NULLIF" in c[0][0]]

    def test_a_recomputed_zero_is_written_back(self):
        # Mutation caught: restoring `if cost <= 0: continue`, which leaves the earlier
        # inflated cost in place forever.
        updates = self._run(
            [
                _row("root", None, "EVALUATION", None),
                _row("scorer", "root", "SCORER", None),
                _row("judge-llm", "scorer", "LLM", 0.90),
            ]
        )
        assert len(updates) == 1, "a recomputed 0.0 must still issue the UPDATE"
        sql, params = updates[0][0]
        assert "NULLIF" in sql, "0 must land as NULL, not a misleading 0.00"
        assert params[0] == pytest.approx(0.0)

    def test_a_positive_cost_is_written(self):
        updates = self._run(
            [
                _row("root", None, "EVALUATION", None),
                _row("task-llm", "root", "LLM", 0.10),
            ]
        )
        assert len(updates) == 1
        assert updates[0][0][1][0] == pytest.approx(0.10)

    def test_every_metric_rides_the_same_statement_and_the_same_nullif(self):
        """One UPDATE, so all six settle together under one derivation stamp —
        and each is NULLIF'd, so "no model call" reads NULL rather than a hard 0."""
        updates = self._run(
            [
                _row("root", None, "EVALUATION", None),
                _row("task-llm", "root", "LLM", 0.10, tokens=(18, 29, 47), ms=1060),
            ]
        )
        assert len(updates) == 1, "the metrics must not fan out into extra statements"
        sql, params = updates[0][0]
        for column in (
            "cost",
            "prompt_tokens",
            "completion_tokens",
            "total_tokens",
            "llm_calls",
            "llm_duration_ms",
        ):
            assert f"{column} = NULLIF(" in sql, column
        # cost, prompt, completion, total, calls, duration, then project_id + trace_id.
        assert params[:6] == (pytest.approx(0.10), 18, 29, 47, 1, 1060)

    def test_a_zero_token_count_is_stored_as_null_while_the_call_still_counts(self):
        """12 input tokens and 0 output tokens: the 0 goes through the same NULLIF, so the
        case drops out of the completion-token mean while its call and its prompt tokens
        still count, as the run read's description says."""
        updates = self._run(
            [
                _row("root", None, "EVALUATION", None),
                _row("task-llm", "root", "LLM", 0.01, tokens=(12, 0, 12), ms=300),
            ]
        )
        sql, params = updates[0][0]
        assert "completion_tokens = NULLIF(%s, 0)" in sql
        assert params[:5] == (pytest.approx(0.01), 12, 0, 12, 1)

    def test_a_recomputed_zero_clears_every_metric_not_just_cost(self):
        """The two-way correction has to apply to tokens too: the batch that finally
        brings the SCORER must be able to walk an inflated token count back down."""
        updates = self._run(
            [
                _row("root", None, "EVALUATION", None),
                _row("scorer", "root", "SCORER", None),
                _row("judge-llm", "scorer", "LLM", 0.90, tokens=(900, 900, 1800), ms=5000),
            ]
        )
        assert len(updates) == 1
        assert updates[0][0][1][:6] == (pytest.approx(0.0), 0, 0, 0, 0, 0)


class TestOutOfRangeMetricsCannotPoisonTheBatch:
    """The metric columns are Postgres INTEGER. One out-of-range value would raise inside
    the batch transaction and roll back every trace's cost and stamp with it, so the same
    rows would fail again on every tick. It is stored as NULL instead."""

    def _run(self, rows, trace_ids):
        ch = MagicMock()
        ch.query.return_value.result_rows = rows
        conn, cur = MagicMock(), MagicMock()
        cur.fetchall.return_value = [(t,) for t in trace_ids]
        conn.cursor.return_value.__enter__.return_value = cur
        with patch("psycopg2.connect", return_value=conn):
            _update_eval_result_costs("proj-1", set(trace_ids), ch)
        return cur

    def test_an_out_of_range_duration_is_stored_as_null_and_the_rest_still_writes(self):
        # A span stamped with a 1970 start time: about 1.7e12 ms of "LLM time".
        cur = self._run(
            [
                _row("root", None, "EVALUATION", None, trace="bad"),
                _row(
                    "llm",
                    "root",
                    "LLM",
                    0.10,
                    tokens=(18, 29, 47),
                    ms=1_700_000_000_000,
                    trace="bad",
                ),
                _row("root", None, "EVALUATION", None, trace="ok"),
                _row("llm", "root", "LLM", 0.20, tokens=(1, 2, 3), ms=40, trace="ok"),
            ],
            ["bad", "ok"],
        )
        writes = {
            c[0][1][-1]: c[0][1][:6] for c in cur.execute.call_args_list if "NULLIF" in c[0][0]
        }
        assert writes["bad"] == (pytest.approx(0.10), 18, 29, 47, 1, None)
        assert writes["ok"] == (pytest.approx(0.20), 1, 2, 3, 1, 40)
        # Both traces are still stamped, so neither is re-swept forever.
        stamps = [c for c in cur.execute.call_args_list if "cost_derived_at = now()" in c[0][0]]
        assert len(stamps) == 1
        assert set(stamps[0][0][1][1]) == {"bad", "ok"}

    def test_the_bound_is_postgres_integer(self):
        assert _int4_or_none(0, "llm_calls", "proj-1", "t") == 0
        assert _int4_or_none(2_147_483_647, "llm_calls", "proj-1", "t") == 2_147_483_647
        assert _int4_or_none(2_147_483_648, "llm_calls", "proj-1", "t") is None
        assert _int4_or_none(-1, "llm_calls", "proj-1", "t") is None

    def test_the_warning_names_the_project_and_trace_of_the_nulled_row(self, caplog):
        # A bare column name left no way to find which result row read NULL.
        rows = [
            _row("root", None, "EVALUATION", None, trace="bad"),
            _row("llm", "root", "LLM", 0.10, ms=1_700_000_000_000, trace="bad"),
            _row("root", None, "EVALUATION", None, trace="ok"),
            _row("llm", "root", "LLM", 0.20, ms=40, trace="ok"),
        ]
        with caplog.at_level(logging.WARNING, logger="worker.ingest_tasks"):
            self._run(rows, ["bad", "ok"])
        warnings = [r.getMessage() for r in caplog.records if "INTEGER range" in r.getMessage()]
        assert len(warnings) == 1
        assert "llm_duration_ms=1700000000000" in warnings[0]
        assert "project proj-1" in warnings[0]
        assert "trace bad" in warnings[0]


class TestOrdinaryIngestDoesNotTouchPostgres:
    """Every span-bearing batch for every project used to pay a fresh Postgres connect +
    query before it knew whether the batch contained any evaluation spans at all."""

    @pytest.fixture(autouse=True)
    def _no_detectors(self, monkeypatch):
        monkeypatch.setattr("worker.detector_tasks.enqueue_detector_runs", MagicMock())

    def _process(self, monkeypatch, payload):
        s3, ch = MagicMock(), MagicMock()
        s3.download_json.return_value = payload
        monkeypatch.setattr("rest.services.s3.get_s3_service", lambda: s3)
        monkeypatch.setattr("db.clickhouse.client.get_clickhouse_client", lambda: ch)
        derive = MagicMock()
        monkeypatch.setattr("worker.ingest_tasks._update_eval_result_costs", derive)
        process_s3_traces(s3_key="k.json", project_id="proj-1")
        return derive

    def test_a_batch_with_no_evaluation_spans_skips_the_derivation(self, monkeypatch):
        # Mutation caught: calling _update_eval_result_costs unconditionally.
        derive = self._process(
            monkeypatch, make_otel_payload([make_span("aa" * 16, "bb" * 8, name="ordinary")])
        )
        derive.assert_not_called()

    def test_a_batch_with_evaluation_spans_runs_the_derivation(self, monkeypatch):
        derive = self._process(
            monkeypatch,
            make_otel_payload(
                [
                    make_span(
                        "cc" * 16,
                        "dd" * 8,
                        attributes=[make_attr("traceroot.span.type", "EVALUATION")],
                    )
                ]
            ),
        )
        derive.assert_called_once()
        assert derive.call_args[0][1] == {"cc" * 16}
