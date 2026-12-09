import { describe, expect, it } from "vitest";
import { fixtureResult, fixtureRun, fixtureScore } from "./compare/__tests__/paired-fixture";
import { divergenceCounts, traceUnion } from "@/lib/eval/union-tree";
import type { Span, TraceDetail } from "@/types/api";
import { buildEvalTrace } from "./eval-trace";

const RUN = fixtureRun("run-1", 1, "baseline-v1", "2026-11-01T10:00:00.000Z");

describe("buildEvalTrace", () => {
  it("rebuilds a result with no telemetry as an evaluation item with a task and its scorers", () => {
    const result = fixtureResult(
      "run-1",
      "case-1",
      "Ticket 1",
      [fixtureScore("quality", 0.8), fixtureScore("route", null, "judge timed out")],
      { candidateOutput: "Refund issued.", expectedOutput: "Refund issued" },
    );

    const trace = buildEvalTrace(result, RUN);

    expect(trace.trace_id).toBe("eval-run-1-case-1");
    expect(trace.name).toBe("support-routing · case-1");
    expect(trace.input).toBe("Ticket 1");
    expect(trace.output).toBe("Refund issued.");
    expect(
      trace.spans.map((s) => [s.name, s.span_kind, s.parent_span_id === null, s.status]),
    ).toEqual([
      ["support-routing · case-1", "EVALUATION", true, "OK"],
      ["task", "TASK", false, "OK"],
      ["quality", "SCORER", false, "OK"],
      ["route", "SCORER", false, "ERROR"],
    ]);
    expect(trace.spans.find((s) => s.name === "quality")?.output).toBe("0.8");
    expect(trace.spans.find((s) => s.name === "route")?.status_message).toBe("judge timed out");
  });

  it("lines up with a recorded trace of the case, its scorers uncounted", () => {
    const rebuilt = buildEvalTrace(
      fixtureResult("run-2", "case-1", "Ticket 1", [fixtureScore("quality", 0.8)]),
      RUN,
    );
    const span = (
      id: string,
      parent: string | null,
      name: string,
      span_kind: Span["span_kind"],
    ): Span => ({
      ...rebuilt.spans[0],
      span_id: id,
      trace_id: "recorded",
      parent_span_id: parent,
      name,
      span_kind,
    });
    const recorded: TraceDetail = {
      ...rebuilt,
      trace_id: "recorded",
      spans: [
        span("r", null, "evaluation-item", "EVALUATION"),
        span("t", "r", "task", "TASK"),
        span("l", "t", "chat", "LLM"),
        span("q", "r", "quality", "SCORER"),
      ],
    };
    // The model call is all the rebuilt trace lacks, on either side of the comparison.
    const counts = (a: TraceDetail, b: TraceDetail) => divergenceCounts(traceUnion(a, b).nodes);
    expect(counts(recorded, rebuilt)).toEqual({ matched: 2, added: 0, removed: 1 });
    expect(counts(rebuilt, recorded)).toEqual({ matched: 2, added: 1, removed: 0 });
  });

  it("never takes a result's own trace id, and marks a failed task", () => {
    const result = fixtureResult("run-1", "case-6", "Ticket 6", [], {
      traceId: "trace-6",
      taskError: "Upstream timeout",
    });

    const trace = buildEvalTrace(result, RUN);

    expect(trace.trace_id).toBe("eval-run-1-case-6");
    expect(trace.spans.slice(0, 2).map((s) => [s.status, s.status_message])).toEqual([
      ["ERROR", "Upstream timeout"],
      ["ERROR", "Upstream timeout"],
    ]);
  });
});
