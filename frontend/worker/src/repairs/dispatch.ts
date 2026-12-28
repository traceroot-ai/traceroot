/**
 * The repair dispatch tick. A pending attempt row is the durable dispatch record:
 * the start route only creates it, and this tick enqueues it under one job id per
 * attempt, so a lost or failed enqueue only delays a reproduction until the next
 * tick. The processor's lease claim decides which worker runs it.
 *
 * Pending attempts are taken per project, the oldest few of each, so a burst in
 * one project never holds another project's start until it is too old to run.
 * Reproduced attempts of projects in the rollout are enqueued for verification
 * the same way, each under one job id; the verification claim decides who runs it.
 * Only the rollout's projects are read, so attempts that stay `reproduced` in other
 * projects never crowd them out.
 *
 * Each tick also:
 *   - blocks pending attempts nobody is attending any more (older than the
 *     attended window) or whose project left the rollout;
 *   - interrupts reproductions and verifications whose lease ran out (their
 *     worker died), so they end as `interrupted` and the agent's repair reclaimer
 *     destroys their sandbox. Only those states are listed, so expired
 *     `publishing` leases (reclaimed, never interrupted) never fill the batch.
 * The tick runs whether or not repairs are switched on: with them off it enqueues
 * nothing, but a reproduction cut off by the switch still ends `interrupted` and a
 * pending attempt still ends `blocked`, rather than showing a stage nothing runs.
 * Every step is safe to run from two ticks or replicas at once.
 */
import type { Queue } from "bullmq";
import { prisma } from "@traceroot/core";
import {
  INTERRUPTIBLE_REPAIR_STATES,
  interruptExpiredRepairAttempt,
  listExpiredRepairLeases,
  repairAttemptProjectAllowlist,
  repairAttemptsSwitchedOn,
  transitionRepairAttempt,
} from "@traceroot/core/repair-attempts";
import { startCronTick, type CronTickHandle } from "../scheduling/cron-tick.js";
import {
  createRedisConnection,
  createRepairReproduceQueue,
  enqueueRepairReproduction,
  type RepairReproduceJob,
  type RepairReproduceQueue,
} from "../queues/repair-reproduce-queue.js";
import {
  createRepairVerifyQueue,
  enqueueRepairVerification,
  type RepairVerifyJob,
  type RepairVerifyQueue,
} from "../queues/repair-verify-queue.js";
import { pendingBlockReason, repairDispatchCron } from "./config.js";

const log = (message: string) => console.log(`[Repairs] ${message}`);
const logError = (message: string, error: unknown) => console.error(`[Repairs] ${message}`, error);

const TICK_BATCH = 200;
/** The most of one project's pending attempts a tick enqueues: at most this many wait in the queue. */
export const REPAIR_DISPATCH_PER_PROJECT = 4;

export interface DispatchDeps {
  db: typeof prisma;
  /** Opened on the first enqueue, so a tick with repairs off never connects a queue. */
  queue: () => RepairReproduceQueue;
  /** The verification queue, opened on the first enqueue; without it no verification is enqueued. */
  verifyQueue?: () => RepairVerifyQueue;
  env: NodeJS.ProcessEnv;
  listExpired: typeof listExpiredRepairLeases;
  interrupt: typeof interruptExpiredRepairAttempt;
  transition: typeof transitionRepairAttempt;
}

export interface DispatchTickResult {
  enqueued: number;
  blocked: number;
  interrupted: number;
}

/**
 * Interrupt reproductions and verifications whose lease expired; a live or
 * re-claimed lease is left alone.
 */
async function interruptExpired(now: Date, deps: DispatchDeps): Promise<number> {
  const expired = await deps.listExpired(deps.db, {
    now,
    limit: TICK_BATCH,
    states: INTERRUPTIBLE_REPAIR_STATES,
  });
  let interrupted = 0;
  for (const lease of expired) {
    if (!(INTERRUPTIBLE_REPAIR_STATES as readonly string[]).includes(lease.state)) continue;
    try {
      const result = await deps.interrupt(deps.db, { attemptId: lease.attemptId, now });
      if (result.ok) {
        interrupted += 1;
        log(`attempt=${lease.attemptId} interrupted: its lease expired`);
      }
    } catch (error) {
      logError(`interrupt failed attempt=${lease.attemptId}`, error);
    }
  }
  return interrupted;
}

/**
 * Live projects' attempts in `state`, of the given projects only when listed: the
 * projects whose oldest such attempt is oldest come first (up to a batch), and
 * each gives its oldest few. One grouped query for the projects, limited in SQL
 * (Prisma's `distinct` reads every row), then one per project.
 */
async function listPerProject(
  db: DispatchDeps["db"],
  state: "pending" | "reproduced",
  projectIds?: string[],
) {
  const where = {
    state,
    project: { deleteTime: null },
    ...(projectIds ? { projectId: { in: projectIds } } : {}),
  };
  const projects = await db.repairAttempt.groupBy({
    by: ["projectId"],
    where,
    _min: { createTime: true },
    orderBy: { _min: { createTime: "asc" } },
    take: TICK_BATCH,
  });
  const attempts = [];
  for (const { projectId } of projects) {
    attempts.push(
      ...(await db.repairAttempt.findMany({
        where: { ...where, projectId },
        select: { id: true, projectId: true, rowVersion: true, createTime: true },
        orderBy: { createTime: "asc" },
        take: REPAIR_DISPATCH_PER_PROJECT,
      })),
    );
  }
  return attempts;
}

export async function runRepairDispatchTick(
  now: Date,
  deps: DispatchDeps,
): Promise<DispatchTickResult> {
  const result: DispatchTickResult = { enqueued: 0, blocked: 0, interrupted: 0 };
  try {
    result.interrupted = await interruptExpired(now, deps);
  } catch (error) {
    logError("expired lease read failed", error);
  }

  const pending = await listPerProject(deps.db, "pending");
  for (const attempt of pending) {
    try {
      const reason = pendingBlockReason(attempt, deps.env, now);
      if (reason) {
        const moved = await deps.transition(deps.db, {
          projectId: attempt.projectId,
          attemptId: attempt.id,
          expectedRowVersion: attempt.rowVersion,
          to: "blocked",
          reason,
          now,
        });
        if (moved.ok) {
          result.blocked += 1;
          log(`attempt=${attempt.id} blocked: ${reason}`);
        }
        continue;
      }
      await enqueueRepairReproduction(deps.queue(), {
        attemptId: attempt.id,
        projectId: attempt.projectId,
      });
      result.enqueued += 1;
    } catch (error) {
      logError(`dispatch failed attempt=${attempt.id}`, error);
    }
  }

  // Reproduced attempts of projects in the rollout go on to verification.
  if (deps.verifyQueue && repairAttemptsSwitchedOn(deps.env)) {
    const rollout = [...repairAttemptProjectAllowlist(deps.env.REPAIR_ATTEMPTS_PROJECT_IDS)];
    const reproduced =
      rollout.length > 0 ? await listPerProject(deps.db, "reproduced", rollout) : [];
    for (const attempt of reproduced) {
      try {
        await enqueueRepairVerification(deps.verifyQueue(), {
          attemptId: attempt.id,
          projectId: attempt.projectId,
        });
        result.enqueued += 1;
      } catch (error) {
        logError(`verification dispatch failed attempt=${attempt.id}`, error);
      }
    }
  }
  return result;
}

let queue: Queue<RepairReproduceJob> | undefined;
function getQueue(): Queue<RepairReproduceJob> {
  queue ??= createRepairReproduceQueue(createRedisConnection({ maxRetriesPerRequest: 3 }));
  return queue;
}

let verifyQueue: Queue<RepairVerifyJob> | undefined;
function getVerifyQueue(): Queue<RepairVerifyJob> {
  verifyQueue ??= createRepairVerifyQueue(createRedisConnection({ maxRetriesPerRequest: 3 }));
  return verifyQueue;
}

/** The tick, whatever the switch says; see the header for what it does while off. */
export function startRepairDispatch(): CronTickHandle {
  return startCronTick({
    label: "Repairs",
    expression: repairDispatchCron(),
    tick: async (now) => {
      await runRepairDispatchTick(now, {
        db: prisma,
        queue: getQueue,
        verifyQueue: getVerifyQueue,
        env: process.env,
        listExpired: listExpiredRepairLeases,
        interrupt: interruptExpiredRepairAttempt,
        transition: transitionRepairAttempt,
      });
    },
  });
}

/** Close the producer connections on shutdown. */
export async function closeRepairDispatchQueue(): Promise<void> {
  if (queue) await queue.close();
  queue = undefined;
  if (verifyQueue) await verifyQueue.close();
  verifyQueue = undefined;
}
