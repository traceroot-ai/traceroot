/**
 * Repair reproduction settings, read from the environment on every call so a test
 * (or a tick) sees the current value.
 *
 * The worker runs repair reproductions only while REPAIR_ATTEMPTS_ENABLED is on;
 * each attempt also needs its project on REPAIR_ATTEMPTS_PROJECT_IDS (the same two
 * switches the web app's routes check).
 */
import cron from "node-cron";
import { REPAIR_REPRODUCE_MAX_DEADLINE_MS } from "@traceroot/core/repair-attempts";
import { isTruthyEnvValue } from "../scheduling/env-flag.js";

export function isRepairWorkerEnabled(
  value: string | undefined = process.env.REPAIR_ATTEMPTS_ENABLED,
): boolean {
  return isTruthyEnvValue(value);
}

/** Every 15 seconds: a start is attended, so it should not wait long for its tick. */
export const DEFAULT_REPAIR_DISPATCH_CRON = "*/15 * * * * *";
export const DEFAULT_REPAIR_REPRODUCE_CONCURRENCY = 2;
export const DEFAULT_REPAIR_REPRODUCE_TIMEOUT_MS = 20 * 60_000;

/** A pending attempt older than this is blocked instead of run: nobody is attending it. */
export const REPAIR_PENDING_MAX_AGE_MS = 30 * 60_000;
/** How long a new attempt may wait for its original case to be retained by the start. */
export const REPAIR_ORIGINAL_CASE_GRACE_MS = 2 * 60_000;
/** The reproduction lease, renewed while the agent works. */
export const REPAIR_LEASE_TTL_MS = 2 * 60_000;
export const REPAIR_LEASE_RENEW_MS = 30_000;
/** The agent call is aborted this long after the reproduction's own deadline. */
export const REPAIR_AGENT_ABORT_SLACK_MS = 60_000;

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number((value ?? "").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function repairDispatchCron(): string {
  const value = process.env.REPAIR_DISPATCH_CRON?.trim();
  if (value && cron.validate(value)) return value;
  return DEFAULT_REPAIR_DISPATCH_CRON;
}

/** At most the agent's own limit, which it applies to whatever deadline it is sent. */
export function repairReproduceTimeoutMs(): number {
  return Math.min(
    positiveInt(process.env.REPAIR_REPRODUCE_TIMEOUT_MS, DEFAULT_REPAIR_REPRODUCE_TIMEOUT_MS),
    REPAIR_REPRODUCE_MAX_DEADLINE_MS,
  );
}

export function repairReproduceConcurrency(): number {
  return positiveInt(
    process.env.REPAIR_REPRODUCE_CONCURRENCY,
    DEFAULT_REPAIR_REPRODUCE_CONCURRENCY,
  );
}
