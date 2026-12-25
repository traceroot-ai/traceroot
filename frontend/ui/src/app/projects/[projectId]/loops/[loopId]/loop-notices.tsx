import { ApiError } from "@/lib/api/errors";
import Link from "next/link";
import type { Loop } from "@/features/loops/hooks/use-loops";
import type { LoopNotice } from "@/features/loops/components/loop-notice-list";
import { formatLookback, pauseDetail } from "@/features/loops/loop-display";
import { FIRST_LOOK_NOTICE, isFirstLookLoop, type LoopRunDto } from "@traceroot/core/loops/pure";
import { LOOP_RUN_QUOTAS, PlanType } from "@traceroot/core";

/**
 * What the loop page says above its runs: a warning for what stops its runs,
 * a note for the rest, and an error for a failed request. Warnings come first.
 */
export function loopNotices({
  loop,
  planBlocked,
  workspaceId,
  linkedRun,
  linkedRunError,
  retryLinkedRun,
  errors,
}: {
  loop: Loop | undefined;
  planBlocked: boolean;
  workspaceId: string | undefined;
  linkedRun: LoopRunDto | undefined;
  linkedRunError: Error | null;
  retryLinkedRun: () => void;
  errors: (Error | null)[];
}): LoopNotice[] {
  const warnings: LoopNotice[] = [];
  const notes: LoopNotice[] = [];
  if (loop?.status === "paused_by_system") {
    warnings.push({ tone: "warning", content: pauseDetail(loop.status, loop.failureStreak) });
  } else if (loop?.status === "paused") {
    notes.push({ tone: "note", content: "Paused. Resume it to run on schedule again." });
  }
  if (planBlocked) {
    warnings.push({
      tone: "warning",
      content: (
        <>
          Your Free plan&apos;s {LOOP_RUN_QUOTAS[PlanType.FREE].included} loop runs are used up.
          Runs are skipped until you{" "}
          <Link
            href={`/workspaces/${workspaceId}/settings/billing?upgrade=loop-runs`}
            className="font-medium underline"
          >
            upgrade
          </Link>
          .
        </>
      ),
    });
  }
  if (loop?.dryRun) {
    notes.push({
      tone: "note",
      content: "Dry run: this loop records a summary for each run and writes no findings.",
    });
  }
  if (loop && isFirstLookLoop(loop.createdBy)) {
    notes.push({ tone: "note", content: FIRST_LOOK_NOTICE });
  }
  if (loop) {
    notes.push({
      tone: "note",
      content: `Each run looks at traces from the last ${formatLookback(loop.lookbackHours)}.`,
    });
  }
  if (linkedRun && !linkedRun.sessionId) {
    notes.push({ tone: "note", content: `Run #${linkedRun.seq} has no transcript yet.` });
  } else if (linkedRunError instanceof ApiError && linkedRunError.status === 404) {
    notes.push({ tone: "note", content: "The linked run was not found." });
  } else if (linkedRunError) {
    notes.push({
      tone: "error",
      content: (
        <>
          Could not load the linked run.{" "}
          <button type="button" className="font-medium underline" onClick={retryLinkedRun}>
            Retry
          </button>
        </>
      ),
    });
  }
  const failed = errors.flatMap((e) => (e ? [{ tone: "error" as const, content: e.message }] : []));
  return [...warnings, ...notes, ...failed];
}
