/** A new project's First look: one system-started Loop run, and its pure readiness gate. */
export const FIRST_LOOK = {
  /** Customer traces with a model or tool span before it can start. */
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

/** Whether TraceRoot created this Loop for the project's First look. */
export function isFirstLookLoop(createdBy: string | null): boolean {
  return createdBy === FIRST_LOOK.actor;
}

export const FIRST_LOOK_NOTICE =
  "TraceRoot set up this loop for you. Its First look runs don't count toward your plan's loop runs.";

export interface FirstLookStats {
  traces: number;
  modelOrToolTraces: number;
}

const HOUR_MS = 3_600_000;

/** Whether an eligible project's traces are enough to start its First look now. */
export function firstLookReady(
  firstTraceReceiveTime: Date,
  stats: FirstLookStats,
  now: Date,
): boolean {
  if (stats.modelOrToolTraces < FIRST_LOOK.minTraces) return false;
  return (
    now.getTime() - firstTraceReceiveTime.getTime() >= FIRST_LOOK.spreadHours * HOUR_MS ||
    stats.traces >= FIRST_LOOK.spreadTraces
  );
}
