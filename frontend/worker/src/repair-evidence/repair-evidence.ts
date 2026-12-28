/**
 * The daily repair evidence sweep.
 *
 * Once a day this service asks the backend to delete repair evidence that has
 * expired (90 days after its attempt's last state change, or when the trace it was
 * copied from expires under the project's trace_ttl_days, whichever is first; at
 * once for a deleted project) and objects no live attempt owns
 * (`POST /api/v1/internal/repair-evidence/sweep`). The schedule lives
 * here because this service already runs BullMQ; the deletion lives in the backend,
 * which owns the object store.
 *
 * On unless REPAIR_EVIDENCE_SCHEDULER_ENABLED is set to a false value ("false", "0",
 * "no" or "off"). Unlike the other switches it defaults to on: evidence holds
 * customer payloads, and it has to expire whether or not repairs are enabled, and
 * after they are turned off. With no evidence stored, a sweep lists one empty prefix.
 * One job scheduler with a fixed id, upserted by every replica, so each day's sweep
 * runs once however many detector processes there are. A failed sweep is retried
 * with backoff; running it twice is harmless.
 */
import type { Worker } from "bullmq";
import { createScheduledJob } from "../scheduling/scheduled-job.js";

export const REPAIR_EVIDENCE_QUEUE = "repair-evidence";
export const REPAIR_EVIDENCE_SCHEDULER_ID = "repair-evidence-sweep";
/** 03:30 UTC every day, after the trace TTL sweep. */
export const REPAIR_EVIDENCE_CRON = "30 3 * * *";
export const REPAIR_EVIDENCE_PATH = "/api/v1/internal/repair-evidence/sweep";

/** How long the backend has to answer before the attempt counts as failed. */
export const REPAIR_EVIDENCE_TIMEOUT_MS = 5 * 60_000;
/** Attempts per sweep, the first one included; retries back off from a minute. */
export const REPAIR_EVIDENCE_ATTEMPTS = 3;
const REPAIR_EVIDENCE_BACKOFF_MS = 60_000;

const FALSE_VALUES = ["false", "0", "no", "off"];

/** Whether this process schedules the sweep. On unless set to a false value. */
export function isRepairEvidenceSchedulerEnabled(
  value: string | undefined = process.env.REPAIR_EVIDENCE_SCHEDULER_ENABLED,
): boolean {
  return !FALSE_VALUES.includes((value ?? "").trim().toLowerCase());
}

let warnedNoSecret = false;

const job = createScheduledJob({
  queueName: REPAIR_EVIDENCE_QUEUE,
  schedulerId: REPAIR_EVIDENCE_SCHEDULER_ID,
  jobName: "sweep",
  pattern: REPAIR_EVIDENCE_CRON,
  logPrefix: "[Repair evidence]",
  label: "sweep",
  // Held past the request timeout, so a slow sweep is not handed to a second worker.
  lockDuration: REPAIR_EVIDENCE_TIMEOUT_MS * 2,
  attempts: REPAIR_EVIDENCE_ATTEMPTS,
  backoffMs: REPAIR_EVIDENCE_BACKOFF_MS,
  run: () => runRepairEvidenceSweep(),
});

/**
 * One sweep: asks the backend to delete expired and orphaned evidence. Throws on
 * failure, also when the sweep ran but reports something it could not list, check or
 * delete, so the failure is logged as an error and the sweep is retried.
 */
export async function runRepairEvidenceSweep(): Promise<void> {
  const secret = process.env.INTERNAL_API_SECRET || "";
  if (!secret) {
    if (!warnedNoSecret) {
      console.warn("[Repair evidence] INTERNAL_API_SECRET is not set; the sweep is skipped");
      warnedNoSecret = true;
    }
    return;
  }
  const backendUrl = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
  const response = await fetch(`${backendUrl}${REPAIR_EVIDENCE_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Internal-Secret": secret },
    // The route refuses a body that doesn't say whether to delete.
    body: JSON.stringify({ dry_run: false }),
    signal: AbortSignal.any([AbortSignal.timeout(REPAIR_EVIDENCE_TIMEOUT_MS), job.signal]),
  });
  if (!response.ok) {
    throw new Error(`repair evidence sweep answered ${response.status}`);
  }
  const report = await response.json();
  const summary = JSON.stringify(report);
  if (
    report.failed_attempts ||
    report.failed_objects ||
    report.orphan_listing_failed ||
    report.orphan_settle_failed
  ) {
    throw new Error(`repair evidence sweep left failures behind: ${summary}`);
  }
  console.log("[Repair evidence] sweep:", summary);
}

export function startRepairEvidenceWorker(): Worker {
  return job.start();
}

/** Removes the sweep's scheduler, so switching it off stops sweeps an earlier start scheduled. */
export function removeRepairEvidenceScheduler(): Promise<void> {
  return job.remove();
}

/** Stops the worker without waiting out a sweep in progress; its job is retried later. */
export function closeRepairEvidenceWorker(worker: Worker): Promise<void> {
  return job.close(worker);
}
