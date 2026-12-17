import { describe, it, expect, vi } from "vitest";
import { LOOP_LIMITS, type LoopAgentResult } from "@traceroot/core/loops";

const { WorkerMock } = vi.hoisted(() => ({
  WorkerMock: vi.fn(function (this: { on: ReturnType<typeof vi.fn> }) {
    this.on = vi.fn();
  }),
}));
vi.mock("bullmq", () => ({ Worker: WorkerMock }));
vi.mock("../../queues/loop-run-queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../queues/loop-run-queue.js")>()),
  createRedisConnection: vi.fn(() => ({ redis: true })),
}));

import {
  LOOP_NO_SUMMARY,
  outcomeOf,
  parseLoopAgentResult,
  processLoopRun,
  startLoopRunWorker,
} from "../loop-run-processor.js";

const TIMEOUT_MS = 20 * 60_000;

function answer(result: Partial<LoopAgentResult>): LoopAgentResult {
  return {
    status: "submitted",
    summary: "Nothing recurring in the last 24 hours.",
    tracesRead: 7,
    toolCalls: 12,
    costUsd: 0.42,
    error: null,
    modelUsed: null,
    findings: [],
    ...result,
  };
}

describe("outcomeOf: what the agent's answer means for the run", () => {
  it("finishes a submitted summary quiet, with its usage", () => {
    expect(outcomeOf(answer({}), TIMEOUT_MS)).toEqual({
      status: "quiet",
      summary: "Nothing recurring in the last 24 hours.",
      tracesRead: 7,
      costUsd: 0.42,
      metadata: { toolCalls: 12, agentStatus: "submitted" },
    });
  });

  it("finishes quiet when the budget ran out after a summary", () => {
    expect(outcomeOf(answer({ status: "budget_exhausted" }), TIMEOUT_MS).status).toBe("quiet");
  });

  it("fails a submitted or budget-stopped run whose summary is blank", () => {
    for (const status of ["submitted", "budget_exhausted"] as const) {
      expect(outcomeOf(answer({ status, summary: "  " }), TIMEOUT_MS)).toMatchObject({
        status: "failed",
        summary: null,
        error: LOOP_NO_SUMMARY,
      });
    }
  });

  it("finishes timed_out when the agent reports the deadline", () => {
    expect(outcomeOf(answer({ status: "timed_out", summary: null }), TIMEOUT_MS)).toMatchObject({
      status: "timed_out",
      error: "The run did not finish within 20 minutes.",
    });
  });

  it("fails a run that ended without a summary", () => {
    expect(outcomeOf(answer({ status: "no_summary", summary: null }), TIMEOUT_MS)).toMatchObject({
      status: "failed",
      error: LOOP_NO_SUMMARY,
    });
  });

  it("fails on an agent error, keeping the first line of its message", () => {
    expect(
      outcomeOf(
        answer({ status: "error", summary: null, error: "Provider refused\nstack..." }),
        TIMEOUT_MS,
      ),
    ).toMatchObject({ status: "failed", error: "Provider refused" });
  });
});

describe("outcomeOf: an answer missing its counts", () => {
  it("counts no traces, no tool calls and no cost", () => {
    const outcome = outcomeOf(
      { status: "submitted", summary: "ok" } as unknown as LoopAgentResult,
      TIMEOUT_MS,
    );
    expect(outcome).toMatchObject({
      status: "quiet",
      tracesRead: 0,
      costUsd: null,
      metadata: { toolCalls: 0, agentStatus: "submitted" },
    });
  });

  it("fails an agent error that gave no message with a generic one", () => {
    expect(
      outcomeOf(answer({ status: "error", summary: null, error: null }), TIMEOUT_MS),
    ).toMatchObject({ status: "failed", error: "The agent failed to run this loop." });
  });
});

describe("parseLoopAgentResult: the findings a trigger may return", () => {
  const findingsOf = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      key: `problem-${i + 1}`,
      title: `Problem ${i + 1}`,
      covers: "Traces that show the problem.",
      summary: "Seen in two traces.",
      traceIds: ["t1"],
    }));

  it("rejects more than findingsPerRun findings from a scheduled or manual run", () => {
    const over = answer({ findings: findingsOf(LOOP_LIMITS.findingsPerRun + 1) });
    for (const trigger of ["schedule", "manual"]) {
      const parsed = parseLoopAgentResult(over, trigger);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.path).toEqual(["findings"]);
    }
  });

  it("accepts findingsPerRun findings from a scheduled or manual run", () => {
    const at = answer({ findings: findingsOf(LOOP_LIMITS.findingsPerRun) });
    for (const trigger of ["schedule", "manual"]) {
      expect(parseLoopAgentResult(at, trigger).success).toBe(true);
    }
  });

  it("accepts more than findingsPerRun findings from a First look run, up to its record budget", () => {
    const many = answer({ findings: findingsOf(LOOP_LIMITS.findingsPerRun + 2) });
    expect(parseLoopAgentResult(many, "first_look").success).toBe(true);
    const over = answer({ findings: findingsOf(LOOP_LIMITS.toolCalls + 1) });
    expect(parseLoopAgentResult(over, "first_look").success).toBe(false);
  });
});

describe("startLoopRunWorker", () => {
  it("consumes the loop run queue at the configured concurrency and logs a failed job", () => {
    vi.stubEnv("LOOP_RUN_CONCURRENCY", "3");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const worker = startLoopRunWorker() as unknown as { on: ReturnType<typeof vi.fn> };
    expect(WorkerMock).toHaveBeenCalledWith("loop-run", processLoopRun, {
      connection: { redis: true },
      concurrency: 3,
    });
    const [event, onFailed] = worker.on.mock.calls[0]!;
    expect(event).toBe("failed");
    onFailed({ id: "loop-run-r1" }, new Error("boom"));
    onFailed(undefined, new Error("lost"));
    expect(errors.mock.calls).toEqual([
      ["[Loops] Job loop-run-r1 failed:", "boom"],
      ["[Loops] Job undefined failed:", "lost"],
    ]);
    errors.mockRestore();
    vi.unstubAllEnvs();
  });
});
