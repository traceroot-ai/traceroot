"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { getTraces } from "@/lib/api/traces";

// Must match MAX_BACKFILL_TRACES in the route and the Python endpoint.
const MAX_BACKFILL_TRACES = 200;

interface DetectorBackfillDialogProps {
  projectId: string;
  detectorId: string;
  /** Current list range, so the backfill covers exactly what the page shows. */
  startAfter?: string;
  endBefore?: string;
}

interface BackfillResult {
  queued: number;
  considered: number;
  truncated: boolean;
}

/**
 * Manual action to run a detector over traces that already exist.
 *
 * The range is resolved here, through the trace list, so the backend never runs
 * an unbounded scan: this page sends at most MAX_BACKFILL_TRACES ids, and the
 * endpoint re-applies trigger conditions and sampling to each of them.
 */
export function DetectorBackfillDialog({
  projectId,
  detectorId,
  startAfter,
  endBefore,
}: DetectorBackfillDialogProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BackfillResult | null>(null);

  async function runBackfill() {
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const list = await getTraces(projectId, "", {
        limit: MAX_BACKFILL_TRACES,
        start_after: startAfter,
        end_before: endBefore,
      });
      const traceIds = list.data.map((trace) => trace.trace_id).filter(Boolean);
      const truncated = (list.meta?.total ?? 0) > traceIds.length;
      if (traceIds.length === 0) {
        setResult({ queued: 0, considered: 0, truncated: false });
        return;
      }

      // One idempotency key per click, so a retried request for the same batch
      // cannot enqueue duplicate jobs.
      const batchId =
        typeof globalThis.crypto?.randomUUID === "function"
          ? globalThis.crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

      const response = await fetch(`/api/projects/${projectId}/detectors/${detectorId}/backfill`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ traceIds, batchId }),
      });
      if (!response.ok) {
        throw new Error(
          response.status === 404
            ? "This detector is no longer available. Reload the page."
            : "Could not queue the runs. Try again.",
        );
      }

      const body = (await response.json()) as { queued?: unknown };
      setResult({
        queued: typeof body.queued === "number" ? body.queued : 0,
        considered: traceIds.length,
        truncated,
      });
      await queryClient.invalidateQueries({
        queryKey: ["detector-runs", projectId, detectorId],
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not queue the runs.");
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 text-[12px]"
        onClick={() => setOpen(true)}
      >
        Run on existing traces
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Run this detector on existing traces</DialogTitle>
            <DialogDescription>
              Queues this detector for up to {MAX_BACKFILL_TRACES} traces in the selected date
              range. Trigger conditions and sampling still apply, so fewer may run. Re-running a
              trace replaces that trace&apos;s existing run for this detector.
            </DialogDescription>
          </DialogHeader>

          {error && <p className="text-[12px] text-destructive">{error}</p>}

          {result && (
            <p className="text-[12px] text-muted-foreground">
              {result.considered === 0
                ? "No traces in this range."
                : `Queued ${result.queued} of ${result.considered} traces. Runs appear here as they finish.`}
              {result.truncated &&
                ` The range holds more than ${MAX_BACKFILL_TRACES} traces, so only the first ${MAX_BACKFILL_TRACES} were considered.`}
            </p>
          )}

          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setOpen(false)} disabled={running}>
              Close
            </Button>
            <Button size="sm" onClick={runBackfill} disabled={running}>
              {running ? "Queueing..." : "Queue runs"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
