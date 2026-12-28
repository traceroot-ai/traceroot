/**
 * Approving a verified repair result without a database: the transaction client is
 * a stand-in that answers the project, membership, session and attempt reads and
 * applies the compare-and-set the way Postgres would. repair-approval.db.test.ts
 * covers the same rules, and concurrent approves, on Postgres.
 */
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { APPROVAL_REQUIRED_EVIDENCE, RepairApprovalSchema } from "../contracts.ts";
import {
  approvalBindsCurrent,
  approveRepairAttempt,
  repairApprovalBinding,
  REPAIR_APPROVE_BODY_MAX_BYTES,
} from "../approval.ts";
import { repairInputSha256 } from "../digest.ts";
import { verifiedCandidate } from "../verification.ts";
import { validInput } from "./fixtures.ts";

const NOW = new Date("2026-12-27T12:00:00Z");
const INPUT = validInput();
const INPUT_SHA = repairInputSha256(INPUT);

function receipts(
  overrides: Partial<Record<string, { sha256?: string; expiredAt?: Date | null } | null>> = {},
) {
  const kinds = new Set<string>([...APPROVAL_REQUIRED_EVIDENCE, "verification_output"]);
  return [...kinds].flatMap((kind, i) => {
    const o = overrides[kind];
    if (o === null) return [];
    return [
      {
        id: `r${i}`,
        attemptId: "att_1",
        kind,
        sha256: o?.sha256 ?? String.fromCharCode(97 + (i % 6)).repeat(64),
        sizeBytes: 100 + i,
        contentType: "application/octet-stream",
        objectKey: `k/${kind}`,
        exitCode: kind.endsWith("_output") ? 0 : null,
        createTime: NOW,
        expiredAt: o?.expiredAt ?? null,
      },
    ];
  });
}

interface World {
  project: boolean;
  role: "VIEWER" | "MEMBER" | "ADMIN" | null;
  /** The session the request names belongs to: the actor, another user, or the system. */
  session: "actor" | "other" | "system";
  attempt: Record<string, unknown> | null;
  receipts: ReturnType<typeof receipts>;
  /** Rows the compare-and-set matches (0: something changed after the read). */
  casCount?: number;
}

function attemptRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "att_1",
    projectId: "proj-1",
    initiatorUserId: "u-start",
    idempotencyKey: "k",
    sessionId: null,
    inputVersion: 1,
    input: INPUT,
    inputSha256: INPUT_SHA,
    sourceTraceStartTime: new Date("2026-12-26T00:00:00Z"),
    state: "awaiting_approval",
    stateReason: null,
    rowVersion: 7,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastStateChangeAt: new Date("2026-12-27T11:00:00Z"),
    evidenceExpiredAt: null,
    createTime: new Date("2026-12-26T00:00:00Z"),
    cancelRequestedAt: null,
    cancelRequestedBy: null,
    approvedBy: null,
    approvedAt: null,
    approval: null,
    publication: null,
    ...overrides,
  };
}

function fakeDb(world: World) {
  const updateMany = vi.fn(async () => ({ count: world.casCount ?? 1 }));
  const queries: string[] = [];
  const tx = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      queries.push(sql);
      if (sql.includes("FROM projects")) {
        return world.project ? [{ workspace_id: "ws-1", trace_ttl_days: null }] : [];
      }
      return world.attempt ? [{ id: "att_1" }] : [];
    }),
    workspaceMember: {
      findUnique: vi.fn(async () => (world.role ? { role: world.role } : null)),
    },
    aISession: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string } }) =>
        world.session === "actor" && where.userId === "u-approver" ? { id: "s1" } : null,
      ),
    },
    repairAttempt: {
      findFirst: vi.fn(async () =>
        world.attempt ? { ...world.attempt, receipts: world.receipts } : null,
      ),
      updateMany,
    },
  };
  const db = {
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  } as unknown as PrismaClient;
  return { db, tx, updateMany, queries };
}

const live = (overrides: Partial<World> = {}): World => ({
  project: true,
  role: "MEMBER",
  session: "actor",
  attempt: attemptRow(),
  receipts: receipts(),
  ...overrides,
});

function sealOf(world: World): string {
  const binding = repairApprovalBinding(
    world.attempt as Parameters<typeof repairApprovalBinding>[0],
    world.receipts,
    false,
  );
  if (!binding) throw new Error("no binding");
  return binding.seal;
}

function approve(world: World, request: Record<string, unknown> = {}) {
  const fake = fakeDb(world);
  const body = { rowVersion: 7, seal: sealOf(live()), sessionId: null, ...request };
  return {
    fake,
    result: approveRepairAttempt(fake.db, {
      projectId: "proj-1",
      attemptId: "att_1",
      actorUserId: "u-approver",
      request: body,
      now: NOW,
    }),
  };
}

describe("the approval binding", () => {
  it("binds the seal, base, manifest digest, input digest and repository of a verified result", () => {
    const world = live();
    const binding = repairApprovalBinding(world.attempt as never, world.receipts, false);
    const candidate = verifiedCandidate(
      {
        id: "att_1",
        state: "awaiting_approval",
        inputSha256: INPUT_SHA,
        baseSha: INPUT.repository.baseSha,
      },
      world.receipts,
      false,
    );
    expect(binding).toEqual({
      seal: candidate!.seal,
      baseSha: INPUT.repository.baseSha,
      manifestSha256: candidate!.manifest.sha256,
      inputSha256: INPUT_SHA,
      repository: {
        installationId: 4242,
        repositoryId: 99001,
        owner: "acme",
        name: "support-agent",
        baseRef: "main",
      },
    });
  });

  it("is null without a verified result: another state, expired evidence, a missing seal kind, an unreadable input", () => {
    expect(
      repairApprovalBinding(attemptRow({ state: "reproduced" }) as never, receipts(), false),
    ).toBeNull();
    expect(repairApprovalBinding(attemptRow() as never, receipts(), true)).toBeNull();
    expect(
      repairApprovalBinding(attemptRow() as never, receipts({ gate_output: null }), false),
    ).toBeNull();
    expect(
      repairApprovalBinding(attemptRow({ inputVersion: 2 }) as never, receipts(), false),
    ).toBeNull();
  });

  it("holds only while the stored approval equals the binding exactly", () => {
    const world = live();
    const binding = repairApprovalBinding(world.attempt as never, world.receipts, false)!;
    const approval = {
      version: 1,
      actorUserId: "u-approver",
      approvedAt: NOW.toISOString(),
      approvedRowVersion: 7,
      sessionId: null,
      binding,
    };
    expect(approvalBindsCurrent(approval, binding)).toBe(true);
    // Another candidate (manifest digest) changes the seal and the binding.
    const changed = repairApprovalBinding(
      world.attempt as never,
      receipts({ candidate_manifest: { sha256: "f".repeat(64) } }),
      false,
    );
    expect(approvalBindsCurrent(approval, changed)).toBe(false);
    expect(approvalBindsCurrent(approval, null)).toBe(false);
    expect(approvalBindsCurrent({ ...approval, extra: 1 }, binding)).toBe(false);
    expect(approvalBindsCurrent(null, binding)).toBe(false);
    expect(
      approvalBindsCurrent(
        { ...approval, binding: { ...binding, repository: { ...binding.repository, name: "x" } } },
        binding,
      ),
    ).toBe(false);
  });
});

describe("approving an attempt", () => {
  it("records the actor and the exact result, and increments the row version", async () => {
    const { fake, result } = approve(live(), { sessionId: "s1" });
    const outcome = await result;
    expect(outcome).toMatchObject({ ok: true, rowVersion: 8 });
    if (!outcome.ok) throw new Error("not approved");
    expect(RepairApprovalSchema.parse(outcome.approval)).toEqual({
      version: 1,
      actorUserId: "u-approver",
      approvedAt: NOW.toISOString(),
      approvedRowVersion: 7,
      sessionId: "s1",
      binding: repairApprovalBinding(live().attempt as never, live().receipts, false),
    });
    expect(fake.updateMany).toHaveBeenCalledWith({
      where: {
        id: "att_1",
        projectId: "proj-1",
        rowVersion: 7,
        state: "awaiting_approval",
        approvedAt: null,
      },
      data: {
        approvedBy: "u-approver",
        approvedAt: NOW,
        approval: outcome.approval,
        rowVersion: { increment: 1 },
      },
    });
    // The project is locked for share and the attempt for update, in that order.
    expect(fake.queries[0]).toContain("FOR SHARE");
    expect(fake.queries[1]).toContain("FOR UPDATE");
  });

  it.each([
    ["a viewer", { role: "VIEWER" as const }, "forbidden"],
    ["someone outside the workspace", { role: null }, "forbidden"],
    ["a missing or soft-deleted project", { project: false }, "not_found"],
    ["another project's attempt", { attempt: null }, "not_found"],
  ])("refuses %s without writing", async (_name, world, reason) => {
    const { fake, result } = approve(live(world));
    expect(await result).toEqual({ ok: false, reason });
    expect(fake.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a system session", "system"],
    ["another member's session", "other"],
  ] as const)("refuses an approval from %s", async (_name, session) => {
    const { fake, result } = approve(live({ session }), { sessionId: "s1" });
    expect(await result).toEqual({ ok: false, reason: "session_not_found" });
    expect(fake.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a second approval, whatever row version or seal it sends (a double click)", async () => {
    const approved = live({
      attempt: attemptRow({ approvedAt: NOW, approvedBy: "u-other", rowVersion: 8 }),
    });
    for (const rowVersion of [7, 8]) {
      const { fake, result } = approve(approved, { rowVersion });
      expect(await result).toEqual({ ok: false, reason: "already_approved" });
      expect(fake.updateMany).not.toHaveBeenCalled();
    }
  });

  it("refuses a stale tab: the row version changed since the page was read", async () => {
    const { fake, result } = approve(live(), { rowVersion: 6 });
    expect(await result).toEqual({ ok: false, reason: "stale" });
    expect(fake.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a concurrent approve that lost the compare-and-set", async () => {
    const { result } = approve(live({ casCount: 0 }));
    expect(await result).toEqual({ ok: false, reason: "stale" });
  });

  it("refuses a changed proof: the seal the page showed is not the attempt's", async () => {
    const { fake, result } = approve(live(), { seal: "0".repeat(64) });
    expect(await result).toEqual({ ok: false, reason: "proof_changed" });
    expect(fake.updateMany).not.toHaveBeenCalled();
    // Another candidate's receipts give another seal than the page's.
    const other = approve(live({ receipts: receipts({ gate_run: { sha256: "9".repeat(64) } }) }));
    expect(await other.result).toEqual({ ok: false, reason: "proof_changed" });
  });

  it.each(["verified", "publishing", "published", "blocked", "expired"])(
    "refuses an attempt that is %s",
    async (state) => {
      const { result } = approve(live({ attempt: attemptRow({ state }) }));
      expect(await result).toEqual({ ok: false, reason: "not_awaiting_approval" });
    },
  );

  it("refuses missing or expired evidence with the readiness blockers", async () => {
    const missing = approve(live({ receipts: receipts({ gate_output: null }) }));
    expect(await missing.result).toEqual({
      ok: false,
      reason: "not_ready",
      blockers: ["missing_evidence:gate_output"],
    });
    const swept = approve(live({ attempt: attemptRow({ evidenceExpiredAt: NOW }) }));
    expect(await swept.result).toMatchObject({
      ok: false,
      reason: "not_ready",
      blockers: expect.arrayContaining(["evidence_expired"]),
    });
    const old = approve(
      live({ attempt: attemptRow({ lastStateChangeAt: new Date("2026-09-01T00:00:00Z") }) }),
    );
    expect(await old.result).toMatchObject({ reason: "not_ready" });
  });

  it("refuses an unknown field, a missing seal and an oversized body before any read", async () => {
    for (const request of [
      { rowVersion: 7, seal: "a".repeat(64), sessionId: null, extra: true },
      { rowVersion: 7, sessionId: null },
      { rowVersion: -1, seal: "a".repeat(64), sessionId: null },
      { rowVersion: 7, seal: "a".repeat(64), sessionId: "x".repeat(REPAIR_APPROVE_BODY_MAX_BYTES) },
    ]) {
      const fake = fakeDb(live());
      const result = await approveRepairAttempt(fake.db, {
        projectId: "proj-1",
        attemptId: "att_1",
        actorUserId: "u-approver",
        request,
        now: NOW,
      });
      expect(result).toMatchObject({ ok: false, reason: "invalid_request" });
      expect(fake.tx.$queryRaw).not.toHaveBeenCalled();
    }
  });
});
