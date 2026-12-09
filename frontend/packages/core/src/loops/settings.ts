/**
 * Loop settings the worker and the agent both read, so the two services cannot
 * disagree on what a value means. Read on every call, so a test sees the
 * current environment.
 */
import { isTruthyEnvValue, positiveIntEnv } from "../env-flag.ts";

export const DEFAULT_LOOP_RUN_CONCURRENCY = 2;

/** Loop runs one process works on at once: the worker's queue, the agent's claim loop. */
export function loopRunConcurrency(): number {
  return positiveIntEnv(process.env.LOOP_RUN_CONCURRENCY, DEFAULT_LOOP_RUN_CONCURRENCY);
}

/** Off unless "true", "1", "yes" or "on". Turn it on for every agent before any worker. */
export function isDurableLoopExecutionEnabled(
  value: string | undefined = process.env.LOOP_DURABLE_EXECUTION,
): boolean {
  return isTruthyEnvValue(value);
}
