/**
 * The five-minute tick that moves trace deletion requests forward.
 *
 * Every five minutes this service asks the backend to advance every open request to
 * delete one user's trace data (`POST /api/v1/internal/trace-deletions/tick`). The
 * schedule lives here because this service already runs BullMQ; the work lives in the
 * backend, which owns ClickHouse.
 *
 * Off unless TRACE_DELETION_SCHEDULER_ENABLED is set; requests are accepted while it
 * is off and wait. One job scheduler with a fixed id, upserted by every replica, so
 * each tick runs once however many detector processes there are. A failed tick is not
 * retried: the next one is the retry, and ticking twice is harmless.
 */
import type { Worker } from "bullmq";
import { isTruthyEnvValue } from "../scheduling/env-flag.js";
import { createScheduledJob } from "../scheduling/scheduled-job.js";

export const TRACE_DELETION_QUEUE = "trace-deletions";
export const TRACE_DELETION_SCHEDULER_ID = "trace-deletions-tick";
/** Every five minutes. */
export const TRACE_DELETION_CRON = "*/5 * * * *";
export const TRACE_DELETION_PATH = "/api/v1/internal/trace-deletions/tick";

/** How long the backend has to answer before the attempt counts as failed. */
export const TRACE_DELETION_TIMEOUT_MS = 4 * 60_000;
/** Attempts per tick: one, since the next tick is the retry. */
export const TRACE_DELETION_ATTEMPTS = 1;

/** Whether this process schedules the tick. Off unless set to a truthy value. */
export function isTraceDeletionSchedulerEnabled(
  value: string | undefined = process.env.TRACE_DELETION_SCHEDULER_ENABLED,
): boolean {
  return isTruthyEnvValue(value);
}

let warnedNoSecret = false;

const job = createScheduledJob({
  queueName: TRACE_DELETION_QUEUE,
  schedulerId: TRACE_DELETION_SCHEDULER_ID,
  jobName: "tick",
  pattern: TRACE_DELETION_CRON,
  logPrefix: "[Trace deletions]",
  label: "tick",
  // Held past the request timeout, so a slow tick is not handed to a second worker.
  lockDuration: TRACE_DELETION_TIMEOUT_MS * 2,
  attempts: TRACE_DELETION_ATTEMPTS,
  backoffMs: 60_000,
  run: () => runTraceDeletionTick(),
});

/** One tick: asks the backend to advance the open requests. Throws on failure. */
export async function runTraceDeletionTick(): Promise<void> {
  const secret = process.env.INTERNAL_API_SECRET || "";
  if (!secret) {
    if (!warnedNoSecret) {
      console.warn("[Trace deletions] INTERNAL_API_SECRET is not set; the tick is skipped");
      warnedNoSecret = true;
    }
    return;
  }
  const backendUrl = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
  const response = await fetch(`${backendUrl}${TRACE_DELETION_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Internal-Secret": secret },
    body: "{}",
    signal: AbortSignal.any([
      AbortSignal.timeout(TRACE_DELETION_TIMEOUT_MS),
      job.shuttingDown.signal,
    ]),
  });
  if (!response.ok) {
    throw new Error(`trace deletion tick answered ${response.status}`);
  }
  console.log("[Trace deletions] tick:", JSON.stringify(await response.json()));
}

export function startTraceDeletionWorker(): Worker {
  return job.start();
}

/**
 * Removes the tick's scheduler, so turning the switch off stops ticks that an earlier
 * start had scheduled in Redis. Best effort: a failure is logged.
 */
export function removeTraceDeletionScheduler(): Promise<void> {
  return job.remove();
}

/** Stops the worker without waiting out a tick in progress; its request is cancelled. */
export function closeTraceDeletionWorker(worker: Worker): Promise<void> {
  return job.close(worker);
}
