/**
 * Repair attempt contracts: the states, evidence kinds and strict shapes shared by
 * the web app, the worker and the agent service.
 *
 * A repair attempt is one user-started run from a detected failure to a verified,
 * approved patch. Its row is the authority for the attempt's stage; chat keeps only
 * a link to it. The pinned input holds ids, repository paths and digests, never a
 * payload: the original case, the reviewed baseline pair, run files, raw output and
 * diffs are evidence objects in storage, written once and read back against their
 * digest through the backend's internal repair-evidence routes.
 *
 * Every object schema here is `.strict()`: an unknown field, an unknown input
 * version or an oversized body is refused, never ignored.
 */
import { z } from "zod";
import { REPAIR_SEALED_EVIDENCE, type RepairSealedEvidenceKind } from "./gate.ts";

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

export const REPAIR_ATTEMPT_STATES = [
  "pending",
  "reproducing",
  "reproduced",
  "not_reproduced",
  "verifying",
  "verified",
  "awaiting_approval",
  "publishing",
  "published",
  "blocked",
  "interrupted",
  "expired",
] as const;
export type RepairAttemptState = (typeof REPAIR_ATTEMPT_STATES)[number];
export const RepairAttemptStateSchema = z.enum(REPAIR_ATTEMPT_STATES);

export function isRepairAttemptState(value: string): value is RepairAttemptState {
  return (REPAIR_ATTEMPT_STATES as readonly string[]).includes(value);
}

/** States a running stage holds a lease in; entered only by claiming the lease. */
export const LEASED_REPAIR_STATES = ["reproducing", "verifying", "publishing"] as const;
export type LeasedRepairState = (typeof LEASED_REPAIR_STATES)[number];

export function isLeasedRepairState(state: string): state is LeasedRepairState {
  return (LEASED_REPAIR_STATES as readonly string[]).includes(state);
}

/** States with no way out. */
export const TERMINAL_REPAIR_STATES = [
  "not_reproduced",
  "published",
  "blocked",
  "interrupted",
  "expired",
] as const satisfies readonly RepairAttemptState[];

/**
 * Allowed transitions, from → to. A leased target is entered only through the lease
 * claim; `publishing → publishing` is the claim of a lease that ran out, so an
 * interrupted publication is reconciled rather than abandoned.
 */
export const REPAIR_TRANSITIONS: Readonly<
  Record<RepairAttemptState, readonly RepairAttemptState[]>
> = {
  pending: ["reproducing", "blocked", "expired"],
  reproducing: ["reproduced", "not_reproduced", "blocked", "interrupted"],
  reproduced: ["verifying", "blocked", "expired"],
  verifying: ["verified", "blocked", "interrupted"],
  verified: ["awaiting_approval", "blocked", "expired"],
  awaiting_approval: ["publishing", "blocked", "expired"],
  publishing: ["publishing", "published", "blocked"],
  not_reproduced: [],
  published: [],
  blocked: [],
  interrupted: [],
  expired: [],
};

/**
 * States the retention sweep moves to `expired` once it deletes their evidence: an
 * attempt waiting on a person or a next stage. A running stage keeps its state (its
 * lease decides what happens to it), and a terminal one keeps its outcome; both are
 * only marked as having no evidence left. The backend sweep keeps the same list.
 */
export const SWEEP_EXPIRES_REPAIR_STATES = [
  "pending",
  "reproduced",
  "verified",
  "awaiting_approval",
] as const satisfies readonly RepairAttemptState[];

// ---------------------------------------------------------------------------
// Evidence kinds
// ---------------------------------------------------------------------------

export const REPAIR_EVIDENCE_KINDS = [
  // Pinned at start: the supplied original case and a copy of the reviewed baseline pair.
  "original_case",
  "baseline_run",
  "baseline_cases",
  // Dependency installation in the attempt sandbox.
  "setup_output",
  // The original case, before any edit.
  "reproduction_run",
  "reproduction_cases",
  "reproduction_output",
  // The one candidate: its canonical file manifest and its diff.
  "candidate_manifest",
  "candidate_diff",
  // The original case again, on the candidate in a fresh sandbox.
  "verification_run",
  "verification_cases",
  "verification_output",
  // The healthy cases through the gate, against the reviewed baseline pair.
  "gate_run",
  "gate_cases",
  "gate_output",
  "controller_transcript",
] as const;
export type RepairEvidenceKind = (typeof REPAIR_EVIDENCE_KINDS)[number];
export const RepairEvidenceKindSchema = z.enum(REPAIR_EVIDENCE_KINDS);

/** Kinds holding a process's raw output; their receipt carries its raw exit code. */
export const REPAIR_OUTPUT_EVIDENCE_KINDS = [
  "setup_output",
  "reproduction_output",
  "verification_output",
  "gate_output",
] as const satisfies readonly RepairEvidenceKind[];

/** Evidence an attempt must still hold, unexpired, before it can be approved. */
export const APPROVAL_REQUIRED_EVIDENCE = [
  "original_case",
  "baseline_run",
  "baseline_cases",
  "reproduction_run",
  "reproduction_cases",
  "reproduction_output",
  "candidate_manifest",
  "candidate_diff",
  "verification_run",
  "verification_cases",
  "verification_output",
  "gate_run",
  "gate_cases",
  "gate_output",
] as const satisfies readonly RepairEvidenceKind[];

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const REPAIR_LIMITS = {
  /** Most UTF-8 bytes of the pinned input, serialized as JSON. */
  inputBytes: 16 * 1024,
  /** Most UTF-8 bytes of a whole create request, serialized as JSON. */
  createRequestBytes: 20 * 1024,
  /** Most bytes of one evidence object; the backend refuses more. */
  evidenceBytes: 32 * 1024 * 1024,
  /** Evidence is kept at most this many days after the attempt's last state change. */
  retentionDays: 90,
  /** Longest lease a claim or renewal may ask for. */
  maxLeaseMs: 60 * 60 * 1000,
} as const;

// ---------------------------------------------------------------------------
// Field shapes
// ---------------------------------------------------------------------------

/** An opaque identifier (attempt, trace, span, finding, signal, session, user). */
export const IdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "must be an identifier");

/** Whether a value is an identifier as `IdSchema` accepts it (so never `.` or `..`). */
export function isRepairId(value: unknown): value is string {
  return IdSchema.safeParse(value).success;
}
export const RepairIdempotencyKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "must use letters, digits and . _ : -");
export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase hex SHA-256");
export const GitShaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/, "must be a full lowercase commit SHA");
/**
 * An exact version such as `0.10.0` or `0.11.0-rc.1`, by semver's grammar; never a
 * range or a tag. Build metadata (`+…`) is refused, because npm drops it.
 */
export const ExactVersionSchema = z
  .string()
  .max(64)
  .regex(
    /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/,
    "must be an exact version",
  );
/** A row version as compare-and-set uses it. */
export const RowVersionSchema = z.number().int().min(0).max(2_147_483_647);
/** Printable ASCII, for names shown to people (a job name may contain spaces). */
const LabelSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x20-\x7E]+$/, "must be printable ASCII")
  .refine((v) => v.trim() === v, "must not start or end with a space");
/** A code, never free text: state reasons and approval blockers. */
export const RepairReasonCodeSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_]+$/, "must be a lowercase code");
/** Reason code an attempt is blocked with when a member cancelled it. */
export const REPAIR_CANCELLED_REASON = "cancelled";

/**
 * A file path inside the repository: relative, forward slashes, no empty, `.` or
 * `..` segment, no backslash or control character. The repository root itself is
 * not a path.
 */
export function isRepoPath(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return false;
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
const RepoPathSchema = z
  .string()
  .refine(isRepoPath, "must be a relative path inside the repository");

const GithubOwnerSchema = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "must be a GitHub account name");
const GithubRepoNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/, "must be a GitHub repository name")
  .refine((v) => v !== "." && v !== "..", "must be a GitHub repository name");
const GitRefNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9._/-]+$/, "must be a branch name")
  .refine(
    // Git's rules for the characters above. A `.` part would also be dropped from a URL
    // and read another branch than the one pinned.
    (v) =>
      !v.includes("..") &&
      !v.endsWith(".") &&
      v.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock")),
    "must be a branch name",
  );
const PositiveIntSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const NpmCiFlagSchema = z
  .string()
  .max(64)
  .regex(/^--[a-z][a-z0-9-]*(?:=[A-Za-z0-9._-]+)?$/, "must be an npm ci flag");
export const REPAIR_WORKFLOW_EVENTS = ["pull_request", "merge_group"] as const;

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** UTF-8 size of a value serialized as JSON; Infinity when it cannot be serialized. */
export function jsonBytes(value: unknown): number {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 0 : utf8Bytes(text);
  } catch {
    return Infinity;
  }
}

// ---------------------------------------------------------------------------
// Pinned input
// ---------------------------------------------------------------------------

/**
 * What an attempt is pinned to when it is created: the failure it repairs, the
 * repository and base commit, the recipe and toolchain, the supplied original case
 * and the reviewed baseline pair. The original assertion and the baseline are
 * separate parts: the first proves the failure and its fix, the second is the
 * healthy regression gate, and neither stands in for the other.
 */
export const RepairAttemptInputV1Schema = z
  .object({
    version: z.literal(1),
    /** The failure being repaired. A trace may later expire; its ids stay. */
    source: z
      .object({
        traceId: IdSchema,
        spanId: IdSchema.nullable(),
        findingId: IdSchema.nullable(),
        signalId: IdSchema.nullable(),
      })
      .strict(),
    repository: z
      .object({
        provider: z.literal("github"),
        installationId: PositiveIntSchema,
        repositoryId: PositiveIntSchema,
        owner: GithubOwnerSchema,
        name: GithubRepoNameSchema,
        baseRef: GitRefNameSchema,
        baseSha: GitShaSchema,
      })
      .strict(),
    /** The supported recipe as found at the base commit, with every pin it resolves. */
    recipe: z
      .object({
        configPath: RepoPathSchema,
        configSha256: Sha256Schema,
        harness: z
          .object({ version: LabelSchema, path: RepoPathSchema, sha256: Sha256Schema })
          .strict(),
        entry: RepoPathSchema,
        sourceRoots: z.array(RepoPathSchema).min(1).max(16),
        healthyDataset: z.object({ path: RepoPathSchema, sha256: Sha256Schema }).strict(),
        lockfile: z
          .object({
            path: RepoPathSchema.refine(
              (p) => p === "package-lock.json" || p.endsWith("/package-lock.json"),
              "must be an npm package-lock.json",
            ),
            sha256: Sha256Schema,
          })
          .strict(),
        toolchain: z
          .object({ cli: ExactVersionSchema, sdk: ExactVersionSchema, tsx: ExactVersionSchema })
          .strict(),
        workflow: z
          .object({
            path: RepoPathSchema.refine(
              (p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p),
              "must be a workflow file",
            ),
            workflowId: PositiveIntSchema,
            jobName: LabelSchema,
            events: z
              .array(z.enum(REPAIR_WORKFLOW_EVENTS))
              .min(1)
              .max(2)
              .refine((e) => new Set(e).size === e.length, "must not repeat an event")
              .refine((e) => e.includes("pull_request"), "must include pull_request"),
            nodeVersion: ExactVersionSchema,
            npmCiFlags: z.array(NpmCiFlagSchema).max(8),
          })
          .strict(),
      })
      .strict()
      .refine(
        (r) => new Set(r.sourceRoots).size === r.sourceRoots.length,
        "sourceRoots must not repeat",
      ),
    /** The supplied failing case: its id, and the digest of the stored case file. */
    originalAssertion: z
      .object({
        caseId: IdSchema,
        casesSha256: Sha256Schema,
      })
      .strict(),
    /**
     * The reviewed passing baseline pair committed on the target branch, the commit
     * that last changed it, and the starting member's explicit confirmation. The
     * confirming actor and time are the attempt's initiator and creation time.
     */
    reviewedBaseline: z
      .object({
        runPath: RepoPathSchema,
        runSha256: Sha256Schema,
        casesPath: RepoPathSchema,
        casesSha256: Sha256Schema,
        lastChangedCommit: GitShaSchema,
        confirmed: z.literal(true),
      })
      .strict(),
  })
  .strict();
export type RepairAttemptInputV1 = z.infer<typeof RepairAttemptInputV1Schema>;

/** Any supported input version, bounded by serialized size; an unknown version fails closed. */
export const RepairAttemptInputSchema = z
  .unknown()
  .refine((v) => jsonBytes(v) <= REPAIR_LIMITS.inputBytes, {
    message: `input must serialize to at most ${REPAIR_LIMITS.inputBytes} bytes`,
  })
  .pipe(z.discriminatedUnion("version", [RepairAttemptInputV1Schema]));
export type RepairAttemptInput = z.infer<typeof RepairAttemptInputSchema>;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export const CreateRepairAttemptRequestSchema = z
  .unknown()
  .refine((v) => jsonBytes(v) <= REPAIR_LIMITS.createRequestBytes, {
    message: `request must serialize to at most ${REPAIR_LIMITS.createRequestBytes} bytes`,
  })
  .pipe(
    z
      .object({
        idempotencyKey: RepairIdempotencyKeySchema,
        sessionId: IdSchema.nullable(),
        input: RepairAttemptInputSchema,
      })
      .strict(),
  );
export type CreateRepairAttemptRequest = z.infer<typeof CreateRepairAttemptRequestSchema>;

// ---------------------------------------------------------------------------
// Read shapes
// ---------------------------------------------------------------------------

const IsoTimeSchema = z.iso.datetime();

/**
 * One stored evidence object as readers see it. Its storage key is not part of it:
 * only the backend's evidence routes read objects. `kind` is a plain string so a
 * reader older than the writer still reads the row; approval only counts known kinds.
 */
export const RepairReceiptReadSchema = z
  .object({
    kind: z.string().min(1).max(64),
    sha256: Sha256Schema,
    sizeBytes: z.number().int().min(0),
    contentType: z.string().min(1).max(64),
    exitCode: z.number().int().nullable(),
    createTime: IsoTimeSchema,
    expired: z.boolean(),
  })
  .strict();
export type RepairReceiptRead = z.infer<typeof RepairReceiptReadSchema>;

export const RepairApprovalReadinessSchema = z
  .object({
    ready: z.boolean(),
    blockers: z.array(z.string().min(1).max(96)),
  })
  .strict();
export type RepairApprovalReadiness = z.infer<typeof RepairApprovalReadinessSchema>;

/**
 * A verified candidate as readers see it (see `verifiedCandidate`): the pinned
 * base and input, the manifest's digest, the receipts of everything sealed, both
 * verdicts and the seal recomputed from those receipts.
 */
const SealedReceiptSchema = z
  .object({
    sha256: Sha256Schema,
    sizeBytes: z.number().int().min(0),
    exitCode: z.number().int().nullable(),
  })
  .strict();

export const RepairVerifiedCandidateSchema = z
  .object({
    baseSha: z.string().regex(/^[0-9a-f]{40}$/),
    inputSha256: Sha256Schema,
    manifest: z.object({ sha256: Sha256Schema, sizeBytes: z.number().int().min(0) }).strict(),
    receipts: z
      .object(
        Object.fromEntries(REPAIR_SEALED_EVIDENCE.map((k) => [k, SealedReceiptSchema])) as {
          [K in RepairSealedEvidenceKind]: typeof SealedReceiptSchema;
        },
      )
      .strict(),
    verdicts: z.object({ original: z.literal("passed"), healthy: z.literal("passed") }).strict(),
    seal: Sha256Schema,
  })
  .strict();
export type RepairVerifiedCandidate = z.infer<typeof RepairVerifiedCandidateSchema>;

// ---------------------------------------------------------------------------
// Approval and publication
// ---------------------------------------------------------------------------

/**
 * What an approval binds: the verified result's seal, the pinned base, the
 * candidate manifest's digest, the pinned input's digest and the repository it
 * may be published to. Computed from the attempt and its receipts by
 * `repairApprovalBinding`; an approval is valid only while it still equals that.
 */
export const RepairApprovalBindingSchema = z
  .object({
    seal: Sha256Schema,
    baseSha: GitShaSchema,
    manifestSha256: Sha256Schema,
    inputSha256: Sha256Schema,
    repository: RepairAttemptInputV1Schema.shape.repository
      .pick({ installationId: true, repositoryId: true, owner: true, name: true, baseRef: true })
      .strict(),
  })
  .strict();
export type RepairApprovalBinding = z.infer<typeof RepairApprovalBindingSchema>;

/** A member's approval as stored on the attempt (`approval` column). */
export const RepairApprovalSchema = z
  .object({
    version: z.literal(1),
    actorUserId: IdSchema,
    approvedAt: z.iso.datetime(),
    /** The row version the member saw and approved. */
    approvedRowVersion: RowVersionSchema,
    /** The member's own chat the approval came from, or null. */
    sessionId: IdSchema.nullable(),
    binding: RepairApprovalBindingSchema,
  })
  .strict();
export type RepairApproval = z.infer<typeof RepairApprovalSchema>;

/** Steps of a publication that found GitHub already holding what they would write. */
export const REPAIR_PUBLICATION_STEPS = ["tree", "commit", "ref", "pull_request"] as const;

const PullRequestUrlSchema = z
  .string()
  .max(512)
  .regex(/^https:\/\/[A-Za-z0-9.-]+\/[^\s]+$/, "must be an https URL");

/**
 * What publishing wrote to GitHub, as stored on the attempt (`publication`
 * column) after each step: the tree, the commit on the pinned base, the branch
 * owned by the attempt and the pull request. Each step needs the one before it,
 * and the branch and pull request point at the stored commit.
 *
 * `mismatchedPullRequest` is a pull request TraceRoot opened from the attempt's
 * branch that GitHub put on another head (someone pushed to the branch as it was
 * opened): it is recorded before it is closed with its text replaced, and
 * `closed` says whether that finished. It never counts as the publication's pull
 * request.
 */
export const RepairPublicationSchema = z
  .object({
    version: z.literal(1),
    branch: GitRefNameSchema,
    treeSha: GitShaSchema.nullable(),
    commitSha: GitShaSchema.nullable(),
    ref: z
      .object({ name: z.string().min(1).max(300), sha: GitShaSchema })
      .strict()
      .nullable(),
    pullRequest: z
      .object({
        number: PositiveIntSchema,
        url: PullRequestUrlSchema,
        headSha: GitShaSchema,
        baseRef: GitRefNameSchema,
      })
      .strict()
      .nullable(),
    mismatchedPullRequest: z
      .object({
        number: PositiveIntSchema,
        url: PullRequestUrlSchema,
        headSha: GitShaSchema,
        baseRef: GitRefNameSchema,
        closed: z.boolean(),
      })
      .strict()
      .nullable()
      .optional(),
    reconciled: z.array(z.enum(REPAIR_PUBLICATION_STEPS)).max(REPAIR_PUBLICATION_STEPS.length),
    updatedAt: z.iso.datetime(),
  })
  .strict()
  .refine((p) => p.commitSha === null || p.treeSha !== null, "a commit needs its tree")
  .refine(
    (p) => p.ref === null || (p.commitSha !== null && p.ref.sha === p.commitSha),
    "the branch must point at the stored commit",
  )
  .refine(
    (p) => p.pullRequest === null || (p.ref !== null && p.pullRequest.headSha === p.commitSha),
    "the pull request must be on the stored commit",
  );
export type RepairPublication = z.infer<typeof RepairPublicationSchema>;

/** An attempt as the web app and services read it. No lease owner, no storage key. */
export const RepairAttemptReadSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    initiatorUserId: IdSchema,
    sessionId: IdSchema.nullable(),
    /** As stored; a state this build does not know is shown, never acted on. */
    state: z.string().min(1).max(32),
    stateReason: z.string().max(64).nullable(),
    rowVersion: RowVersionSchema,
    leaseLive: z.boolean(),
    leaseExpiresAt: IsoTimeSchema.nullable(),
    inputVersion: z.number().int(),
    /** False for an input version this build cannot read; `input` is then null. */
    inputSupported: z.boolean(),
    input: RepairAttemptInputV1Schema.nullable(),
    inputSha256: Sha256Schema,
    /** When the trace the attempt repairs started; its evidence expires with that trace. */
    sourceTraceStartTime: IsoTimeSchema,
    baselineConfirmedBy: IdSchema,
    baselineConfirmedAt: IsoTimeSchema,
    lastStateChangeAt: IsoTimeSchema,
    evidenceExpiresAt: IsoTimeSchema,
    evidenceExpired: z.boolean(),
    createTime: IsoTimeSchema,
    receipts: z.array(RepairReceiptReadSchema),
    approval: RepairApprovalReadinessSchema,
    /** The verified candidate, or null before `verified`, once blocked or once evidence expired. */
    verification: RepairVerifiedCandidateSchema.nullable(),
    /** The member's approval, or null before one (or when it is unreadable). */
    approvalRecord: RepairApprovalSchema.nullable(),
    /** What publishing wrote to GitHub so far, or null before any write was recorded. */
    publication: RepairPublicationSchema.nullable(),
  })
  .strict();
export type RepairAttemptRead = z.infer<typeof RepairAttemptReadSchema>;

/** The backend's answer to an evidence write (snake_case, as the REST API returns it). */
export const RepairEvidenceWriteResultSchema = z
  .object({
    kind: RepairEvidenceKindSchema,
    sha256: Sha256Schema,
    size_bytes: z.number().int().min(0),
    exit_code: z.number().int().nullable(),
    created: z.boolean(),
  })
  .strict();
export type RepairEvidenceWriteResult = z.infer<typeof RepairEvidenceWriteResultSchema>;

// ---------------------------------------------------------------------------
// Chat link
// ---------------------------------------------------------------------------

/**
 * What a chat message may keep about an attempt: its id, the state it was in, and
 * where to read its current state. Never inputs, evidence or approval authority.
 */
export const RepairAttemptLinkSchema = z
  .object({
    attemptId: IdSchema,
    state: z.string().min(1).max(32),
    statusPath: z
      .string()
      .max(320)
      .regex(/^\/api\/projects\/[A-Za-z0-9._:-]+\/repair-attempts\/[A-Za-z0-9._:-]+$/),
  })
  .strict();
export type RepairAttemptLink = z.infer<typeof RepairAttemptLinkSchema>;

export function repairAttemptStatusPath(projectId: string, attemptId: string): string {
  // Both are `IdSchema` ids, whose characters need no escaping in a path.
  return `/api/projects/${projectId}/repair-attempts/${attemptId}`;
}

/** The attempt's page in the web app, where a member follows and reviews it. */
export function repairAttemptPagePath(projectId: string, attemptId: string): string {
  return `/projects/${projectId}/repairs/${attemptId}`;
}

export function repairAttemptLink(attempt: {
  id: string;
  projectId: string;
  state: string;
}): RepairAttemptLink {
  return RepairAttemptLinkSchema.parse({
    attemptId: attempt.id,
    state: attempt.state,
    statusPath: repairAttemptStatusPath(attempt.projectId, attempt.id),
  });
}
