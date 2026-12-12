import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";

export { createRedisConnection } from "./detector-run-queue.js";

export const REPAIR_REPRODUCE_QUEUE = "repair-reproduce";

/** The job carries only ids: the processor reads the attempt itself when it runs. */
export interface RepairReproduceJob {
  attemptId: string;
  projectId: string;
}

/** What enqueueing needs of a queue; a test passes a fake. */
export interface RepairReproduceQueue {
  add(name: string, data: RepairReproduceJob, opts: JobsOptions): Promise<unknown>;
}

/**
 * One job id per attempt, so a second tick or replica enqueueing the same pending
 * attempt is a no-op. Jobs are removed once they finish, which frees the id for an
 * attempt whose job ended before it claimed the lease.
 */
export function repairReproduceJobId(attemptId: string): string {
  return `repair-reproduce-${attemptId}`;
}

export function createRepairReproduceQueue(connection: Redis): Queue<RepairReproduceJob> {
  return new Queue<RepairReproduceJob>(REPAIR_REPRODUCE_QUEUE, { connection });
}

export async function enqueueRepairReproduction(
  queue: RepairReproduceQueue,
  job: RepairReproduceJob,
): Promise<void> {
  await queue.add("repair-reproduce", job, {
    jobId: repairReproduceJobId(job.attemptId),
    // One BullMQ attempt: the dispatch tick re-enqueues a still-pending attempt.
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
  });
}
