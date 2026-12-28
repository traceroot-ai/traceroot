/**
 * The repair verification queue. The dispatch tick enqueues each `reproduced`
 * attempt under one job id per attempt; the processor's lease claim decides
 * which worker verifies it. Kept apart from reproductions, which are short, so a
 * long verification never holds a reproduction's turn.
 */
import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";

export const REPAIR_VERIFY_QUEUE = "repair-verify";

export interface RepairVerifyJob {
  attemptId: string;
  projectId: string;
}

export interface RepairVerifyQueue {
  add(name: string, data: RepairVerifyJob, opts: JobsOptions): Promise<unknown>;
}

export function repairVerifyJobId(attemptId: string): string {
  return `repair-verify-${attemptId}`;
}

export function createRepairVerifyQueue(connection: Redis): Queue<RepairVerifyJob> {
  return new Queue<RepairVerifyJob>(REPAIR_VERIFY_QUEUE, { connection });
}

export async function enqueueRepairVerification(
  queue: RepairVerifyQueue,
  job: RepairVerifyJob,
): Promise<void> {
  await queue.add("repair-verify", job, {
    jobId: repairVerifyJobId(job.attemptId),
    // One BullMQ attempt: the dispatch tick re-enqueues a still-reproduced attempt.
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
  });
}
