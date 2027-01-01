/**
 * The daily trace TTL sweep.
 *
 * Once a day this service asks the backend to delete every project's trace data
 * older than the project's `trace_ttl_days` (`POST /api/v1/internal/trace-ttl/sweep`).
 * The schedule lives here because this service already runs BullMQ; the deletion
 * lives in the backend, which owns ClickHouse.
 *
 * Off unless TRACE_TTL_SCHEDULER_ENABLED is set. One job scheduler with a fixed id,
 * upserted by every replica, so each day's sweep runs once however many detector
 * processes there are, at a fixed time that a restart does not move. A failed sweep
 * is retried with backoff. Running it twice is harmless: the backend skips a table
 * whose earlier delete is still running, and a second delete that slips past that
 * check removes only the rows between the two cutoffs.
 */
import type { Worker } from "bullmq";
import { isTruthyEnvValue } from "../scheduling/env-flag.js";
import {
  createScheduledJob,
  REGISTER_RETRY_MAX_MS,
  REGISTER_RETRY_MS,
} from "../scheduling/scheduled-job.js";

export const TRACE_TTL_QUEUE = "trace-ttl";
export const TRACE_TTL_SCHEDULER_ID = "trace-ttl-sweep";
/** 03:00 UTC every day. */
export const TRACE_TTL_CRON = "0 3 * * *";
export const TRACE_TTL_PATH = "/api/v1/internal/trace-ttl/sweep";

/** How long the backend has to answer before the attempt counts as failed. */
export const TRACE_TTL_TIMEOUT_MS = 5 * 60_000;
/** Attempts per sweep, the first one included; retries back off from a minute. */
export const TRACE_TTL_ATTEMPTS = 3;
const TRACE_TTL_BACKOFF_MS = 60_000;
/** First wait before registering the scheduler again; it doubles up to the cap. */
export const TRACE_TTL_REGISTER_RETRY_MS = REGISTER_RETRY_MS;
export const TRACE_TTL_REGISTER_RETRY_MAX_MS = REGISTER_RETRY_MAX_MS;

/** Whether this process schedules the sweep. Off unless set to a truthy value. */
export function isTraceTtlSchedulerEnabled(
  value: string | undefined = process.env.TRACE_TTL_SCHEDULER_ENABLED,
): boolean {
  return isTruthyEnvValue(value);
}

let warnedNoSecret = false;

const job = createScheduledJob({
  queueName: TRACE_TTL_QUEUE,
  schedulerId: TRACE_TTL_SCHEDULER_ID,
  jobName: "sweep",
  pattern: TRACE_TTL_CRON,
  logPrefix: "[Trace TTL]",
  label: "sweep",
  // Held past the request timeout, so a slow sweep is not handed to a second worker.
  lockDuration: TRACE_TTL_TIMEOUT_MS * 2,
  attempts: TRACE_TTL_ATTEMPTS,
  backoffMs: TRACE_TTL_BACKOFF_MS,
  run: () => runTraceTtlSweep(),
});

/** One sweep: asks the backend to delete expired trace data. Throws on failure, so BullMQ retries. */
export async function runTraceTtlSweep(): Promise<void> {
  const secret = process.env.INTERNAL_API_SECRET || "";
  if (!secret) {
    if (!warnedNoSecret) {
      console.warn("[Trace TTL] INTERNAL_API_SECRET is not set; the sweep is skipped");
      warnedNoSecret = true;
    }
    return;
  }
  const backendUrl = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
  const response = await fetch(`${backendUrl}${TRACE_TTL_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Internal-Secret": secret },
    // The route refuses a body that doesn't say whether to delete.
    body: JSON.stringify({ dry_run: false }),
    signal: AbortSignal.any([AbortSignal.timeout(TRACE_TTL_TIMEOUT_MS), job.signal]),
  });
  if (!response.ok) {
    throw new Error(`trace TTL sweep answered ${response.status}`);
  }
  console.log("[Trace TTL] sweep:", JSON.stringify(await response.json()));
}

export function startTraceTtlWorker(): Worker {
  return job.start();
}

/**
 * Removes the sweep's scheduler, so turning the switch off stops sweeps that an
 * earlier start had scheduled in Redis. Best effort: a failure is logged.
 */
export function removeTraceTtlScheduler(): Promise<void> {
  return job.remove();
}

/**
 * Stops the worker without waiting out a sweep in progress. The sweep's request is
 * cancelled, so its job fails and is retried later; deletes the backend already
 * submitted keep running in ClickHouse.
 */
export function closeTraceTtlWorker(worker: Worker): Promise<void> {
  return job.close(worker);
}
