/**
 * Repair attempt writes without a database. Who may create an attempt: the transaction
 * client is a stand-in that answers the project, membership, session and signal
 * lookups. And what a recorded cancel does to the lease holder's finishing write.
 * repair-attempts.db.test.ts and repair-cancel.db.test.ts cover the same rules, and
 * the races, on Postgres.
 */
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  createRepairAttempt,
  INTERRUPTIBLE_REPAIR_STATES,
  listExpiredRepairLeases,
  transitionRepairAttempt,
} from "../writes.ts";
import { validCreateRequest, validInput } from "./fixtures.ts";

interface World {
  /** The live project's workspace; null when the project is missing or soft-deleted. */
  workspaceId: string | null;
  role: "VIEWER" | "MEMBER" | "ADMIN" | null;
  sessionOwned: boolean;
  signalOwned: boolean;
}

function fakeDb(world: World) {
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "att_new",
    ...data,
  }));
  const tx = {
    $queryRaw: vi.fn(async () => (world.workspaceId ? [{ workspace_id: world.workspaceId }] : [])),
    workspaceMember: {
      findUnique: vi.fn(async () => (world.role ? { role: world.role } : null)),
    },
    aISession: { findFirst: vi.fn(async () => (world.sessionOwned ? { id: "s1" } : null)) },
    signal: { findFirst: vi.fn(async () => (world.signalOwned ? { id: "sig1" } : null)) },
    repairAttempt: { findUnique: vi.fn(async () => null), create },
  };
  const db = {
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    repairAttempt: tx.repairAttempt,
  } as unknown as PrismaClient;
  return { db, create, tx };
}

const live: World = { workspaceId: "ws-1", role: "MEMBER", sessionOwned: true, signalOwned: true };
const create = (world: World, request: unknown = validCreateRequest()) => {
  const fake = fakeDb(world);
  return {
    fake,
    result: createRepairAttempt(fake.db, {
      projectId: "proj-1",
      initiatorUserId: "u1",
      sourceTraceStartTime: new Date("2026-12-10T00:00:00Z"),
      request,
    }),
  };
};

describe("createRepairAttempt authority", () => {
  it("lets a MEMBER or ADMIN of a live project create", async () => {
    for (const role of ["MEMBER", "ADMIN"] as const) {
      const { fake, result } = create({ ...live, role });
      expect(await result).toMatchObject({ ok: true, created: true });
      expect(fake.create).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses a VIEWER without writing", async () => {
    const { fake, result } = create({ ...live, role: "VIEWER" });
    expect(await result).toEqual({ ok: false, reason: "forbidden" });
    expect(fake.create).not.toHaveBeenCalled();
  });

  it("refuses a non-member without writing", async () => {
    const { fake, result } = create({ ...live, role: null });
    expect(await result).toEqual({ ok: false, reason: "forbidden" });
    expect(fake.create).not.toHaveBeenCalled();
  });

  it("refuses a missing or soft-deleted project, reading it with a share lock", async () => {
    const { fake, result } = create({ ...live, workspaceId: null });
    expect(await result).toEqual({ ok: false, reason: "project_not_found" });
    expect(fake.create).not.toHaveBeenCalled();
    const sql = (fake.tx.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray])[0].join("?");
    expect(sql).toMatch(/delete_time IS NULL/);
    expect(sql).toMatch(/FOR SHARE/);
  });

  it("refuses a session that is not the initiator's own in this project", async () => {
    const { fake, result } = create(
      { ...live, sessionOwned: false },
      validCreateRequest({ sessionId: "s-other" }),
    );
    expect(await result).toEqual({ ok: false, reason: "session_not_found" });
    expect(fake.tx.aISession.findFirst).toHaveBeenCalledWith({
      where: { id: "s-other", projectId: "proj-1", userId: "u1" },
      select: { id: true },
    });
    expect(fake.create).not.toHaveBeenCalled();
  });

  it("refuses a signal of another project", async () => {
    const input = validInput();
    input.source.signalId = "sig-other";
    const { fake, result } = create({ ...live, signalOwned: false }, validCreateRequest({ input }));
    expect(await result).toEqual({ ok: false, reason: "signal_not_found" });
    expect(fake.create).not.toHaveBeenCalled();
  });

  it("refuses an invalid request before any lookup", async () => {
    const { fake, result } = create(live, { ...validCreateRequest(), projectId: "other" });
    expect(await result).toMatchObject({ ok: false, reason: "invalid_request" });
    expect(fake.tx.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("a cancel recorded while a stage runs", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const running = (cancelRequestedAt: Date | null) => ({
    id: "att_1",
    projectId: "proj-1",
    state: "reproducing",
    rowVersion: 1,
    leaseOwner: "worker-a",
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    cancelRequestedAt,
    receipts: [],
    project: { traceTtlDays: null },
  });
  /** Answers the reads in order; the write matches only while no unread cancel is recorded. */
  const finish = async (reads: unknown[], counts: number[], to: "blocked" | "reproduced") => {
    const findFirst = vi.fn();
    for (const row of reads) findFirst.mockResolvedValueOnce(row);
    const updateMany = vi.fn();
    for (const count of counts) updateMany.mockResolvedValueOnce({ count });
    const result = await transitionRepairAttempt(
      { repairAttempt: { findFirst, updateMany } } as unknown as PrismaClient,
      {
        projectId: "proj-1",
        attemptId: "att_1",
        expectedRowVersion: 1,
        to,
        reason: to === "blocked" ? "task_error" : null,
        leaseOwner: "worker-a",
        now,
      },
    );
    return { result, updateMany };
  };

  it("stores a blocked outcome as cancelled, whatever reason the holder gave", async () => {
    const { result, updateMany } = await finish([running(now)], [1], "blocked");
    expect(result).toMatchObject({ ok: true, attempt: { stateReason: "cancelled" } });
    expect(updateMany.mock.calls[0][0].data).toMatchObject({
      state: "blocked",
      stateReason: "cancelled",
    });
  });

  it("stores it as cancelled when the cancel lands between the read and the write", async () => {
    const { result, updateMany } = await finish(
      [running(null), { id: "att_1" }, running(now)],
      [0, 1],
      "blocked",
    );
    expect(updateMany.mock.calls[0][0].where).toMatchObject({ cancelRequestedAt: null });
    expect(result).toMatchObject({ ok: true, attempt: { stateReason: "cancelled" } });
  });

  it("refuses any other outcome, and keeps the holder's reason without a cancel", async () => {
    const refused = await finish([running(null), { id: "att_1" }, running(now)], [0], "reproduced");
    expect(refused.result).toEqual({ ok: false, reason: "cancel_requested" });
    const blocked = await finish([running(null)], [1], "blocked");
    expect(blocked.result).toMatchObject({ ok: true, attempt: { stateReason: "task_error" } });
    const stale = await finish([running(null), null], [0], "blocked");
    expect(stale.result).toEqual({ ok: false, reason: "stale" });
  });

  describe("when the attempt's evidence has expired too", () => {
    // Past its trace's retention, and past 90 days since its last change.
    const expired = {
      ...running(now),
      lastStateChangeAt: new Date(now.getTime() - 91 * 24 * 60 * 60 * 1000),
      sourceTraceStartTime: new Date(now.getTime() - 91 * 24 * 60 * 60 * 1000),
      evidenceExpiredAt: null,
      project: { traceTtlDays: 7 },
    };

    it("decides by the cancel, so the member sees it", async () => {
      const blocked = await finish([expired], [1], "blocked");
      expect(blocked.result).toMatchObject({ ok: true, attempt: { stateReason: "cancelled" } });
      const finished = await finish([expired], [], "reproduced");
      expect(finished.result).toEqual({ ok: false, reason: "cancel_requested" });
      expect(finished.updateMany).not.toHaveBeenCalled();
    });

    it("lets a holder whose lease ran out do neither: the attempt is interrupted", async () => {
      const late = { ...expired, leaseExpiresAt: new Date(now.getTime() - 1) };
      for (const to of ["blocked", "reproduced"] as const) {
        const { result, updateMany } = await finish([late], [], to);
        expect(result).toEqual({ ok: false, reason: "lease_not_held" });
        expect(updateMany).not.toHaveBeenCalled();
      }
    });
  });
});

describe("listExpiredRepairLeases", () => {
  const capture = () => {
    const findMany = vi.fn(async () => []);
    return { db: { repairAttempt: { findMany } } as unknown as PrismaClient, findMany };
  };
  const now = new Date("2026-12-20T00:00:00Z");

  it("filters by state in the query when states are given", async () => {
    const { db, findMany } = capture();
    await listExpiredRepairLeases(db, { now, limit: 200, states: INTERRUPTIBLE_REPAIR_STATES });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          leaseOwner: { not: null },
          leaseExpiresAt: { lte: now },
          state: { in: ["reproducing", "verifying"] },
        },
        orderBy: { leaseExpiresAt: "asc" },
        take: 200,
      }),
    );
  });

  it("lists live projects' attempts only when asked, as the publication dispatch does", async () => {
    const { db, findMany } = capture();
    await listExpiredRepairLeases(db, {
      now,
      limit: 200,
      states: ["publishing"],
      liveProjects: true,
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          leaseOwner: { not: null },
          leaseExpiresAt: { lte: now },
          state: { in: ["publishing"] },
          project: { deleteTime: null },
        },
      }),
    );
  });

  it("lists every leased state without them, for the repair reclaimer", async () => {
    const { db, findMany } = capture();
    await listExpiredRepairLeases(db, { now });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { leaseOwner: { not: null }, leaseExpiresAt: { lte: now } },
      }),
    );
  });
});
