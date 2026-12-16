import { prisma } from "@traceroot/core";
import {
  claimNextLoopAttempt,
  finalizeLoopUsage,
  heartbeatLoopAttempt,
  releaseUnstartedLoopAttempt,
  storeLoopAttemptResult,
} from "@traceroot/core/loops";
import { executeDurableLoopTurn } from "./loop-run-route.js";

const LEASE_MS = 30_000;
const POLL_MS = 1_000;
const CONCURRENCY = 2;

/** Start only after all legacy schedulers have drained. */
export function startLoopConsumer(): () => Promise<void> {
  if (process.env.LOOP_DURABLE_EXECUTION !== "true") return async () => undefined;
  let stopped = false;
  const active = new Map<AbortController, Promise<void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const claims = new Set<Promise<unknown>>();
  async function poll(): Promise<void> {
    if (stopped) return;
    try {
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      claims.add(gate);
      let job: Awaited<ReturnType<typeof claimNextLoopAttempt>>;
      try {
        job = await claimNextLoopAttempt(prisma, LEASE_MS);
        if (stopped && job) {
          await releaseUnstartedLoopAttempt(prisma, job.identity);
          job = null;
        }
      } finally {
        claims.delete(gate);
        releaseGate();
      }
      if (stopped) return;
      if (job) {
        const controller = new AbortController();
        let finishExecution!: () => void;
        const execution = new Promise<void>((resolve) => {
          finishExecution = resolve;
        });
        active.set(controller, execution);
        let heartbeatBusy = false;
        const heartbeat = setInterval(() => {
          if (heartbeatBusy) return;
          heartbeatBusy = true;
          void heartbeatLoopAttempt(prisma, job.identity, LEASE_MS)
            .then((owned) => {
              if (!owned) controller.abort();
            })
            .catch(() => controller.abort())
            .finally(() => {
              heartbeatBusy = false;
            });
        }, LEASE_MS / 3);
        const deadline = setTimeout(
          () => controller.abort(),
          Math.max(0, job.deadline.getTime() - Date.now()),
        );
        try {
          let result: Awaited<ReturnType<typeof executeDurableLoopTurn>>;
          try {
            result = await executeDurableLoopTurn(
              job.identity,
              job.deadline,
              job.model,
              job.provider,
              job.source,
              controller.signal,
            );
          } finally {
            await finalizeLoopUsage(prisma, job.identity);
          }
          if (!controller.signal.aborted) {
            await storeLoopAttemptResult(prisma, job.identity, result);
          }
        } finally {
          clearInterval(heartbeat);
          clearTimeout(deadline);
          active.delete(controller);
          finishExecution();
        }
      }
    } catch {
      console.error("[Agent] Loop consumer failed");
    } finally {
      if (!stopped) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          void poll();
        }, POLL_MS);
        timers.add(timer);
      }
    }
  }
  for (let i = 0; i < CONCURRENCY; i++) void poll();
  return async () => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    for (const controller of active.keys()) controller.abort();
    await Promise.allSettled([...claims, ...active.values()]);
  };
}
