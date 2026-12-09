/**
 * A new project's First look: one Loop run, started by the system once the
 * project has enough traces to read. The readiness gate here is pure, safe in the browser.
 */
import { LOOP_LIMITS } from "./contracts.ts";

export const FIRST_LOOK = {
  templateId: "first-look",
  /** Customer traces in the window before it can start. */
  minTraces: 30,
  /** It also waits this long after the first trace, unless spreadTraces arrived sooner. */
  spreadHours: 24,
  spreadTraces: 200,
  /** Days after the owner's signup that a project can still get one. */
  giveUpDays: 14,
  /** First look runs per project: the first, and up to 3 retries after it failed. */
  maxRuns: 4,
  /** `Loop.createdBy` of the Loop it creates. */
  actor: "system:first-look",
} as const;

export const FIRST_LOOK_NOTICE =
  "TraceRoot set up this loop for you. Its first run doesn't count toward your plan's loop runs.";

export interface FirstLookStats {
  traces: number;
  hasLlmOrToolSpans: boolean;
}

const HOUR_MS = 3_600_000;

/** The window the stats and the run read: the new Loop's default lookback. */
export function firstLookWindowStart(now: Date): Date {
  return new Date(now.getTime() - LOOP_LIMITS.defaultLookbackHours * HOUR_MS);
}

/** Whether the project's First look can start now. */
export function firstLookReady(
  project: { firstTraceReceiveTime: Date | null; firstLookTime: Date | null; signupTime: Date },
  stats: FirstLookStats,
  now: Date,
): boolean {
  const first = project.firstTraceReceiveTime;
  if (project.firstLookTime || !first) return false;
  if (now.getTime() - project.signupTime.getTime() > FIRST_LOOK.giveUpDays * 24 * HOUR_MS) {
    return false;
  }
  if (stats.traces < FIRST_LOOK.minTraces || !stats.hasLlmOrToolSpans) return false;
  return (
    now.getTime() - first.getTime() >= FIRST_LOOK.spreadHours * HOUR_MS ||
    stats.traces >= FIRST_LOOK.spreadTraces
  );
}
