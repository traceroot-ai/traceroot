/**
 * The verification protocol between the worker and the agent service, and the
 * verified-candidate record readers get.
 *
 * The worker claims a `reproduced` attempt into `verifying` and asks the agent to
 * verify it; under that one lease the agent makes one bounded candidate and then
 * verifies it in a fresh sandbox. The agent answers with the outcome, the seal and
 * the retained evidence's digests; the worker judges both verdicts again from the
 * retained bytes and recomputes the seal before it records `verified`.
 */
import { z } from "zod";
import {
  IdSchema,
  RepairReasonCodeSchema,
  RowVersionSchema,
  Sha256Schema,
  type RepairAttemptState,
  type RepairVerifiedCandidate,
} from "./contracts.ts";
import {
  REPAIR_SEALED_EVIDENCE,
  repairVerificationSeal,
  type RepairSealedEvidenceKind,
  type SealedReceipt,
} from "./gate.ts";
import { REPAIR_AGENT_PROTOCOL } from "./reproduction.ts";

export const REPAIR_VERIFY_OPERATION = "verify";

/** The longest one verification may run: the candidate's controller, two sandboxes and two harness runs. */
export const REPAIR_VERIFY_MAX_DEADLINE_MS = 50 * 60 * 1000;
/** Time the agent keeps back from the candidate for the fresh verifier's sandbox and its two runs. */
export const REPAIR_VERIFY_RESERVE_MS = 15 * 60 * 1000;
/**
 * The shortest verification deadline the worker sends and the agent takes: the
 * reserve plus ten minutes for the candidate to prepare its sandbox and edit.
 */
export const REPAIR_VERIFY_MIN_DEADLINE_MS = REPAIR_VERIFY_RESERVE_MS + 10 * 60 * 1000;

const LeaseOwnerSchema = z.string().min(1).max(128);
const DetailSchema = z.string().max(2000);
const EvidenceRefSchema = z
  .object({ sha256: Sha256Schema, sizeBytes: z.number().int().min(0) })
  .strict();

export const RepairVerifyRequestSchema = z
  .object({
    protocol: z.literal(REPAIR_AGENT_PROTOCOL),
    leaseOwner: LeaseOwnerSchema,
    rowVersion: RowVersionSchema,
    deadlineMs: z
      .number()
      .int()
      .min(REPAIR_VERIFY_MIN_DEADLINE_MS)
      .max(REPAIR_VERIFY_MAX_DEADLINE_MS),
  })
  .strict();
export type RepairVerifyRequest = z.infer<typeof RepairVerifyRequestSchema>;

/** Evidence a verification answer names, each null when it was not retained. */
export const REPAIR_VERIFY_EVIDENCE = [
  "controller_transcript",
  "candidate_diff",
  ...REPAIR_SEALED_EVIDENCE,
] as const;

export const RepairVerifyAnswerSchema = z
  .object({
    protocol: z.literal(REPAIR_AGENT_PROTOCOL),
    attemptId: IdSchema,
    projectId: IdSchema,
    leaseOwner: LeaseOwnerSchema,
    rowVersion: RowVersionSchema,
    outcome: z.enum(["verified", "blocked"]),
    reason: RepairReasonCodeSchema.nullable(),
    detail: DetailSchema,
    seal: Sha256Schema.nullable(),
    evidence: z
      .object(
        Object.fromEntries(
          REPAIR_VERIFY_EVIDENCE.map((k) => [k, EvidenceRefSchema.nullable()]),
        ) as {
          [K in (typeof REPAIR_VERIFY_EVIDENCE)[number]]: z.ZodNullable<typeof EvidenceRefSchema>;
        },
      )
      .strict(),
  })
  .strict()
  .refine(
    (a) => (a.outcome === "verified") === (a.seal !== null),
    "a seal comes with verified only",
  );
export type RepairVerifyAnswer = z.infer<typeof RepairVerifyAnswerSchema>;

// ---------------------------------------------------------------------------
// The verified-candidate record
// ---------------------------------------------------------------------------

/** States in which an attempt holds a verified candidate. */
export const VERIFIED_CANDIDATE_STATES = [
  "verified",
  "awaiting_approval",
  "publishing",
  "published",
] as const satisfies readonly RepairAttemptState[];

/**
 * The verified candidate of an attempt, or null: the attempt is in a verified
 * state, and it holds exactly one unexpired receipt of every sealed kind. The
 * seal is recomputed from those receipts on every read, so it always names the
 * evidence the attempt holds now; each kind is written once per attempt, so a
 * different candidate is a different attempt. Expired evidence, a blocked
 * attempt or a state before `verified` reads as no verified candidate.
 */
export function verifiedCandidate(
  attempt: { id: string; state: string; inputSha256: string; baseSha: string | null },
  receipts: readonly {
    kind: string;
    sha256: string;
    sizeBytes: number;
    exitCode: number | null;
    expiredAt: Date | null;
  }[],
  evidenceExpired: boolean,
): RepairVerifiedCandidate | null {
  if (!(VERIFIED_CANDIDATE_STATES as readonly string[]).includes(attempt.state)) return null;
  if (evidenceExpired || !attempt.baseSha) return null;
  const sealed = {} as Record<RepairSealedEvidenceKind, SealedReceipt>;
  for (const kind of REPAIR_SEALED_EVIDENCE) {
    const found = receipts.filter((r) => r.kind === kind);
    if (found.length !== 1 || found[0].expiredAt !== null) return null;
    const { sha256, sizeBytes, exitCode } = found[0];
    sealed[kind] = { sha256, sizeBytes, exitCode };
  }
  const verdicts = { original: "passed", healthy: "passed" } as const;
  return {
    baseSha: attempt.baseSha,
    inputSha256: attempt.inputSha256,
    manifest: {
      sha256: sealed.candidate_manifest.sha256,
      sizeBytes: sealed.candidate_manifest.sizeBytes,
    },
    receipts: sealed,
    verdicts,
    seal: repairVerificationSeal({
      attemptId: attempt.id,
      baseSha: attempt.baseSha,
      inputSha256: attempt.inputSha256,
      receipts: sealed,
      verdicts,
    }),
  };
}
