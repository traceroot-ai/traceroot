/**
 * Reproduction: the first stage of a repair attempt, before any edit exists.
 *
 * A member supplies the original failing case and confirms the reviewed baseline
 * pair; the agent service checks the repository's recipe and gate workflow at the
 * pinned base commit; and the worker, holding the attempt's lease, asks the agent
 * service to run only that case through the TraceRoot harness. The shapes here are
 * what those three services send each other. Every object is `.strict()` except the
 * capability answer, which a newer agent may extend.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  ExactVersionSchema,
  GitShaSchema,
  IdSchema,
  jsonBytes,
  RepairAttemptInputV1Schema,
  RepairIdempotencyKeySchema,
  RepairReasonCodeSchema,
  RowVersionSchema,
  Sha256Schema,
  type RepairAttemptInputV1,
} from "./contracts.ts";
import { canonicalJson } from "./digest.ts";
import { parseStoredRepairInput } from "./queries.ts";

// ---------------------------------------------------------------------------
// Agent capability
// ---------------------------------------------------------------------------

/** The repair protocol this build speaks with the agent service. */
export const REPAIR_AGENT_PROTOCOL = 1;
/** Where the agent service answers which repair operations it supports. */
export const REPAIR_CAPABILITIES_PATH = "/api/v1/repair/capabilities";
export const REPAIR_REPRODUCE_OPERATION = "reproduce";
export const REPAIR_CHECK_OPERATION = "check";

/**
 * What an agent service says it can do. An agent built before repairs has no such
 * route (404); one that answers must name this protocol and the operation asked for,
 * or the caller treats it as unavailable. Unknown fields are ignored.
 */
export const RepairAgentCapabilitiesSchema = z.object({
  repair: z.object({
    protocol: z.number().int(),
    operations: z.array(z.string().max(32)).max(16),
    harnessVersions: z.array(z.string().max(32)).max(16),
    toolchain: z.object({
      cli: ExactVersionSchema,
      sdk: ExactVersionSchema,
      tsx: ExactVersionSchema,
    }),
    sandboxNode: ExactVersionSchema,
  }),
});
export type RepairAgentCapabilities = z.infer<typeof RepairAgentCapabilitiesSchema>;

/** Whether a capability answer covers `operation` at this build's protocol. */
export function agentSupportsRepair(answer: unknown, operation: string): boolean {
  const parsed = RepairAgentCapabilitiesSchema.safeParse(answer);
  return (
    parsed.success &&
    parsed.data.repair.protocol === REPAIR_AGENT_PROTOCOL &&
    parsed.data.repair.operations.includes(operation)
  );
}

// ---------------------------------------------------------------------------
// The supplied original case
// ---------------------------------------------------------------------------

/** Most UTF-8 bytes of the original case, as canonical JSONL. */
export const REPAIR_ORIGINAL_CASE_MAX_BYTES = 1024 * 1024;
/** The harness refuses an expected value nested deeper than this; the input keeps the same bound. */
export const REPAIR_CASE_MAX_DEPTH = 32;

interface CaseValueProblem {
  path: string[];
  message: string;
}

/** Half of a UTF-16 pair on its own; a whole pair reads as one code point and never matches. */
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

/**
 * The first reason a case value cannot be run as given, and where in it, or null.
 * JSON must carry it, within the nesting bound, and the harness refuses two more things
 * a parsed value can hold: a number past ±(2^53 − 1), where JSON readers round integers,
 * and text, keys included, with an unpaired surrogate. A number too small to hold, such
 * as `1e-400`, cannot be seen here: parsing already made it 0, so the case stores 0.
 */
function caseValueProblem(value: unknown, depth = 0): CaseValueProblem | null {
  if (value === null || typeof value === "boolean") return null;
  if (typeof value === "string") {
    if (!UNPAIRED_SURROGATE.test(value)) return null;
    return { path: [], message: "must be valid Unicode text, without an unpaired surrogate" };
  }
  if (typeof value === "number") {
    if (Math.abs(value) <= Number.MAX_SAFE_INTEGER) return null;
    return {
      path: [],
      message: `must be a number within ±${Number.MAX_SAFE_INTEGER}; send a larger one as a string`,
    };
  }
  const proto = typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (proto !== null && proto !== Object.prototype && !Array.isArray(value)) {
    return { path: [], message: "must be a JSON value" };
  }
  if (depth >= REPAIR_CASE_MAX_DEPTH) {
    return { path: [], message: `must nest at most ${REPAIR_CASE_MAX_DEPTH} levels` };
  }
  for (const [key, item] of Object.entries(value as object)) {
    const problem = caseValueProblem(key) ?? caseValueProblem(item, depth + 1);
    if (problem) return { ...problem, path: [key, ...problem.path] };
  }
  return null;
}

function isEmptyContainer(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  return value !== null && typeof value === "object" && Object.keys(value).length === 0;
}

const CaseValueSchema = z.unknown().superRefine((value, ctx) => {
  const problem = caseValueProblem(value);
  if (problem) ctx.addIssue({ code: "custom", ...problem });
});

/**
 * The original failing case a member supplies: the adapter's input and the value
 * the fixed subset-match scorer must find in its output. The expected value is the
 * member's assertion, never a copy of what the failing run produced. An empty
 * object or array would match anything, so it is refused, as the harness does.
 */
export const RepairOriginalCaseSchema = z
  .object({
    id: IdSchema,
    input: CaseValueSchema,
    expected: CaseValueSchema.refine((v) => !isEmptyContainer(v), {
      message: "must not be an empty object or array",
    }),
  })
  .strict()
  .refine((c) => jsonBytes(c) <= REPAIR_ORIGINAL_CASE_MAX_BYTES, {
    message: `the case must serialize to at most ${REPAIR_ORIGINAL_CASE_MAX_BYTES} bytes`,
  });
export type RepairOriginalCase = z.infer<typeof RepairOriginalCaseSchema>;

/**
 * The original case as the harness reads it and as it is retained: one canonical
 * JSONL line (keys sorted at every level) and a newline. The same case always gives
 * the same bytes, so its digest identifies it.
 */
export function originalCaseJsonl(originalCase: RepairOriginalCase): Uint8Array {
  const line = canonicalJson({
    id: originalCase.id,
    input: originalCase.input,
    expected: originalCase.expected,
  });
  return new TextEncoder().encode(`${line}\n`);
}

export function originalCaseSha256(originalCase: RepairOriginalCase): string {
  return createHash("sha256").update(originalCaseJsonl(originalCase)).digest("hex");
}

/**
 * Read retained original-case bytes back. Null unless they are exactly one valid
 * case in canonical form, so a stored object that was not written by
 * {@link originalCaseJsonl} is never run.
 */
export function parseOriginalCaseJsonl(bytes: Uint8Array): RepairOriginalCase | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (!text.endsWith("\n") || text.slice(0, -1).includes("\n")) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = RepairOriginalCaseSchema.safeParse(raw);
  if (!parsed.success) return null;
  const again = new TextDecoder().decode(originalCaseJsonl(parsed.data));
  return again === text ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// Prepare and start (web app routes)
// ---------------------------------------------------------------------------

const InputShape = RepairAttemptInputV1Schema.shape;

/** The repository a member names: the GitHub App installation and ids are resolved on the host. */
export const RepairRepositoryRequestSchema = InputShape.repository.pick({
  owner: true,
  name: true,
  baseRef: true,
});
export type RepairRepositoryRequest = z.infer<typeof RepairRepositoryRequestSchema>;

/** Most UTF-8 bytes of a prepare or start body. */
export const REPAIR_START_BODY_MAX_BYTES = REPAIR_ORIGINAL_CASE_MAX_BYTES + 16 * 1024;

const prepareFields = {
  source: InputShape.source,
  repository: RepairRepositoryRequestSchema,
  originalCase: RepairOriginalCaseSchema,
};

function boundedBody<T extends z.ZodType>(schema: T) {
  return z
    .unknown()
    .refine((v) => jsonBytes(v) <= REPAIR_START_BODY_MAX_BYTES, {
      message: `body must serialize to at most ${REPAIR_START_BODY_MAX_BYTES} bytes`,
    })
    .pipe(schema);
}

/** POST …/repair-attempts/prepare: check a start without creating anything. */
export const PrepareRepairAttemptRequestSchema = boundedBody(z.object(prepareFields).strict());
export type PrepareRepairAttemptRequest = z.infer<typeof PrepareRepairAttemptRequestSchema>;

/**
 * What the member confirmed after prepare: the base commit and the reviewed
 * baseline pair it showed. Start refuses to go on if the check at that commit no
 * longer gives exactly these.
 */
export const RepairStartConfirmationSchema = z
  .object({
    baseSha: GitShaSchema,
    baselineRunSha256: Sha256Schema,
    baselineCasesSha256: Sha256Schema,
    lastChangedCommit: GitShaSchema,
  })
  .strict();
export type RepairStartConfirmation = z.infer<typeof RepairStartConfirmationSchema>;

/** POST …/repair-attempts: start, with the member's confirmation. */
export const StartRepairAttemptRequestSchema = boundedBody(
  z
    .object({
      ...prepareFields,
      idempotencyKey: RepairIdempotencyKeySchema,
      sessionId: InputShape.source.shape.traceId.nullable(),
      confirm: RepairStartConfirmationSchema,
    })
    .strict(),
);
export type StartRepairAttemptRequest = z.infer<typeof StartRepairAttemptRequestSchema>;

// ---------------------------------------------------------------------------
// The start check (agent service)
// ---------------------------------------------------------------------------

/** What the start check is asked: a repository, and either a commit or its branch's head. */
export const RepairStartCheckRequestSchema = z
  .object({
    repository: RepairRepositoryRequestSchema,
    /** The commit to check. Null checks the branch's current head. */
    baseSha: GitShaSchema.nullable(),
    /** Ids already pinned (by an attempt); the check refuses a repository that differs. */
    expect: InputShape.repository.pick({ installationId: true, repositoryId: true }).nullable(),
  })
  .strict();
export type RepairStartCheckRequest = z.infer<typeof RepairStartCheckRequestSchema>;

export const RepairReviewedBaselinePinsSchema = InputShape.reviewedBaseline.omit({
  confirmed: true,
});
export type RepairReviewedBaselinePins = z.infer<typeof RepairReviewedBaselinePinsSchema>;

const DetailSchema = z.string().max(2000);

/** The start check's answer: every pin at the base commit, or why the start is blocked. */
export const RepairStartCheckSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ready"),
      repository: InputShape.repository,
      recipe: InputShape.recipe,
      reviewedBaseline: RepairReviewedBaselinePinsSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("blocked"),
      reason: RepairReasonCodeSchema,
      detail: DetailSchema,
    })
    .strict(),
]);
export type RepairStartCheck = z.infer<typeof RepairStartCheckSchema>;
export type RepairStartCheckReady = Extract<RepairStartCheck, { status: "ready" }>;

/** Whether these pins are the ones the member confirmed. */
export function confirmationMatches(
  check: Pick<RepairStartCheckReady, "repository" | "reviewedBaseline">,
  confirm: RepairStartConfirmation,
): boolean {
  return (
    check.repository.baseSha === confirm.baseSha &&
    check.reviewedBaseline.runSha256 === confirm.baselineRunSha256 &&
    check.reviewedBaseline.casesSha256 === confirm.baselineCasesSha256 &&
    check.reviewedBaseline.lastChangedCommit === confirm.lastChangedCommit
  );
}

/**
 * Whether a start asks for exactly what a stored attempt holds: the same failure,
 * repository, confirmed pins, case and chat. An attempt without a chat repeats a start
 * that names one, because deleting a chat clears it from its attempts and the row can't
 * tell the two apart; that chat is then not linked. The recipe follows from the
 * confirmed commit, so a repeated start needs no new check.
 */
export function startRepeatsAttempt(
  start: StartRepairAttemptRequest,
  attempt: { sessionId: string | null; input: unknown; inputVersion: number },
): boolean {
  const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
  if (!stored.supported) return false;
  const { source, repository, originalAssertion, reviewedBaseline } = stored.input;
  const { owner, name, baseRef } = repository;
  return (
    (attempt.sessionId === null || attempt.sessionId === start.sessionId) &&
    canonicalJson(source) === canonicalJson(start.source) &&
    canonicalJson({ owner, name, baseRef }) === canonicalJson(start.repository) &&
    confirmationMatches({ repository, reviewedBaseline }, start.confirm) &&
    originalAssertion.casesSha256 === originalCaseSha256(start.originalCase)
  );
}

/** The pinned input of a new attempt, from a ready check and the confirmed start. */
export function repairInputFromCheck(params: {
  source: RepairAttemptInputV1["source"];
  check: RepairStartCheckReady;
  originalCase: RepairOriginalCase;
}): RepairAttemptInputV1 {
  return {
    version: 1,
    source: params.source,
    repository: params.check.repository,
    recipe: params.check.recipe,
    originalAssertion: {
      caseId: params.originalCase.id,
      casesSha256: originalCaseSha256(params.originalCase),
    },
    reviewedBaseline: { ...params.check.reviewedBaseline, confirmed: true },
  };
}

/**
 * Whether a fresh check gives exactly the pins an attempt holds. A commit cannot
 * change, so a difference means the host's allowlist, pins or sandbox image
 * changed since the start, and an active attempt never silently follows them.
 */
export function checkMatchesInput(
  check: RepairStartCheckReady,
  input: RepairAttemptInputV1,
): boolean {
  const { confirmed: _confirmed, ...baseline } = input.reviewedBaseline;
  return (
    canonicalJson(check.repository) === canonicalJson(input.repository) &&
    canonicalJson(check.recipe) === canonicalJson(input.recipe) &&
    canonicalJson(check.reviewedBaseline) === canonicalJson(baseline)
  );
}

// ---------------------------------------------------------------------------
// Reproduction (worker → agent service)
// ---------------------------------------------------------------------------

/** The longest reproduction the agent service runs, whatever the worker asks. */
export const REPAIR_REPRODUCE_MAX_DEADLINE_MS = 30 * 60 * 1000;
/** A pending attempt older than this is blocked instead of run: nobody is attending it. */
export const REPAIR_PENDING_MAX_AGE_MS = 30 * 60 * 1000;
/**
 * How long a start's evidence must still be kept for its reproduction to be recorded:
 * the longest wait, the longest run, and five minutes for the start check and the
 * last writes.
 */
export const REPAIR_START_MIN_RETENTION_MS =
  REPAIR_PENDING_MAX_AGE_MS + REPAIR_REPRODUCE_MAX_DEADLINE_MS + 5 * 60 * 1000;

const LeaseOwnerSchema = z.string().min(1).max(128);

/**
 * The worker's request: it holds the attempt's lease as `leaseOwner`, claimed at
 * `rowVersion`. The agent service runs only while the stored attempt says exactly
 * that.
 */
export const RepairReproduceRequestSchema = z
  .object({
    protocol: z.literal(REPAIR_AGENT_PROTOCOL),
    leaseOwner: LeaseOwnerSchema,
    rowVersion: RowVersionSchema,
    deadlineMs: z.number().int().positive().max(REPAIR_REPRODUCE_MAX_DEADLINE_MS),
  })
  .strict();
export type RepairReproduceRequest = z.infer<typeof RepairReproduceRequestSchema>;

export const REPRODUCTION_OUTCOMES = ["reproduced", "not_reproduced", "blocked"] as const;
export type ReproductionOutcome = (typeof REPRODUCTION_OUTCOMES)[number];

const EvidenceRefSchema = z
  .object({ sha256: Sha256Schema, sizeBytes: z.number().int().min(0) })
  .strict();
export type RepairEvidenceRef = z.infer<typeof EvidenceRefSchema>;

/**
 * The agent service's answer. It names the attempt, project, lease owner and row
 * version it ran for, and the digests of the run files it retained; the worker
 * refuses an answer for anything else and re-derives the outcome from those files.
 */
export const RepairReproduceAnswerSchema = z
  .object({
    protocol: z.literal(REPAIR_AGENT_PROTOCOL),
    attemptId: IdSchema,
    projectId: IdSchema,
    leaseOwner: LeaseOwnerSchema,
    rowVersion: RowVersionSchema,
    outcome: z.enum(REPRODUCTION_OUTCOMES),
    reason: RepairReasonCodeSchema.nullable(),
    detail: DetailSchema,
    evidence: z
      .object({
        reproduction_run: EvidenceRefSchema.nullable(),
        reproduction_cases: EvidenceRefSchema.nullable(),
        reproduction_output: EvidenceRefSchema.nullable(),
      })
      .strict(),
  })
  .strict();
export type RepairReproduceAnswer = z.infer<typeof RepairReproduceAnswerSchema>;

/** Most characters of a blocked detail kept anywhere; details never carry payloads. */
export function boundedDetail(detail: string): string {
  return detail.length > 2000 ? `${detail.slice(0, 1997)}...` : detail;
}
