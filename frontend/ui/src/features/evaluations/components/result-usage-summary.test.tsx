// @vitest-environment jsdom
/**
 * Single-result usage split (F1) + observed judge model (F2). Drives the panel through
 * every state the spec calls out: both observed, judge unknown, multi-model judge,
 * pending ingestion, cost-unknown vs genuine-zero, and no misleading combined total.
 */
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { attributeTraceUsage, type UsageSpan } from "@/lib/eval/trace-usage";
import { ResultUsageSummary } from "./result-usage-summary";

afterEach(() => cleanup());

function span(
  id: string,
  parent: string | null,
  kind: string,
  u: Partial<UsageSpan> = {},
): UsageSpan {
  return {
    span_id: id,
    parent_span_id: parent,
    span_kind: kind,
    input_tokens: u.input_tokens ?? null,
    output_tokens: u.output_tokens ?? null,
    total_tokens: u.total_tokens ?? null,
    cost: u.cost ?? null,
    model_name: u.model_name ?? null,
  };
}

function rowText(label: string): string {
  return screen.getByText(label).parentElement?.textContent ?? "";
}

const totalText = () => screen.getByText(/Total including evaluation/).textContent;

function renderUsage(
  spans: UsageSpan[] | null,
  opts: { durationMs?: number | null; taskCost?: number | null } = {},
) {
  render(
    <ResultUsageSummary
      usage={attributeTraceUsage(spans)}
      durationMs={"durationMs" in opts ? (opts.durationMs ?? null) : 1800}
      taskCost={"taskCost" in opts ? (opts.taskCost ?? null) : 0.003}
    />,
  );
}

describe("ResultUsageSummary", () => {
  it("splits candidate execution from evaluation overhead when both are observed", () => {
    renderUsage([
      span("r", null, "EVALUATION"),
      span("t", "r", "TASK"),
      span("tl", "t", "LLM", {
        input_tokens: 100,
        output_tokens: 20,
        total_tokens: 120,
        cost: 0.003,
        model_name: "claude-sonnet-4",
      }),
      span("s", "r", "SCORER"),
      span("jl", "s", "LLM", { total_tokens: 45, cost: 0.001, model_name: "gpt-4o" }),
    ]);

    expect(screen.getByText("Candidate execution")).toBeDefined();
    expect(rowText("Observed task model")).toContain("claude-sonnet-4");
    expect(rowText("Tokens")).toMatch(/120 total/);
    expect(rowText("Task cost")).toContain("$0.0030");

    expect(screen.getByText("Evaluation overhead")).toBeDefined();
    expect(rowText("Judge model")).toContain("gpt-4o");
    expect(rowText("Judge tokens")).toContain("45");
    expect(rowText("Judge cost")).toContain("$0.0010");

    // The ONLY combined figure, and it is explicitly labelled — 120 + 45 = 165.
    expect(screen.getByText(/Total including evaluation/)).toBeDefined();
    expect(totalText()).toBe("Total including evaluation: 165 tokens");
  });

  it("never folds judge cost into the candidate's task cost", () => {
    renderUsage(
      [
        span("r", null, "EVALUATION"),
        span("t", "r", "TASK"),
        span("tl", "t", "LLM", { total_tokens: 100, cost: 0.005, model_name: "m" }),
        span("s", "r", "SCORER"),
        span("jl", "s", "LLM", { total_tokens: 30, cost: 0.009, model_name: "judge" }),
      ],
      { taskCost: 0.005 },
    );
    // Candidate task cost is exactly the task cost (0.005), NOT task+judge (0.014).
    expect(rowText("Task cost")).toContain("$0.0050");
    expect(rowText("Judge cost")).toContain("$0.0090");
  });

  it("says there was no evaluator LLM call when the judge is a non-LLM scorer", () => {
    renderUsage([
      span("r", null, "EVALUATION"),
      span("t", "r", "TASK"),
      span("tl", "t", "LLM", { total_tokens: 100, cost: 0.003, model_name: "claude-sonnet-4" }),
      span("s", "r", "SCORER"), // a code/heuristic scorer — no LLM leaf under it
    ]);
    expect(rowText("Observed task model")).toContain("claude-sonnet-4");
    expect(screen.getByText("No evaluator LLM calls")).toBeDefined();
    // No misleading combined total when there is no evaluation overhead.
    expect(screen.queryByText(/Total including evaluation/)).toBeNull();
  });

  it("lists every judge model when the judge makes multiple model calls", () => {
    renderUsage([
      span("r", null, "EVALUATION"),
      span("t", "r", "TASK"),
      span("tl", "t", "LLM", { total_tokens: 100, cost: 0.003, model_name: "claude-sonnet-4" }),
      span("s", "r", "SCORER"),
      span("j1", "s", "LLM", { total_tokens: 20, cost: 0.001, model_name: "gpt-4o" }),
      span("j2", "s", "LLM", { total_tokens: 25, cost: 0.001, model_name: "gpt-4o-mini" }),
    ]);
    expect(rowText("Judge model")).toContain("gpt-4o");
    expect(rowText("Judge model")).toContain("gpt-4o-mini");
  });

  it("reads the task's tokens as unknown, not 0, when only the judge reported usage", () => {
    // A task that made no instrumented model call, graded by an LLM judge.
    renderUsage([
      span("r", null, "EVALUATION"),
      span("t", "r", "TASK"),
      span("s", "r", "SCORER"),
      span("jl", "s", "LLM", {
        input_tokens: 40,
        output_tokens: 5,
        total_tokens: 45,
        cost: 0.001,
        model_name: "judge",
      }),
    ]);
    expect(rowText("Tokens")).toBe("TokensUnknown");
    // The judge's own figures are untouched, but they aren't the total.
    expect(rowText("Judge tokens")).toBe("Judge tokens45");
    expect(rowText("Judge cost")).toBe("Judge cost$0.0010");
    expect(totalText()).toBe("Total including evaluation: Unknown");
  });

  it("reads the tokens as unknown, not 0, for spans that reported only a cost", () => {
    renderUsage([
      span("r", null, "EVALUATION"),
      span("t", "r", "TASK"),
      span("tl", "t", "LLM", { cost: 0.03, model_name: "task-model" }),
      span("s", "r", "SCORER"),
      span("jl", "s", "LLM", { cost: 0.001, model_name: "judge" }),
    ]);
    expect(rowText("Tokens")).toBe("TokensUnknown");
    expect(rowText("Judge tokens")).toBe("Judge tokensUnknown");
    expect(totalText()).toBe("Total including evaluation: Unknown");
    // The costs they did report still read.
    expect(rowText("Judge cost")).toBe("Judge cost$0.0010");
  });

  it("stays pending when the trace has not been ingested yet", () => {
    renderUsage(null);
    // Tokens/overhead are pending, not zero.
    expect(rowText("Tokens")).toContain("Pending");
    // The overhead block shows a single Pending line.
    const overhead = screen.getByText("Evaluation overhead").parentElement;
    expect(overhead?.textContent).toContain("Pending");
  });

  it("distinguishes an unattributed judge cost (Unknown) from a genuine zero", () => {
    // Judge ran (tokens present) but ingest has not attached a cost → Unknown, not $0.
    renderUsage([
      span("r", null, "EVALUATION"),
      span("t", "r", "TASK"),
      span("tl", "t", "LLM", { total_tokens: 100, cost: 0.003, model_name: "m" }),
      span("s", "r", "SCORER"),
      span("jl", "s", "LLM", { total_tokens: 30, cost: null, model_name: "judge" }),
    ]);
    expect(rowText("Judge cost")).toContain("Unknown");

    cleanup();

    // A judge that genuinely cost zero (cost reported as 0) reads as $0, not Unknown.
    renderUsage([
      span("r", null, "EVALUATION"),
      span("t", "r", "TASK"),
      span("tl", "t", "LLM", { total_tokens: 100, cost: 0.003, model_name: "m" }),
      span("s", "r", "SCORER"),
      span("jl", "s", "LLM", { total_tokens: 30, cost: 0, model_name: "judge" }),
    ]);
    expect(rowText("Judge cost")).toMatch(/\$0\.0000/);
  });

  it("shows Unknown for a candidate task cost the read model does not have", () => {
    renderUsage(
      [
        span("r", null, "EVALUATION"),
        span("t", "r", "TASK"),
        span("tl", "t", "LLM", { total_tokens: 100, cost: 0.003, model_name: "m" }),
      ],
      { taskCost: null },
    );
    expect(rowText("Task cost")).toContain("Unknown");
  });

  it("names the execution half as the caller labels it", () => {
    render(
      <ResultUsageSummary
        usage={attributeTraceUsage(null)}
        durationMs={null}
        taskCost={null}
        executionLabel="Task execution"
      />,
    );
    expect(screen.getByText("Task execution")).toBeTruthy();
    expect(screen.queryByText("Candidate execution")).toBeNull();
  });

  it("formats durations and costs as the caller does around it, Unknown still Unknown", () => {
    render(
      <ResultUsageSummary
        usage={attributeTraceUsage([
          span("r", null, "EVALUATION"),
          span("t", "r", "TASK"),
          span("tl", "t", "LLM", { total_tokens: 100, cost: 0.003, model_name: "m" }),
          span("s", "r", "SCORER"),
          span("sl", "s", "LLM", { total_tokens: 50, cost: 0.001, model_name: "judge" }),
        ])}
        durationMs={65000}
        taskCost={null}
        formatDuration={(ms) => `${ms / 1000} seconds`}
        formatCost={(c) => `${c * 100} cents`}
      />,
    );
    expect(rowText("Duration")).toContain("65 seconds");
    expect(rowText("Task cost")).toContain("Unknown");
    expect(rowText("Judge cost")).toContain("0.1 cents");
  });

  it("isn't tinted under the pointer, since nothing in it responds to one", () => {
    const { container } = render(
      <ResultUsageSummary usage={attributeTraceUsage(null)} durationMs={null} taskCost={null} />,
    );
    expect((container.firstElementChild as HTMLElement).className).not.toMatch(/hover:/);
  });

  it("words a missing figure as the caller asks, and defaults to Unknown", () => {
    const usage = attributeTraceUsage(null);
    const { rerender } = render(
      <ResultUsageSummary usage={usage} durationMs={null} taskCost={null} />,
    );
    expect(rowText("Duration")).toContain("Unknown");
    rerender(
      <ResultUsageSummary usage={usage} durationMs={null} taskCost={null} unknownText="—" />,
    );
    expect(rowText("Duration")).toBe("Duration—");
    expect(rowText("Task cost")).toBe("Task cost—");
  });
});
