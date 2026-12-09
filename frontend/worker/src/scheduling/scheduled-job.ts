/**
 * The BullMQ plumbing of a job that runs on a fixed cron: one queue, one worker, and
 * one job scheduler with a fixed id that every replica upserts, so each run happens
 * once however many processes there are, at a fixed time that a restart does not move.
 * The trace TTL sweep and the trace deletion tick both run on it; each supplies its
 * schedule, retry policy and the function a run calls.
 */
import { Queue, Worker } from "bullmq";
import { createRedisConnection } from "../queues/detector-run-queue.js";

/** First wait before registering the scheduler again; it doubles up to the cap. */
export const REGISTER_RETRY_MS = 5_000;
export const REGISTER_RETRY_MAX_MS = 5 * 60_000;

export interface ScheduledJobOptions {
  queueName: string;
  schedulerId: string;
  /** The name of each job the scheduler adds. */
  jobName: string;
  pattern: string;
  /** Prefix of every log line, e.g. "[Trace deletions]". */
  logPrefix: string;
  /** What a run is called in log lines, e.g. "sweep". */
  label: string;
  /** Held past the request timeout, so a slow run is not handed to a second worker. */
  lockDuration: number;
  attempts: number;
  /** Delay of the first retry, doubling after; only used when `attempts` is above 1. */
  backoffMs?: number;
  run: () => Promise<void>;
}

export interface ScheduledJob {
  /** Aborted on shutdown, cancelling the request of a run in progress. */
  signal: AbortSignal;
  start: () => Worker;
  remove: () => Promise<void>;
  close: (worker: Worker) => Promise<void>;
}

export function createScheduledJob(options: ScheduledJobOptions): ScheduledJob {
  const { queueName, schedulerId, logPrefix, label } = options;
  const shuttingDown = new AbortController();
  let queue: Queue | undefined;
  let registerRetry: ReturnType<typeof setTimeout> | undefined;

  function getQueue(): Queue {
    if (!queue) {
      queue = new Queue(queueName, { connection: createRedisConnection() });
    }
    return queue;
  }

  /**
   * Registers the scheduler, idempotently. A failed registration (Redis down at
   * startup, say) is tried again with backoff until it succeeds or the worker stops.
   */
  async function register(waitMs = REGISTER_RETRY_MS): Promise<void> {
    registerRetry = undefined;
    if (shuttingDown.signal.aborted) return;
    try {
      await getQueue().upsertJobScheduler(
        schedulerId,
        { pattern: options.pattern, tz: "UTC" },
        {
          name: options.jobName,
          data: {},
          opts: {
            attempts: options.attempts,
            ...(options.attempts > 1 && {
              backoff: { type: "exponential", delay: options.backoffMs },
            }),
            removeOnComplete: true,
            removeOnFail: true,
          },
        },
      );
    } catch (err) {
      if (shuttingDown.signal.aborted) return;
      console.error(
        `${logPrefix} failed to schedule the ${label}; trying again in ${waitMs}ms:`,
        err,
      );
      registerRetry = setTimeout(
        () => void register(Math.min(waitMs * 2, REGISTER_RETRY_MAX_MS)),
        waitMs,
      );
    }
  }

  return {
    signal: shuttingDown.signal,

    start() {
      const worker = new Worker(queueName, () => options.run(), {
        connection: createRedisConnection(),
        concurrency: 1,
        lockDuration: options.lockDuration,
      });
      worker.on("failed", (job, err) => {
        console.error(`${logPrefix} attempt ${job?.attemptsMade ?? "?"} failed:`, err.message);
      });
      void register();
      return worker;
    },

    /**
     * Removes the scheduler, so turning the switch off stops runs that an earlier
     * start had scheduled in Redis. Best effort: a failure is logged.
     */
    async remove() {
      // Its own short-lived connection: a process with the job off keeps none open.
      // Closing the queue leaves a connection it was given open, so it is dropped here.
      const connection = createRedisConnection();
      const offQueue = new Queue(queueName, { connection });
      try {
        await offQueue.removeJobScheduler(schedulerId);
      } catch (err) {
        console.error(`${logPrefix} failed to remove the ${label}'s scheduler:`, err);
      } finally {
        await offQueue.close().catch(() => undefined);
        connection.disconnect();
      }
    },

    /**
     * Stops the worker without waiting out a run in progress. The run's request is
     * cancelled, so its job fails and is retried later.
     */
    async close(worker) {
      shuttingDown.abort(new Error("the detector service is shutting down"));
      clearTimeout(registerRetry);
      await worker.close();
    },
  };
}
