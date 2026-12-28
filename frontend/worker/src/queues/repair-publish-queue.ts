/**
 * The repair publication queue. The dispatch tick enqueues each approved
 * `awaiting_approval` attempt, and each `publishing` attempt whose lease ran out,
 * under one job id per attempt; the processor's lease claim decides which worker
 * publishes it.
 */
import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";

export const REPAIR_PUBLISH_QUEUE = "repair-publish";

export interface RepairPublishJob {
  attemptId: string;
  projectId: string;
}

export interface RepairPublishQueue {
  add(name: string, data: RepairPublishJob, opts: JobsOptions): Promise<unknown>;
}

export function repairPublishJobId(attemptId: string): string {
  return `repair-publish-${attemptId}`;
}

export function createRepairPublishQueue(connection: Redis): Queue<RepairPublishJob> {
  return new Queue<RepairPublishJob>(REPAIR_PUBLISH_QUEUE, { connection });
}

export async function enqueueRepairPublication(
  queue: RepairPublishQueue,
  job: RepairPublishJob,
): Promise<void> {
  await queue.add("repair-publish", job, {
    jobId: repairPublishJobId(job.attemptId),
    // One BullMQ attempt: the dispatch tick re-enqueues an attempt still waiting.
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
  });
}
