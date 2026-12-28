/**
 * One verification stage, under the worker's one `verifying` lease: a bounded
 * candidate (create-candidate.ts), then fresh verification of the retained
 * candidate (verify.ts). The candidate gets what is left of the deadline less a
 * reserve for the verification, so a slow controller cannot leave none.
 */
import type { RepairAttemptInputV1, RepairEvidenceRef } from "@traceroot/core/repair-attempts";
import { REPAIR_VERIFY_EVIDENCE, REPAIR_VERIFY_RESERVE_MS } from "@traceroot/core/repair-attempts";
import {
  createRepairCandidate,
  type CandidateAuthority,
  type CreateCandidateDeps,
} from "./create-candidate.js";
import { verifyRepairCandidate, type VerifyDeps } from "./verify.js";

export interface RepairVerificationDeps {
  candidate: CreateCandidateDeps;
  verify: VerifyDeps;
}

export interface RepairVerificationAttempt {
  projectId: string;
  attemptId: string;
  state: string;
  input: RepairAttemptInputV1;
  reproduction: { runSha256: string; casesSha256: string; setupSha256: string | null };
}

export type RepairVerificationEvidence = Record<
  (typeof REPAIR_VERIFY_EVIDENCE)[number],
  RepairEvidenceRef | null
>;

export interface RepairVerificationResult {
  outcome: "verified" | "blocked";
  reason: string | null;
  detail: string;
  seal: string | null;
  evidence: RepairVerificationEvidence;
}

const ref = (r: RepairEvidenceRef | null | undefined) =>
  r ? { sha256: r.sha256, sizeBytes: r.sizeBytes } : null;

export async function runRepairVerification(
  attempt: RepairVerificationAttempt,
  deps: RepairVerificationDeps,
  options: { deadlineMs: number; signal?: AbortSignal; authority: CandidateAuthority },
): Promise<RepairVerificationResult> {
  const deadlineAt = Date.now() + options.deadlineMs;
  const evidence = Object.fromEntries(
    REPAIR_VERIFY_EVIDENCE.map((kind) => [kind, null]),
  ) as RepairVerificationEvidence;

  const candidate = await createRepairCandidate(
    {
      projectId: attempt.projectId,
      attemptId: attempt.attemptId,
      state: attempt.state,
      input: attempt.input,
      reproduction: attempt.reproduction,
    },
    deps.candidate,
    {
      // The route takes no deadline below REPAIR_VERIFY_MIN_DEADLINE_MS, so this
      // leaves the candidate real time.
      deadlineMs: Math.max(1, options.deadlineMs - REPAIR_VERIFY_RESERVE_MS),
      signal: options.signal,
      authority: options.authority,
    },
  );
  evidence.controller_transcript = ref(candidate.evidence.controller_transcript);
  evidence.candidate_manifest = ref(candidate.evidence.candidate_manifest);
  evidence.candidate_diff = ref(candidate.evidence.candidate_diff);
  if (candidate.outcome === "blocked") {
    return {
      outcome: "blocked",
      reason: candidate.reason,
      detail: candidate.detail,
      seal: null,
      evidence,
    };
  }

  const verified = await verifyRepairCandidate(
    {
      projectId: attempt.projectId,
      attemptId: attempt.attemptId,
      state: attempt.state,
      input: attempt.input,
      manifest: candidate.evidence.candidate_manifest,
      reproductionSetupSha256: attempt.reproduction.setupSha256,
    },
    deps.verify,
    {
      deadlineMs: Math.max(1, deadlineAt - Date.now()),
      signal: options.signal,
      authority: options.authority,
    },
  );
  for (const [kind, value] of Object.entries(verified.evidence)) {
    evidence[kind as keyof RepairVerificationEvidence] = ref(value);
  }
  return verified.outcome === "verified"
    ? {
        outcome: "verified",
        reason: null,
        detail: "The candidate is verified",
        seal: verified.seal,
        evidence,
      }
    : {
        outcome: "blocked",
        reason: verified.reason,
        detail: verified.detail,
        seal: null,
        evidence,
      };
}
