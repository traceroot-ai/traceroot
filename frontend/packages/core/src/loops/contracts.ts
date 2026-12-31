/**
 * The Loop contracts: limits, status vocabularies, input schemas and the JSON
 * shapes the routes answer with. Pure: no database, safe in the browser.
 */
import { z } from "zod";
import { LOOP_TEMPLATE_IDS } from "./templates.ts";
import { loopScheduleSchema, type LoopSchedule } from "./schedule.ts";

export const LOOP_LIMITS = {
  loopsPerProject: 5,
  runsPerProjectPerDay: 24,
  runTimeoutMinutes: 20,
  toolCalls: 80,
  traceReads: 25,
  newFindingKeysPerRun: 2,
  findingsPerRun: 5,
  tracesPerFinding: 20,
  failureStreakToPause: 5,
  nameMaxLength: 80,
  instructionsMaxLength: 8_000,
  maxLookbackHours: 720,
  /** A new Loop's lookback: traces from the last 30 days are eligible for each run. */
  defaultLookbackHours: 720,
} as const;

/** "paused_by_system": paused after LOOP_LIMITS.failureStreakToPause failed scheduled runs in a row. */
export const LOOP_STATUSES = ["active", "paused", "paused_by_system"] as const;
export type LoopStatus = (typeof LOOP_STATUSES)[number];

export const LOOP_RUN_STATUSES = [
  "pending",
  "running",
  "succeeded",
  "quiet",
  "failed",
  "timed_out",
  "skipped_blocked",
  "skipped_paused",
  "skipped_no_traces",
] as const;
export type LoopRunStatus = (typeof LOOP_RUN_STATUSES)[number];

export const LOOP_RUN_TRIGGERS = ["schedule", "manual", "first_look"] as const;
export type LoopRunTrigger = (typeof LOOP_RUN_TRIGGERS)[number];

/**
 * Per trigger: whether a paused Loop still runs, whether a user's edit, pause or resume skips
 * a run not yet started, whether the plan counts it, and its new finding key cap. A null cap
 * means no limit: the run records every finding it confirms, past LOOP_LIMITS.findingsPerRun
 * too (First look, a broad one-time review). A number caps new keys and the run's findings
 * stay at most LOOP_LIMITS.findingsPerRun.
 */
export const LOOP_RUN_TRIGGER_POLICY: Record<
  LoopRunTrigger,
  {
    label: string;
    runsOnPaused: boolean;
    skipsOnUserTouch: boolean;
    metered: boolean;
    maxNewFindingKeys: number | null;
  }
> = {
  schedule: {
    label: "Scheduled",
    runsOnPaused: false,
    skipsOnUserTouch: false,
    metered: true,
    maxNewFindingKeys: LOOP_LIMITS.newFindingKeysPerRun,
  },
  manual: {
    label: "Manual",
    runsOnPaused: false,
    skipsOnUserTouch: false,
    metered: true,
    maxNewFindingKeys: LOOP_LIMITS.newFindingKeysPerRun,
  },
  first_look: {
    label: "First look",
    runsOnPaused: true,
    skipsOnUserTouch: true,
    metered: false,
    maxNewFindingKeys: null,
  },
};

/** Triggers whose runs no plan or daily cap counts. */
export const UNMETERED_RUN_TRIGGERS: readonly LoopRunTrigger[] = LOOP_RUN_TRIGGERS.filter(
  (t) => !LOOP_RUN_TRIGGER_POLICY[t].metered,
);

/** A stored value that isn't a known trigger reads as "schedule". */
export function parseLoopRunTrigger(stored: string): LoopRunTrigger {
  return (LOOP_RUN_TRIGGERS as readonly string[]).includes(stored)
    ? (stored as LoopRunTrigger)
    : "schedule";
}

/** The policy of a stored trigger. */
export function loopRunPolicy(trigger: string) {
  return LOOP_RUN_TRIGGER_POLICY[parseLoopRunTrigger(trigger)];
}

/** A run in one of these is still going: a Loop never has two. */
export const ACTIVE_RUN_STATUSES: readonly LoopRunStatus[] = ["pending", "running"];

/**
 * The statuses of a run that started: a plan-limit skip or a paused-loop skip
 * never did, and a pending run has not yet. An empty window's skip
 * (skipped_no_traces) started but never called the agent.
 */
export const COUNTED_RUN_STATUSES: readonly LoopRunStatus[] = [
  "running",
  "succeeded",
  "quiet",
  "failed",
  "timed_out",
];

/**
 * The rows of a Loop turn in which the agent replied: a tool call, or assistant
 * text. A model that fails before answering leaves only the kickoff and an
 * empty assistant row that carries the error. The plan counts a run from these.
 */
export const LOOP_REPLIED_MESSAGE_WHERE = [
  { role: "tool_step" },
  { role: "assistant", content: { not: "" } },
];

export const LOOP_MEMORY = { keyMaxLength: 200, contentMaxBytes: 8 * 1024 } as const;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

const name = z
  .string("name must be a non-empty string")
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .min(1, "name must be a non-empty string")
      .max(
        LOOP_LIMITS.nameMaxLength,
        `name must be at most ${LOOP_LIMITS.nameMaxLength} characters`,
      ),
  );

const modelFields = {
  source: z
    .union([z.literal("system"), z.literal("byok"), z.null()], 'source must be "system" or "byok"')
    .optional(),
  model: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
};

const lookbackRule = `Lookback must be a whole number of hours from 1 to ${LOOP_LIMITS.maxLookbackHours}`;

const loopFields = {
  template: z
    .enum(LOOP_TEMPLATE_IDS, "template is not a known loop template")
    .nullable()
    .optional(),
  schedule: loopScheduleSchema,
  dryRun: z.boolean("dryRun must be a boolean").optional(),
  enableRca: z.boolean("enableRca must be a boolean").optional(),
  lookbackHours: z
    .number(lookbackRule)
    .int(lookbackRule)
    .min(1, lookbackRule)
    .max(LOOP_LIMITS.maxLookbackHours, lookbackRule)
    .optional(),
  ...modelFields,
};

/**
 * `instructions` is the whole prompt a run works from: a template only
 * pre-fills it, so every Loop needs some, templated or not.
 */
export const LOOP_INSTRUCTIONS_REQUIRED =
  "Every loop needs instructions: they are the prompt each run follows.";

/** Why a create or rename is refused: another Loop has the name. The form shows it under Name. */
export const LOOP_NAME_TAKEN = "A loop with this name already exists";

/** A write route's 409 when its re-read finds the Loop gone after the write. */
export const LOOP_DELETED_MID_WRITE = "Loop was deleted while it was being written";

/** Why "Run now" is refused; the button shows the same reason while it is disabled. */
export const LOOP_RUN_IN_PROGRESS = "This loop already has a run in progress";
export const LOOP_RUN_PAUSED = "Resume this loop to run it.";
export const LOOP_RUN_PLAN_BLOCKED = "This workspace's Free plan loop runs are used up.";

const instructions = z
  .string({
    error: (issue) =>
      issue.input === undefined ? LOOP_INSTRUCTIONS_REQUIRED : "instructions must be text",
  })
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .min(1, LOOP_INSTRUCTIONS_REQUIRED)
      .max(
        LOOP_LIMITS.instructionsMaxLength,
        `instructions must be at most ${LOOP_LIMITS.instructionsMaxLength} characters`,
      ),
  );

export const createLoopSchema = z.object({ name, instructions, ...loopFields });
export type CreateLoopInput = z.input<typeof createLoopSchema>;

/** PATCH: every field optional; a field left out is untouched, but a sent one may not be blank. */
export const updateLoopSchema = z.object({ name, instructions, ...loopFields }).partial();
export type UpdateLoopInput = z.input<typeof updateLoopSchema>;

export const loopStatusActionSchema = z.object({
  action: z.enum(["pause", "resume"], 'action must be "pause" or "resume"'),
});

// "paused_by_system" is the scheduler's verdict, not something a caller sets.
const LOOP_STATUS_ACTIONS = { active: "resume", paused: "pause" } as const;
export const loopStatusToActionSchema = z
  .enum(["active", "paused"], 'status must be "active" or "paused"')
  .transform((status) => LOOP_STATUS_ACTIONS[status]);

// ---------------------------------------------------------------------------
// Findings: agent service → worker → signals round
// ---------------------------------------------------------------------------

/**
 * A finding key: the stable kebab-case id of a recurring problem, its signal's "loop:<key>".
 * 2-63 characters of a-z and 0-9 in words joined by single hyphens (no leading, trailing or
 * repeated hyphen).
 */
export const LOOP_FINDING_KEY_PATTERN = /^(?=.{2,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const LOOP_FINDING_TEXT_MAX = { title: 120, covers: 500, summary: 1_000 } as const;

const findingKey = z.string().regex(LOOP_FINDING_KEY_PATTERN);
const findingTitle = z.string().min(1).max(LOOP_FINDING_TEXT_MAX.title);
const findingCovers = z.string().min(1).max(LOOP_FINDING_TEXT_MAX.covers);
const unique = (values: readonly string[]) => new Set(values).size === values.length;

/** A recurring problem a run recorded; the worker writes one hit per trace. */
export const loopFindingSchema = z.object({
  key: findingKey,
  title: findingTitle,
  covers: findingCovers,
  summary: z.string().min(1).max(LOOP_FINDING_TEXT_MAX.summary),
  traceIds: z
    .array(z.string().min(1))
    .min(1)
    .max(LOOP_LIMITS.tracesPerFinding)
    .refine(unique, "traceIds must be unique"),
});
export type LoopFinding = z.infer<typeof loopFindingSchema>;

/** A Loop hit's `data`: the signals round groups the hit and titles its signal by it. */
export const loopHitDataSchema = z.object({
  loopFindingKey: findingKey,
  title: findingTitle,
  covers: findingCovers,
});
export type LoopHitData = z.infer<typeof loopHitDataSchema>;

export const LOOP_AGENT_OUTCOMES = [
  "submitted",
  "no_summary",
  "budget_exhausted",
  "timed_out",
  "error",
] as const;
export type LoopAgentOutcome = (typeof LOOP_AGENT_OUTCOMES)[number];

/**
 * The model a Loop run's turn ran on, as the agent built it: the run's own
 * choice, or the agent service's default when the run named none. `provider`
 * is a BYOK model's saved provider label, else the model's provider.
 */
export const loopRunModelSchema = z.object({
  model: z.string(),
  provider: z.string(),
  source: z.enum(["system", "byok"]),
});
export type LoopRunModel = z.infer<typeof loopRunModelSchema>;

/**
 * One of a Loop's signals as its next run sees it: the problem behind a finding
 * key and what people decided about it.
 */
export interface ExistingLoopSignal {
  key: string;
  signalId: string;
  title: string;
  /** SIGNAL_STATUSES: "open" | "resolved" | "dismissed". */
  status: string;
  /** RESOLVE_REASONS / DISMISS_REASONS code behind the current resolved or dismissed status. */
  reason: string | null;
  /** The note given with that reason; written by a person, so untrusted. */
  note: string | null;
  /** Set when people merged this signal into another: its hits land there. */
  mergedIntoId: string | null;
}

/** The agent service's answer to one Loop run; the worker validates it. */
export const loopAgentResultSchema = z.object({
  status: z.enum(LOOP_AGENT_OUTCOMES),
  summary: z.string().nullable(),
  tracesRead: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  costUsd: z.number().nullable(),
  error: z.string().nullable(),
  /** Null when the turn never started. */
  modelUsed: loopRunModelSchema.nullable(),
  /**
   * Empty when the run recorded none, and on a dry run. An uncapped run records at most its
   * record-call budget (LOOP_LIMITS.toolCalls); the worker re-checks capped triggers against
   * LOOP_LIMITS.findingsPerRun.
   */
  findings: z
    .array(loopFindingSchema)
    .max(LOOP_LIMITS.toolCalls)
    .refine((findings) => unique(findings.map((f) => f.key)), "finding keys must be unique"),
});
export type LoopAgentResult = z.infer<typeof loopAgentResultSchema>;

/**
 * The agent's answer, read against the run's trigger. The schema admits an
 * uncapped run's findings (up to its record-call budget), so a trigger with a
 * new-key cap is held to LOOP_LIMITS.findingsPerRun here. Both ways a worker
 * receives an answer (the direct call and a dispatched attempt) read it so.
 */
export function parseLoopAgentResult(body: unknown, trigger: string) {
  const capped = loopRunPolicy(trigger).maxNewFindingKeys !== null;
  return loopAgentResultSchema
    .refine((result) => !capped || result.findings.length <= LOOP_LIMITS.findingsPerRun, {
      message: `a capped run records at most ${LOOP_LIMITS.findingsPerRun} findings`,
      path: ["findings"],
    })
    .safeParse(body);
}

// ---------------------------------------------------------------------------
// Responses (dates as ISO strings)
// ---------------------------------------------------------------------------

export interface LoopRunDto {
  id: string;
  loopId: string;
  seq: number;
  trigger: LoopRunTrigger;
  slotAt: string | null;
  status: LoopRunStatus;
  attempts: number;
  sessionId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  summary: string | null;
  findingKeys: string[];
  tracesRead: number;
  error: string | null;
  metadata: Record<string, unknown> | null;
  costUsd: number | null;
  createTime: string;
}

export interface LoopDto {
  id: string;
  projectId: string;
  /** The Loop's hidden detector: signals it creates carry this detectorId. */
  detectorId: string;
  name: string;
  template: string | null;
  instructions: string;
  schedule: LoopSchedule;
  status: LoopStatus;
  dryRun: boolean;
  /** Automatic RCA on its signals: the hidden detector's enableRca. */
  enableRca: boolean;
  model: string | null;
  provider: string | null;
  source: "system" | "byok" | null;
  lookbackHours: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  failureStreak: number;
  createdBy: string;
  createTime: string;
  updateTime: string;
}

/** A Loop as the list and detail pages show it: the row plus its roll-ups. */
export interface LoopSummaryDto extends LoopDto {
  lastRun: LoopRunDto | null;
  /** Runs that called the agent. */
  runCount: number;
  /** Mean cost of those runs; null before the first one. */
  avgCostUsd: number | null;
  /** Signals the Loop created (its hidden detector's signals). */
  signalCount: number;
}

export interface LoopMemoryDto {
  id: string;
  /**
   * The Loop that last wrote the note; null = writer unknown (that Loop was
   * deleted, or the note was seeded). Every note is shared by the project's Loops.
   */
  loopId: string | null;
  /** That Loop's current name; null exactly when `loopId` is. */
  loopName: string | null;
  key: string;
  content: string;
  expiresAt: string | null;
  expired: boolean;
  updatedByRunId: string | null;
  updateTime: string;
}

export interface Paged<T> {
  data: T[];
  meta: { page: number; limit: number; total: number };
}
