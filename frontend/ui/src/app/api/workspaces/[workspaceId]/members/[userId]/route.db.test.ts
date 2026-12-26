import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import type { PrismaClient } from "@prisma/client";

// Opt in with a throwaway, migrated PostgreSQL database. Auth is a fixture.
const databaseUrl = process.env.WORKSPACE_SEATS_TEST_DATABASE_URL;
const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));

vi.mock("@traceroot/core", async (load) => {
  const actual = await load<typeof import("@traceroot/core")>();
  const url = new URL(
    process.env.WORKSPACE_SEATS_TEST_DATABASE_URL ?? "postgresql://unused/unused",
  );
  url.searchParams.set("connection_limit", "10");
  state.db = new actual.PrismaClient({ datasourceUrl: url.toString() });
  return { ...actual, prisma: state.db };
});
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
const requireAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth,
  requireWorkspaceMembership: async (userId: string, workspaceId: string) => {
    const member = await state.db.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    });
    return member?.role === "ADMIN"
      ? { membership: member }
      : { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  },
  errorResponse: (error: string, status: number) => NextResponse.json({ error }, { status }),
  successResponse: (data: unknown) => NextResponse.json(data),
}));

import { DELETE, PUT } from "./route";

describe.skipIf(!databaseUrl)("last workspace admin on PostgreSQL", () => {
  let workspaceId: string;
  let alice: string;
  let bob: string;

  beforeEach(async () => {
    const suffix = crypto.randomUUID();
    workspaceId = `admin-workspace-${suffix}`;
    alice = `admin-alice-${suffix}`;
    bob = `admin-bob-${suffix}`;
    await state.db.user.createMany({
      data: [alice, bob].map((id) => ({ id, email: `${id}@example.test`, name: id })),
    });
    await state.db.workspace.create({
      data: {
        id: workspaceId,
        name: "Admin test",
        members: {
          create: [alice, bob].map((userId) => ({
            id: crypto.randomUUID(),
            userId,
            role: "ADMIN" as const,
          })),
        },
      },
    });
  });
  afterEach(async () => {
    await state.db.workspace.deleteMany({ where: { id: workspaceId } });
    await state.db.user.deleteMany({ where: { id: { in: [alice, bob] } } });
  });
  afterAll(() => state.db.$disconnect());

  const call = (method: "PUT" | "DELETE", caller: string, target: string) => {
    requireAuth.mockResolvedValueOnce({ user: { id: caller } });
    const request = new NextRequest(`http://localhost/api/workspaces/${workspaceId}/members/x`, {
      method,
      body: method === "PUT" ? JSON.stringify({ role: "VIEWER" }) : undefined,
    });
    const context = { params: Promise.resolve({ workspaceId, userId: target }) };
    return method === "PUT" ? PUT(request, context) : DELETE(request, context);
  };
  const adminCount = () =>
    state.db.workspaceMember.count({ where: { workspaceId, role: "ADMIN" } });

  // Holds the member rows until both requests wait on a lock, so neither can finish first.
  const race = async (start: () => Promise<Response>[]) => {
    let requests = Promise.resolve([] as Response[]);
    try {
      await state.db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM workspace_members WHERE workspace_id = ${workspaceId} FOR UPDATE`;
          requests = Promise.all(start());
          await vi.waitFor(
            async () => {
              const [result] = await state.db.$queryRaw<{ waiting: number }[]>`
                SELECT COUNT(*)::int AS waiting FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'
              `;
              expect(result.waiting).toBeGreaterThanOrEqual(2);
            },
            { interval: 10, timeout: 3000 },
          );
        },
        { timeout: 10_000 },
      );
    } finally {
      await requests;
    }
    return (await requests).map((response) => response.status).sort();
  };

  it.each(["PUT", "DELETE"] as const)(
    "keeps an admin when two admins %s each other at once",
    async (method) => {
      const statuses = await race(() => [call(method, alice, bob), call(method, bob, alice)]);
      expect(await adminCount()).toBe(1);
      expect(statuses).toEqual([200, 403]);
    },
  );

  it.each(["PUT", "DELETE"] as const)(
    "keeps an admin when two admins %s themselves at once",
    async (method) => {
      const statuses = await race(() => [call(method, alice, alice), call(method, bob, bob)]);
      expect(await adminCount()).toBe(1);
      expect(statuses).toEqual([200, 400]);
    },
  );
});
