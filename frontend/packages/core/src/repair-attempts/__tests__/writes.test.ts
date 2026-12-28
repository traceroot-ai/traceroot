/**
 * Who may create a repair attempt, without a database: the transaction client is a
 * stand-in that answers the project, membership, session and signal lookups.
 * repair-attempts.db.test.ts covers the same rules, and the races, on Postgres.
 */
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { createRepairAttempt } from "../writes.ts";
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
