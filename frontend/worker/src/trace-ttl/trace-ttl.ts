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
import { Queue, Worker } from "bullmq";
import { createRedisConnection } from "../queues/detector-run-queue.js";
import { isTruthyEnvValue } from "../scheduling/env-flag.js";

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

/** Whether this process schedules the sweep. Off unless set to a truthy value. */
export function isTraceTtlSchedulerEnabled(
  value: string | undefined = process.env.TRACE_TTL_SCHEDULER_ENABLED,
): boolean {
  return isTruthyEnvValue(value);
}

let warnedNoSecret = false;

/** Aborted on shutdown, cancelling the request of a sweep in progress. */
const shuttingDown = new AbortController();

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
    signal: AbortSignal.any([AbortSignal.timeout(TRACE_TTL_TIMEOUT_MS), shuttingDown.signal]),
  });
  if (!response.ok) {
    throw new Error(`trace TTL sweep answered ${response.status}`);
  }
  console.log("[Trace TTL] sweep:", JSON.stringify(await response.json()));
}

let queue: Queue | undefined;

function getTraceTtlQueue(): Queue {
  if (!queue) {
    queue = new Queue(TRACE_TTL_QUEUE, { connection: createRedisConnection() });
  }
  return queue;
}

export function startTraceTtlWorker(): Worker {
  const worker = new Worker(TRACE_TTL_QUEUE, () => runTraceTtlSweep(), {
    connection: createRedisConnection(),
    concurrency: 1,
    // Held past the request timeout, so a slow sweep is not handed to a second worker.
    lockDuration: TRACE_TTL_TIMEOUT_MS * 2,
  });
  worker.on("failed", (job, err) => {
    console.error(`[Trace TTL] attempt ${job?.attemptsMade ?? "?"} failed:`, err.message);
  });
  void registerScheduler();
  return worker;
}

/** First wait before registering the scheduler again; it doubles up to the cap. */
export const TRACE_TTL_REGISTER_RETRY_MS = 5_000;
export const TRACE_TTL_REGISTER_RETRY_MAX_MS = 5 * 60_000;
let registerRetry: ReturnType<typeof setTimeout> | undefined;

/**
 * Registers the sweep's scheduler, idempotently: every worker process upserts the
 * same one. A failed registration (Redis down at startup, say) is tried again with
 * backoff until it succeeds or the worker stops.
 */
async function registerScheduler(waitMs = TRACE_TTL_REGISTER_RETRY_MS): Promise<void> {
  registerRetry = undefined;
  if (shuttingDown.signal.aborted) return;
  try {
    await getTraceTtlQueue().upsertJobScheduler(
      TRACE_TTL_SCHEDULER_ID,
      { pattern: TRACE_TTL_CRON, tz: "UTC" },
      {
        name: "sweep",
        data: {},
        opts: {
          attempts: TRACE_TTL_ATTEMPTS,
          backoff: { type: "exponential", delay: TRACE_TTL_BACKOFF_MS },
          removeOnComplete: true,
          removeOnFail: true,
        },
      },
    );
  } catch (err) {
    if (shuttingDown.signal.aborted) return;
    console.error(`[Trace TTL] failed to schedule the sweep; trying again in ${waitMs}ms:`, err);
    registerRetry = setTimeout(
      () => void registerScheduler(Math.min(waitMs * 2, TRACE_TTL_REGISTER_RETRY_MAX_MS)),
      waitMs,
    );
  }
}

/**
 * Removes the sweep's scheduler, so turning the switch off stops sweeps that an
 * earlier start had scheduled in Redis. Best effort: a failure is logged.
 */
export async function removeTraceTtlScheduler(): Promise<void> {
  // Its own short-lived connection: a process with the sweep off keeps none open.
  // Closing the queue leaves a connection it was given open, so it is dropped here.
  const connection = createRedisConnection();
  const offQueue = new Queue(TRACE_TTL_QUEUE, { connection });
  try {
    await offQueue.removeJobScheduler(TRACE_TTL_SCHEDULER_ID);
  } catch (err) {
    console.error("[Trace TTL] failed to remove the sweep's scheduler:", err);
  } finally {
    await offQueue.close().catch(() => undefined);
    connection.disconnect();
  }
}

/**
 * Stops the worker without waiting out a sweep in progress. The sweep's request is
 * cancelled, so its job fails and is retried later; deletes the backend already
 * submitted keep running in ClickHouse.
 */
export async function closeTraceTtlWorker(worker: Worker): Promise<void> {
  shuttingDown.abort(new Error("the detector service is shutting down"));
  clearTimeout(registerRetry);
  await worker.close();
}
