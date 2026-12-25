"use client";

import {
  LOOP_RUN_IN_PROGRESS,
  LOOP_RUN_PAUSED,
  LOOP_RUN_PLAN_BLOCKED,
} from "@traceroot/core/loops/pure";
import { Button } from "@/components/ui/button";

interface RunLoopProps {
  /** Queues a manual run. The page owns the request, and shows its refusal in its notices. */
  onRun: () => void;
  /** The run request is in flight. */
  isPending: boolean;
  /** A run is queued or running: a Loop never has two. */
  active: boolean;
  /** The active run has started: the button says so instead of "Run queued". */
  running?: boolean;
  /** The workspace's plan has no Loop runs left: a queued run would only be skipped. */
  planBlocked?: boolean;
  /** Paused by a person or by the system: it runs again once resumed. */
  paused?: boolean;
}

/**
 * Run now. Queues a manual run; a worker picks it up on its next tick, so until
 * one does the run stays Queued (the runs table shows it, and looks again every 10 s),
 * then Running.
 * Disabled, with the reason, while a run is active, the Loop is paused, or the
 * plan's runs are used up.
 */
export function RunLoop({ onRun, isPending, active, running, planBlocked, paused }: RunLoopProps) {
  const busy = active || isPending;
  // The same order the run route checks: an active run, then a pause, then the plan.
  const reason = active
    ? LOOP_RUN_IN_PROGRESS
    : paused
      ? LOOP_RUN_PAUSED
      : planBlocked
        ? LOOP_RUN_PLAN_BLOCKED
        : null;
  return (
    // A disabled button shows no tooltip in every browser: the wrapper carries it.
    <span title={reason ?? undefined} className="inline-flex" aria-live="polite">
      <Button
        size="sm"
        // Dark ink on the teal primary fill (about 7.7:1), and a ring held off the
        // button by a background-colored gap so it stays visible against the teal.
        className="text-primary-ink focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        disabled={busy || reason !== null}
        onClick={onRun}
      >
        {running ? "Running..." : busy ? "Run queued" : "Run now"}
      </Button>
    </span>
  );
}
