/**
 * Loop scheduler settings, read from the environment on every call so a test
 * (or a tick) sees the current value. LOOPS_ENABLED stays the UI switch; the
 * worker only runs Loops when LOOP_SCHEDULER_ENABLED is set.
 */
import cron from "node-cron";
import { positiveIntEnv } from "@traceroot/core";
import { LOOP_LIMITS } from "@traceroot/core/loops";
import { isTruthyEnvValue } from "../scheduling/env-flag.js";

/** Off unless "true", "1", "yes" or "on". */
export function isLoopSchedulerEnabled(
  value: string | undefined = process.env.LOOP_SCHEDULER_ENABLED,
): boolean {
  return isTruthyEnvValue(value);
}

/**
 * Whether the hourly First look sweep runs. Off while the Loop scheduler is, since nothing
 * would start the runs it creates. Otherwise on when unset or blank, and off for any other
 * value but "true", "1", "yes" or "on".
 */
export function isFirstLookSchedulerEnabled(
  value: string | undefined = process.env.FIRST_LOOK_SCHEDULER_ENABLED,
): boolean {
  if (!isLoopSchedulerEnabled()) return false;
  return !value?.trim() || isTruthyEnvValue(value);
}

export const DEFAULT_LOOP_TICK_CRON = "*/5 * * * *";

/** A run still "running" this long past its timeout belongs to a dead worker. */
export const LOOP_RECLAIM_GRACE_MS = 5 * 60_000;
/** A reclaimed run is retried until it has been tried this many times, then failed. */
export const LOOP_RUN_MAX_ATTEMPTS = 2;
/** The agent call is aborted this long after the run's deadline. */
export const LOOP_AGENT_ABORT_SLACK_MS = 60_000;

/** LOOP_TICK_CRON, or the default when it is unset, blank or not a valid expression. */
export function loopTickCron(): string {
  const value = process.env.LOOP_TICK_CRON?.trim();
  if (!value) return DEFAULT_LOOP_TICK_CRON;
  if (cron.validate(value)) return value;
  console.warn(
    `[Loops] LOOP_TICK_CRON ${JSON.stringify(value)} is not a valid cron expression; using ${DEFAULT_LOOP_TICK_CRON}`,
  );
  return DEFAULT_LOOP_TICK_CRON;
}

/**
 * At most the agent's own limit, which it applies to whatever deadline it is
 * sent: a longer wait here would only delay the run's timeout and its reclaim.
 */
export function loopRunTimeoutMs(): number {
  const limit = LOOP_LIMITS.runTimeoutMinutes * 60_000;
  return Math.min(positiveIntEnv(process.env.LOOP_RUN_TIMEOUT_MS, limit), limit);
}

// Shared with the agent, which reads the same two settings.
export {
  DEFAULT_LOOP_RUN_CONCURRENCY,
  isDurableLoopExecutionEnabled,
  loopRunConcurrency,
} from "@traceroot/core/loops";
