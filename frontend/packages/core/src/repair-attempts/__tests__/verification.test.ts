import { describe, expect, it } from "vitest";
import { RepairAttemptReadSchema } from "../contracts.ts";
import { REPAIR_SEALED_EVIDENCE, repairVerificationSeal } from "../gate.ts";
import {
  REPAIR_VERIFY_EVIDENCE,
  REPAIR_VERIFY_MAX_DEADLINE_MS,
  REPAIR_VERIFY_MIN_DEADLINE_MS,
  REPAIR_VERIFY_RESERVE_MS,
  RepairVerifyAnswerSchema,
  RepairVerifyRequestSchema,
  verifiedCandidate,
  VERIFIED_CANDIDATE_STATES,
} from "../verification.ts";

const BASE = "a".repeat(40);
const INPUT = "b".repeat(64);
const attempt = (state: string) => ({ id: "att_1", state, inputSha256: INPUT, baseSha: BASE });
const receipts = REPAIR_SEALED_EVIDENCE.map((kind, i) => ({
  kind,
  sha256: String(i + 1)
    .repeat(64)
    .slice(0, 64),
  sizeBytes: 10 + i,
  exitCode: kind.endsWith("_output") ? 0 : null,
  expiredAt: null as Date | null,
}));

describe("the verified-candidate record", () => {
  it.each([...VERIFIED_CANDIDATE_STATES])("is read in %s, with the seal recomputed", (state) => {
    const record = verifiedCandidate(attempt(state), receipts, false);
    expect(record).not.toBeNull();
    expect(record!.manifest).toEqual({
      sha256: receipts[0].sha256,
      sizeBytes: receipts[0].sizeBytes,
    });
    expect(record!.seal).toBe(
      repairVerificationSeal({
        attemptId: "att_1",
        baseSha: BASE,
        inputSha256: INPUT,
        receipts: record!.receipts,
        verdicts: { original: "passed", healthy: "passed" },
      }),
    );
  });

  it.each([
    "pending",
    "reproducing",
    "reproduced",
    "verifying",
    "blocked",
    "interrupted",
    "expired",
  ])("is null in %s", (state) => {
    expect(verifiedCandidate(attempt(state), receipts, false)).toBeNull();
  });

  it("is null once the evidence expired, a sealed receipt is gone or expired, or one is doubled", () => {
    expect(verifiedCandidate(attempt("verified"), receipts, true)).toBeNull();
    expect(verifiedCandidate(attempt("verified"), receipts.slice(1), false)).toBeNull();
    const expired = receipts.map((r, i) => (i === 3 ? { ...r, expiredAt: new Date() } : r));
    expect(verifiedCandidate(attempt("verified"), expired, false)).toBeNull();
    expect(verifiedCandidate(attempt("verified"), [...receipts, receipts[2]], false)).toBeNull();
    expect(
      verifiedCandidate({ ...attempt("verified"), baseSha: null }, receipts, false),
    ).toBeNull();
  });

  it("is part of the attempt read shape", () => {
    expect(RepairAttemptReadSchema.shape.verification.safeParse(null).success).toBe(true);
    const record = verifiedCandidate(attempt("verified"), receipts, false);
    expect(RepairAttemptReadSchema.shape.verification.safeParse(record).success).toBe(true);
  });
});

describe("the verification answer", () => {
  const answer = (overrides: Record<string, unknown> = {}) => ({
    protocol: 1,
    attemptId: "att_1",
    projectId: "proj_1",
    leaseOwner: "worker:1",
    rowVersion: 3,
    outcome: "verified",
    reason: null,
    detail: "ok",
    seal: "c".repeat(64),
    evidence: Object.fromEntries(
      REPAIR_VERIFY_EVIDENCE.map((k) => [k, { sha256: "d".repeat(64), sizeBytes: 1 }]),
    ),
    ...overrides,
  });

  it("takes a verified answer with its seal, and a blocked one without", () => {
    expect(RepairVerifyAnswerSchema.safeParse(answer()).success).toBe(true);
    expect(
      RepairVerifyAnswerSchema.safeParse(
        answer({ outcome: "blocked", reason: "gate_regressed", seal: null }),
      ).success,
    ).toBe(true);
  });

  it("refuses a verified answer with no seal, a blocked one with a seal, and unknown fields", () => {
    expect(RepairVerifyAnswerSchema.safeParse(answer({ seal: null })).success).toBe(false);
    expect(
      RepairVerifyAnswerSchema.safeParse(answer({ outcome: "blocked", reason: "x" })).success,
    ).toBe(false);
    expect(RepairVerifyAnswerSchema.safeParse(answer({ extra: 1 })).success).toBe(false);
    expect(RepairVerifyAnswerSchema.safeParse(answer({ outcome: "passed" })).success).toBe(false);
  });
});

describe("the verification deadline", () => {
  const accepted = (deadlineMs: number) =>
    RepairVerifyRequestSchema.safeParse({
      protocol: 1,
      leaseOwner: "worker:a",
      rowVersion: 1,
      deadlineMs,
    }).success;

  it("leaves the candidate at least ten minutes after the verifier's reserve, at its shortest", () => {
    expect(REPAIR_VERIFY_MIN_DEADLINE_MS - REPAIR_VERIFY_RESERVE_MS).toBeGreaterThanOrEqual(
      10 * 60_000,
    );
    expect(REPAIR_VERIFY_MIN_DEADLINE_MS).toBeLessThan(REPAIR_VERIFY_MAX_DEADLINE_MS);
  });

  it("is taken from the shortest to the longest, and refused outside them", () => {
    expect(accepted(REPAIR_VERIFY_RESERVE_MS)).toBe(false);
    expect(accepted(REPAIR_VERIFY_MIN_DEADLINE_MS - 1)).toBe(false);
    expect(accepted(REPAIR_VERIFY_MIN_DEADLINE_MS)).toBe(true);
    expect(accepted(REPAIR_VERIFY_MAX_DEADLINE_MS)).toBe(true);
    expect(accepted(REPAIR_VERIFY_MAX_DEADLINE_MS + 1)).toBe(false);
  });
});
