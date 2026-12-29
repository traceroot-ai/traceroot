/**
 * Ends a run with the agent's answer, from the processor's own call or from a
 * result a durable attempt stored. Findings are accepted in the finish's one
 * write, so a try that lost the run accepts and publishes nothing.
 */
import { readFirstLookReport, reportItemText } from "@traceroot/core/loops/pure";
import { publicErrorMessage } from "@traceroot/core/public-error";
import { type LoopAgentResult, type LoopFinding, type LoopRunStatus } from "@traceroot/core/loops";
import {
  finishLoopRun,
  type FinishGuard,
  type FinishTarget,
  type LoopRunFinish,
} from "./finish.js";
import { firstLookEmailEnabled } from "./first-look-email.js";
import { PENDING_FINDINGS_KEY, publishLoopFindings } from "./publish.js";

export const LOOP_NO_SUMMARY = "The run ended without a summary.";

export function timeoutMessage(timeoutMs: number): string {
  return `The run did not finish within ${Math.round(timeoutMs / 60_000)} minutes.`;
}

/** What a finished agent call means for the run. */
export function outcomeOf(result: LoopAgentResult, timeoutMs: number): LoopRunFinish {
  const summary = result.summary?.trim() ? result.summary : null;
  const usage = {
    summary,
    tracesRead: result.tracesRead ?? 0,
    costUsd: result.costUsd ?? null,
    metadata: { toolCalls: result.toolCalls ?? 0, agentStatus: result.status },
  };
  switch (result.status) {
    case "submitted":
    case "budget_exhausted":
      // Quiet, unless it has findings to accept (see settleLoopResult).
      return summary
        ? { status: "quiet", ...usage }
        : { status: "failed", ...usage, error: LOOP_NO_SUMMARY };
    case "timed_out":
      return { status: "timed_out", ...usage, error: timeoutMessage(timeoutMs) };
    case "no_summary":
      return { status: "failed", ...usage, error: LOOP_NO_SUMMARY };
    default:
      return {
        status: "failed",
        ...usage,
        error: publicErrorMessage(result.error || "The agent failed to run this loop."),
      };
  }
}

// A report can describe a different problem even when its item count
// matches the number of findings. Save only unambiguous key matches while
// we still have the accepted findings. Never match against fix prompts.
function reportKeys(summary: string, findings: LoopFinding[]): string[] {
  const keys = new Set<string>();
  const traces = new Map<string, string | null>();
  for (const { key, traceIds } of findings) {
    for (const id of traceIds) traces.set(id, traces.has(id) ? null : key);
  }
  for (const block of readFirstLookReport({ summary, metadata: null })) {
    if (block.kind !== "item") continue;
    const body = reportItemText(block.item);
    const text = body.toLowerCase();
    const matches = findings.filter((f) =>
      [f.title, f.summary].some((value) => {
        const phrase = value.trim().toLowerCase();
        return (
          phrase.length > 0 &&
          (text === phrase ||
            text.startsWith(phrase + ". ") ||
            text.startsWith(phrase + ": ") ||
            text.startsWith(phrase + " — "))
        );
      }),
    );
    const candidates = new Set(matches.map((f) => f.key));
    // The prose can paraphrase a finding. Only full trace IDs exclusive
    // to one finding serve as evidence. A shared or shortened ID cannot.
    for (const id of body.match(/[a-zA-Z0-9_-]{16,}/g) ?? []) {
      const key = traces.get(id);
      if (key) candidates.add(key);
    }
    if (candidates.size === 1) for (const key of candidates) keys.add(key);
  }
  return [...keys];
}

/**
 * Finish a run with the agent's result, or with `finish` when there is none.
 * `model` is what the run asked for; the result's own modelUsed wins, since
 * the agent alone knows its default when it was sent none.
 */
export async function settleLoopResult(
  run: FinishTarget,
  answer: { result: LoopAgentResult } | { finish: LoopRunFinish },
  model: { model: string | null; provider: string | null; source: string | null } | null,
  timeoutMs: number,
  now: Date = new Date(),
  guard?: FinishGuard,
): Promise<boolean> {
  const result = "result" in answer ? answer.result : null;
  const finish = "result" in answer ? outcomeOf(answer.result, timeoutMs) : answer.finish;
  const findings: LoopFinding[] = result && finish.status === "quiet" ? result.findings : [];
  const ranOn = result?.modelUsed ?? model;
  const metadata = {
    model: ranOn?.model ?? null,
    provider: ranOn?.provider ?? null,
    source: ranOn?.source ?? null,
    ...finish.metadata,
  };
  // Queues First look's one-time email in the finish's own write (see first-look-email.ts).
  const emailMark = (status: LoopRunStatus) =>
    firstLookEmailEnabled() &&
    run.trigger === "first_look" &&
    finish.summary?.trim() &&
    (status === "quiet" || status === "succeeded")
      ? {
          firstLookEmail: "pending",
          ...(findings.length && { firstLookEmailKeys: reportKeys(finish.summary, findings) }),
        }
      : {};
  if (findings.length === 0) {
    return finishLoopRun(
      run,
      { ...finish, metadata: { ...metadata, ...emailMark(finish.status) } },
      now,
      guard,
    );
  }

  const accepted = await finishLoopRun(
    run,
    {
      ...finish,
      status: "succeeded",
      findingKeys: findings.map((f) => f.key),
      metadata: { ...metadata, ...emailMark("succeeded"), [PENDING_FINDINGS_KEY]: { findings } },
    },
    now,
    guard,
  );
  if (!accepted) {
    console.log(
      `[Loops] run=${run.id} attempt ${run.attempts} is stale; its findings are not accepted.`,
    );
    return false;
  }
  // The tick republishes whatever this leaves pending.
  await publishLoopFindings(run.id).catch((error: unknown) =>
    console.error(`[Loops] run=${run.id} could not publish its findings:`, error),
  );
  return true;
}
