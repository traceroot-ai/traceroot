/**
 * The publication record and protocol, and the two state rules publishing adds:
 * the publishing claim needs an approval that binds the attempt's current result,
 * and `published` needs a stored pull request. Without a database; the attempt
 * store is a stand-in that answers one read and counts the compare-and-set.
 */
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { APPROVAL_REQUIRED_EVIDENCE, RepairPublicationSchema } from "../contracts.ts";
import { repairApprovalBinding } from "../approval.ts";
import { repairInputSha256 } from "../digest.ts";
import {
  recordRepairPublication,
  RepairPublishAnswerSchema,
  RepairPublishRequestSchema,
  repairPublicationBranch,
  REPAIR_PUBLISH_MAX_DEADLINE_MS,
} from "../publication.ts";
import { REPAIR_AGENT_PROTOCOL } from "../reproduction.ts";
import { claimRepairAttemptLease, transitionRepairAttempt } from "../writes.ts";
import { validInput } from "./fixtures.ts";

const NOW = new Date("2026-12-27T12:00:00Z");
const TREE = "1".repeat(40);
const COMMIT = "2".repeat(40);
const INPUT = validInput();

function publication(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    branch: repairPublicationBranch("att_1"),
    treeSha: TREE,
    commitSha: COMMIT,
    ref: { name: "refs/heads/traceroot/repair/att_1", sha: COMMIT },
    pullRequest: {
      number: 12,
      url: "https://github.com/acme/support-agent/pull/12",
      headSha: COMMIT,
      baseRef: "main",
    },
    reconciled: [],
    updatedAt: NOW.toISOString(),
    ...overrides,
  };
}

describe("the publication record", () => {
  it("accepts each step in order and refuses a step without the one before it", () => {
    expect(RepairPublicationSchema.safeParse(publication()).success).toBe(true);
    const none = publication({ treeSha: null, commitSha: null, ref: null, pullRequest: null });
    expect(RepairPublicationSchema.safeParse(none).success).toBe(true);
    expect(
      RepairPublicationSchema.safeParse(publication({ ref: null, pullRequest: null })).success,
    ).toBe(true);
    // A commit without its tree, a branch on another commit, a pull request on another head.
    expect(
      RepairPublicationSchema.safeParse(
        publication({ treeSha: null, ref: null, pullRequest: null }),
      ).success,
    ).toBe(false);
    expect(
      RepairPublicationSchema.safeParse(
        publication({ ref: { name: "refs/heads/x", sha: TREE }, pullRequest: null }),
      ).success,
    ).toBe(false);
    expect(
      RepairPublicationSchema.safeParse(
        publication({
          pullRequest: { ...publication().pullRequest, headSha: TREE },
        }),
      ).success,
    ).toBe(false);
    expect(RepairPublicationSchema.safeParse(publication({ ref: null })).success).toBe(false);
    expect(RepairPublicationSchema.safeParse({ ...publication(), token: "ghs_x" }).success).toBe(
      false,
    );
  });

  it("keeps a pull request GitHub put on another head apart from the publication's own", () => {
    const mismatched = {
      number: 13,
      url: "https://github.com/acme/support-agent/pull/13",
      headSha: TREE,
      baseRef: "main",
      closed: false,
    };
    const blocked = publication({ pullRequest: null, mismatchedPullRequest: mismatched });
    expect(RepairPublicationSchema.safeParse(blocked).success).toBe(true);
    expect(
      RepairPublicationSchema.safeParse(publication({ mismatchedPullRequest: null })).success,
    ).toBe(true);
    const { closed: _closed, ...unclosed } = mismatched;
    expect(
      RepairPublicationSchema.safeParse(publication({ mismatchedPullRequest: unclosed })).success,
    ).toBe(false);
    // A blocked answer carries it; it never stands for the pull request a published answer names.
    const answer = (outcome: string, reason: string | null) =>
      RepairPublishAnswerSchema.safeParse({
        protocol: REPAIR_AGENT_PROTOCOL,
        attemptId: "att_1",
        projectId: "proj_1",
        leaseOwner: "worker:1",
        rowVersion: 4,
        outcome,
        reason,
        detail: "",
        publication: blocked,
      }).success;
    expect(answer("blocked", "pull_request_mismatch")).toBe(true);
    expect(answer("published", null)).toBe(false);
  });

  it("names a branch owned by the attempt", () => {
    expect(repairPublicationBranch("att_1")).toBe("traceroot/repair/att_1");
  });

  it("is written only by the live lease holder at its claimed row version, without bumping it", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const db = { repairAttempt: { updateMany } } as unknown as PrismaClient;
    const params = {
      projectId: "proj-1",
      attemptId: "att_1",
      leaseOwner: "worker:a",
      rowVersion: 9,
      publication: RepairPublicationSchema.parse(publication()),
      now: NOW,
    };
    expect(await recordRepairPublication(db, params)).toEqual({ ok: true });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "att_1",
        projectId: "proj-1",
        state: "publishing",
        rowVersion: 9,
        leaseOwner: "worker:a",
        leaseExpiresAt: { gt: NOW },
        project: { deleteTime: null },
      },
      data: { publication: params.publication },
    });
    updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await recordRepairPublication(db, params)).toEqual({ ok: false });
    updateMany.mockClear();
    expect(
      await recordRepairPublication(db, {
        ...params,
        publication: { ...params.publication, commitSha: "nope" } as never,
      }),
    ).toEqual({ ok: false });
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("the publish protocol", () => {
  const answer = (overrides: Record<string, unknown> = {}) => ({
    protocol: REPAIR_AGENT_PROTOCOL,
    attemptId: "att_1",
    projectId: "proj-1",
    leaseOwner: "worker:a",
    rowVersion: 9,
    outcome: "published",
    reason: null,
    detail: "",
    publication: publication(),
    ...overrides,
  });

  it("names the pull request in a published answer", () => {
    expect(RepairPublishAnswerSchema.safeParse(answer()).success).toBe(true);
    expect(
      RepairPublishAnswerSchema.safeParse(
        answer({ publication: publication({ pullRequest: null }) }),
      ).success,
    ).toBe(false);
    expect(RepairPublishAnswerSchema.safeParse(answer({ publication: null })).success).toBe(false);
    expect(
      RepairPublishAnswerSchema.safeParse(
        answer({ outcome: "blocked", reason: "branch_mismatch", publication: null }),
      ).success,
    ).toBe(true);
    expect(RepairPublishAnswerSchema.safeParse(answer({ outcome: "merged" })).success).toBe(false);
  });

  it("caps the deadline and knows two modes", () => {
    const request = {
      protocol: REPAIR_AGENT_PROTOCOL,
      leaseOwner: "worker:a",
      rowVersion: 9,
      deadlineMs: REPAIR_PUBLISH_MAX_DEADLINE_MS,
      mode: "reconcile",
    };
    expect(RepairPublishRequestSchema.safeParse(request).success).toBe(true);
    expect(
      RepairPublishRequestSchema.safeParse({
        ...request,
        deadlineMs: REPAIR_PUBLISH_MAX_DEADLINE_MS + 1,
      }).success,
    ).toBe(false);
    expect(RepairPublishRequestSchema.safeParse({ ...request, mode: "force" }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The state rules
// ---------------------------------------------------------------------------

function receipts() {
  const kinds = new Set<string>([...APPROVAL_REQUIRED_EVIDENCE]);
  return [...kinds].map((kind, i) => ({
    kind,
    sha256: String.fromCharCode(97 + (i % 6)).repeat(64),
    sizeBytes: 10 + i,
    exitCode: kind.endsWith("_output") ? 0 : null,
    expiredAt: null,
  }));
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "att_1",
    projectId: "proj-1",
    state: "awaiting_approval",
    stateReason: null,
    rowVersion: 8,
    leaseOwner: null,
    leaseExpiresAt: null,
    input: INPUT,
    inputVersion: 1,
    inputSha256: repairInputSha256(INPUT),
    lastStateChangeAt: NOW,
    sourceTraceStartTime: NOW,
    evidenceExpiredAt: null,
    cancelRequestedAt: null,
    approvedAt: null as Date | null,
    approval: null as unknown,
    publication: null as unknown,
    receipts: receipts(),
    project: { traceTtlDays: null },
    ...overrides,
  };
}

function approvalOf(current: ReturnType<typeof row>) {
  return {
    version: 1,
    actorUserId: "u-approver",
    approvedAt: NOW.toISOString(),
    approvedRowVersion: 7,
    sessionId: null,
    binding: repairApprovalBinding(current, current.receipts, false),
  };
}

function storeOf(current: ReturnType<typeof row>) {
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const db = {
    $transaction: vi.fn(),
    repairAttempt: { findFirst: vi.fn(async () => current), updateMany },
  } as unknown as PrismaClient;
  return { db, updateMany };
}

const claim = (db: PrismaClient) =>
  claimRepairAttemptLease(db, {
    projectId: "proj-1",
    attemptId: "att_1",
    expectedRowVersion: 8,
    to: "publishing",
    owner: "worker:a",
    ttlMs: 60_000,
    now: NOW,
  });

describe("claiming publishing", () => {
  it("needs a member's approval", async () => {
    const { db, updateMany } = storeOf(row());
    expect(await claim(db)).toEqual({ ok: false, reason: "not_ready", blockers: ["not_approved"] });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("needs the approval to bind the result the attempt holds now", async () => {
    const current = row({ approvedAt: NOW });
    const approval = approvalOf(current);
    const stale = { ...approval, binding: { ...approval.binding!, seal: "0".repeat(64) } };
    const { db, updateMany } = storeOf({ ...current, approval: stale });
    expect(await claim(db)).toEqual({
      ok: false,
      reason: "not_ready",
      blockers: ["approval_stale"],
    });
    const unreadable = storeOf({ ...current, approval: { version: 2 } });
    expect(await claim(unreadable.db)).toMatchObject({ blockers: ["approval_stale"] });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("claims with a binding approval", async () => {
    const current = row({ approvedAt: NOW });
    const { db, updateMany } = storeOf({ ...current, approval: approvalOf(current) });
    expect(await claim(db)).toMatchObject({ ok: true, attempt: { state: "publishing" } });
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it("checks evidence readiness before the approval", async () => {
    const current = row({ approvedAt: NOW, evidenceExpiredAt: NOW });
    const { db } = storeOf({ ...current, approval: approvalOf(row()) });
    expect(await claim(db)).toMatchObject({
      reason: "not_ready",
      blockers: expect.arrayContaining(["evidence_expired"]),
    });
  });
});

describe("recording published", () => {
  const publishing = (stored: unknown) =>
    row({
      state: "publishing",
      rowVersion: 9,
      leaseOwner: "worker:a",
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      publication: stored,
    });
  const finish = (db: PrismaClient) =>
    transitionRepairAttempt(db, {
      projectId: "proj-1",
      attemptId: "att_1",
      expectedRowVersion: 9,
      to: "published",
      leaseOwner: "worker:a",
      now: NOW,
    });

  it("needs a stored pull request", async () => {
    for (const stored of [null, publication({ pullRequest: null }), { version: 1 }]) {
      const { db, updateMany } = storeOf(publishing(stored));
      expect(await finish(db)).toEqual({
        ok: false,
        reason: "not_ready",
        blockers: ["publication_incomplete"],
      });
      expect(updateMany).not.toHaveBeenCalled();
    }
  });

  it("is recorded once the pull request is stored, and blocked needs nothing", async () => {
    const { db } = storeOf(publishing(publication()));
    expect(await finish(db)).toMatchObject({ ok: true, attempt: { state: "published" } });
    const partial = storeOf(publishing(publication({ pullRequest: null })));
    expect(
      await transitionRepairAttempt(partial.db, {
        projectId: "proj-1",
        attemptId: "att_1",
        expectedRowVersion: 9,
        to: "blocked",
        reason: "pull_request_refused",
        leaseOwner: "worker:a",
        now: NOW,
      }),
    ).toMatchObject({ ok: true, attempt: { state: "blocked" } });
  });
});
