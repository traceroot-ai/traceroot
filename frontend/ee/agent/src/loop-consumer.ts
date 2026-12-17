import { prisma } from "@traceroot/core";
import {
  claimNextLoopAttempt,
  heartbeatLoopAttempt,
  releaseLoopAttempt,
  storeLoopAttemptResult,
  type ClaimedLoopAttempt,
} from "@traceroot/core/loops";
import { executeDurableLoopTurn } from "./loop-run-route.js";

const LEASE_MS = 30_000;
const POLL_MS = 1_000;
const CONCURRENCY = 2;

export function isDurableLoopExecutionEnabled(value = process.env.LOOP_DURABLE_EXECUTION): boolean {
  return ["true", "1", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** Start only after all legacy schedulers have drained. */
export function startLoopConsumer(): () => Promise<void> {
  if (!isDurableLoopExecutionEnabled()) return async () => undefined;
  let stopped = false;
  const stop = new AbortController();

  async function run(job: ClaimedLoopAttempt): Promise<void> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    stop.signal.addEventListener("abort", abort);
    const deadline = setTimeout(abort, Math.max(0, job.deadline.getTime() - Date.now()));
    let beating = false;
    const heartbeat = setInterval(() => {
      if (beating) return;
      beating = true;
      heartbeatLoopAttempt(prisma, job.owner, LEASE_MS)
        .then((owned) => {
          if (!owned) abort();
        })
        .catch((error) => {
          console.error(`[Agent] Loop run ${job.runId} heartbeat failed:`, error);
          abort();
        })
        .finally(() => {
          beating = false;
        });
    }, LEASE_MS / 3);
    try {
      const result = await executeDurableLoopTurn(job, controller.signal);
      if (!controller.signal.aborted) await storeLoopAttemptResult(prisma, job.owner, result);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      stop.signal.removeEventListener("abort", abort);
    }
  }

  async function worker(): Promise<void> {
    while (!stopped) {
      try {
        const job = await claimNextLoopAttempt(prisma, LEASE_MS);
        if (!job) {
          await sleep(POLL_MS, stop.signal);
          continue;
        }
        if (stopped) {
          await releaseLoopAttempt(prisma, job.owner);
          return;
        }
        await run(job);
      } catch (error) {
        console.error("[Agent] Loop consumer failed:", error);
        await sleep(POLL_MS, stop.signal);
      }
    }
  }

  const workers = Array.from({ length: CONCURRENCY }, () => worker());
  return async () => {
    stopped = true;
    stop.abort();
    await Promise.allSettled(workers);
  };
}
