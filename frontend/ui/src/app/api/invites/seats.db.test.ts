import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import type { PrismaClient } from "@prisma/client";

// Opt in with a throwaway, migrated PostgreSQL database. Auth and mail are fixtures.
const databaseUrl = process.env.WORKSPACE_SEATS_TEST_DATABASE_URL;
const state = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  user: { id: "", email: "", name: "Test" },
}));
vi.mock("@traceroot/core", async (load) => {
  const actual = await load<typeof import("@traceroot/core")>();
  const url = new URL(
    process.env.WORKSPACE_SEATS_TEST_DATABASE_URL ?? "postgresql://unused/unused",
  );
  // The held transaction, five requests, and polling each need a connection.
  url.searchParams.set("connection_limit", "10");
  state.db = new actual.PrismaClient({ datasourceUrl: url.toString() });
  return { ...actual, prisma: state.db };
});
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ user: { ...state.user } }),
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
vi.mock("@/lib/email", () => ({ sendInviteEmail: vi.fn() }));
vi.mock("@/lib/signup/membership-webhook", () => ({ notifyWorkspaceMember: vi.fn() }));

import { POST as createInvite } from "../workspaces/[workspaceId]/invites/route";
import { POST as acceptInvite } from "./[inviteId]/accept/route";

describe.skipIf(!databaseUrl)("workspace seats on PostgreSQL", () => {
  let workspaceId: string;
  let ownerId: string;
  let recipient: { id: string; email: string; name: string };

  beforeEach(async () => {
    vi.stubEnv("ENABLE_BILLING", "true");
    const suffix = crypto.randomUUID();
    ownerId = `seat-owner-${suffix}`;
    workspaceId = `seat-workspace-${suffix}`;
    recipient = {
      id: `seat-recipient-${suffix}`,
      email: `${suffix}@example.test`,
      name: "Recipient",
    };
    state.user = { id: ownerId, email: `owner-${suffix}@example.test`, name: "Owner" };
    await state.db.user.createMany({
      data: [
        { ...state.user, emailVerified: true },
        { ...recipient, emailVerified: true },
      ],
    });
    await state.db.workspace.create({
      data: {
        id: workspaceId,
        name: "Seat test",
        billingPlan: "free",
        members: { create: { id: crypto.randomUUID(), userId: ownerId, role: "ADMIN" } },
      },
    });
  });
  afterEach(async () => {
    await state.db.workspace.deleteMany({ where: { id: workspaceId } });
    await state.db.user.deleteMany({ where: { id: { in: [ownerId, recipient.id] } } });
    vi.unstubAllEnvs();
  });
  afterAll(() => state.db.$disconnect());

  const invite = (email: string) =>
    createInvite(
      new NextRequest(`http://localhost/api/workspaces/${workspaceId}/invites`, {
        method: "POST",
        body: JSON.stringify({ email, role: "VIEWER" }),
      }),
      { params: Promise.resolve({ workspaceId }) },
    );
  const accept = (inviteId: string) =>
    acceptInvite(
      new NextRequest(`http://localhost/api/invites/${inviteId}/accept`, { method: "POST" }),
      { params: Promise.resolve({ inviteId }) },
    );
  const counts = async () =>
    (
      await state.db.workspace.findUniqueOrThrow({
        where: { id: workspaceId },
        select: { _count: { select: { members: true, invites: true } } },
      })
    )._count;

  it("enforces the sequential last-seat boundary", async () => {
    expect((await invite("first@example.test")).status).toBe(201);
    expect((await invite("second@example.test")).status).toBe(403);
    expect(await counts()).toEqual({ members: 1, invites: 1 });
  });

  it("reserves the last seat only once across five concurrent requests", async () => {
    let requests = Promise.resolve([] as Response[]);
    try {
      await state.db.$transaction(
        async (tx) => {
          // Hold the parent row so all requests reach the same database gate:
          // the fixed route's lock, or the unfixed insert's foreign-key check.
          await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
          requests = Promise.all(
            Array.from({ length: 5 }, (_, i) => invite(`race-${i}@example.test`)),
          );
          await vi.waitFor(
            async () => {
              const [result] = await state.db.$queryRaw<{ waiting: number }[]>`
            SELECT COUNT(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
          `;
              expect(result.waiting).toBeGreaterThanOrEqual(5);
            },
            { interval: 10, timeout: 1500 },
          );
        },
        { timeout: 10_000 },
      );
    } finally {
      await requests;
    }
    const responses = await requests;
    expect(responses.map((response) => response.status).sort()).toEqual([201, 403, 403, 403, 403]);
    expect(await counts()).toEqual({ members: 1, invites: 1 });
  });

  it("returns conflicts for duplicate concurrent invitations", async () => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => invite("same@example.test")),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await counts()).toEqual({ members: 1, invites: 1 });
  });

  it("converts a reserved seat once even when the same invite is accepted concurrently", async () => {
    const response = await invite(recipient.email);
    const pending = await response.json();
    state.user = recipient;
    const responses = await Promise.all([accept(pending.id), accept(pending.id)]);
    expect(responses.map((result) => result.status).sort()).toEqual([200, 404]);
    expect(await counts()).toEqual({ members: 2, invites: 0 });
    expect(
      await state.db.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: recipient.id } },
      }),
    ).toMatchObject({ role: "VIEWER" });
  });

  it("refuses acceptance of historical overbooked reservations", async () => {
    const inviteId = crypto.randomUUID();
    await state.db.invite.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({
        id: i === 0 ? inviteId : crypto.randomUUID(),
        email: i === 0 ? recipient.email : `legacy-${i}@example.test`,
        role: "VIEWER" as const,
        workspaceId,
        invitedByUserId: ownerId,
      })),
    });
    state.user = recipient;
    expect((await accept(inviteId)).status).toBe(403);
    expect(await counts()).toEqual({ members: 1, invites: 5 });
  });
});
