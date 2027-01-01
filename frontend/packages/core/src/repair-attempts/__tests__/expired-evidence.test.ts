/**
 * An idle attempt whose evidence has expired can only end. The retention sweep picks
 * such attempts and then deletes their objects, so nothing may restart their clock in
 * between. Without a database: the client is a stand-in holding one attempt.
 */
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { claimRepairAttemptLease, transitionRepairAttempt } from "../writes.ts";

const NOW = new Date("2026-12-10T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

function holding(state: string, changedDaysAgo: number, traceTtlDays: number | null = null) {
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const row = {
    id: "att_1",
    projectId: "proj-1",
    state,
    rowVersion: 2,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastStateChangeAt: daysAgo(changedDaysAgo),
    sourceTraceStartTime: daysAgo(changedDaysAgo),
    evidenceExpiredAt: null,
    receipts: [],
    project: { traceTtlDays },
  };
  const db = { repairAttempt: { findFirst: async () => row, updateMany } };
  return { db: db as unknown as PrismaClient, updateMany };
}

const at = { projectId: "proj-1", attemptId: "att_1", expectedRowVersion: 2, now: NOW };
const lease = { ...at, owner: "worker-a", ttlMs: 60_000 };
const EXPIRED = { ok: false, reason: "not_ready", blockers: ["evidence_expired"] };

describe("an attempt whose evidence has expired", () => {
  it.each([
    ["pending", "reproducing", 90, null],
    ["reproduced", "verifying", 90, null],
    ["reproduced", "verifying", 8, 7],
  ] as const)("refuses the claim %s to %s", async (state, to, days, ttl) => {
    const { db, updateMany } = holding(state, days, ttl);
    expect(await claimRepairAttemptLease(db, { ...lease, to })).toEqual(EXPIRED);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses to wait for approval", async () => {
    const { db, updateMany } = holding("verified", 90);
    expect(await transitionRepairAttempt(db, { ...at, to: "awaiting_approval" })).toEqual(EXPIRED);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("can still be blocked, and the day before can still be claimed", async () => {
    const old = holding("reproduced", 90);
    expect(await transitionRepairAttempt(old.db, { ...at, to: "blocked" })).toMatchObject({
      ok: true,
    });
    const young = holding("reproduced", 89);
    expect(await claimRepairAttemptLease(young.db, { ...lease, to: "verifying" })).toMatchObject({
      ok: true,
    });
  });
});
