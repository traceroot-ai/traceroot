import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AsyncLocalStorage } from "node:async_hooks";
import type { PrismaClient } from "@prisma/client";

// Opt-in: INVITE_TEST_DATABASE_URL must point at a throwaway, migrated Postgres.
// Auth and mail are fixtures; all invitation/member reads, writes and locks are real.
const m = vi.hoisted(() => ({
  db: null as PrismaClient | null,
  actor: { id: "", email: "", name: "Test" },
  adminId: "",
  applicationName: `invite-test-${crypto.randomUUID()}`,
}));
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("@/lib/invite-identity", () => ({ inviteEmailIsProven: async () => true }));
vi.mock("@/lib/email", () => ({ sendInviteEmail: async () => {} }));
vi.mock("@/lib/signup/membership-webhook", () => ({ notifyWorkspaceMember: async () => {} }));
vi.mock("../../../packages/core/src/ee/license.ts", () => ({ isBillingEnabled: () => true }));
vi.mock("@traceroot/core", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const { z } = await import("zod");
  const billing = await import("../../../packages/core/src/ee/billing/plans");
  const url = new URL(
    process.env.INVITE_TEST_DATABASE_URL ?? "postgresql://unused:unused@localhost/unused",
  );
  url.searchParams.set("application_name", m.applicationName);
  // One holder and two contenders; observation reuses the holder's connection.
  url.searchParams.set("connection_limit", "3");
  m.db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  return {
    ...billing,
    prisma: m.db,
    Role: { ADMIN: "ADMIN" },
    RoleSchema: z.enum(["VIEWER", "MEMBER", "ADMIN"]),
  };
});
vi.mock("@/lib/auth-helpers", async () => {
  const { NextResponse } = await import("next/server");
  return {
    requireAuth: async () => ({ user: { ...(authContext.getStore() ?? m.actor) } }),
    requireWorkspaceMembership: async (userId: string) =>
      userId === m.adminId ? {} : { error: NextResponse.json({}, { status: 403 }) },
    errorResponse: (error: string, status: number) => NextResponse.json({ error }, { status }),
    successResponse: (data: unknown) => NextResponse.json(data),
  };
});
import { GET, POST } from "@/app/api/workspaces/[workspaceId]/invites/route";
import { DELETE } from "@/app/api/workspaces/[workspaceId]/invites/[inviteId]/route";
import { POST as acceptInvite } from "@/app/api/invites/[inviteId]/accept/route";

const authContext = new AsyncLocalStorage<typeof m.actor>();
const prefix = `invite-test-${crypto.randomUUID()}`;
const workspaceId = `${prefix}-workspace`;
const admin = { id: `${prefix}-admin`, email: `${prefix}-admin@example.test`, name: "Admin" };
const recipient = {
  id: `${prefix}-recipient`,
  email: `${prefix}-recipient@example.test`,
  name: "Recipient",
};
const other = { id: `${prefix}-other`, email: `${prefix}-other@example.test`, name: "Other" };
const workspaceParams = { params: Promise.resolve({ workspaceId }) };
const db = () => m.db!;
const issue = (email = recipient.email) =>
  POST(
    new NextRequest(`http://localhost/api/workspaces/${workspaceId}/invites`, {
      method: "POST",
      body: JSON.stringify({ email, role: "VIEWER" }),
    }),
    workspaceParams,
  );
const accept = (inviteId: string) =>
  acceptInvite(
    new NextRequest(`http://localhost/api/invites/${inviteId}/accept`, {
      method: "POST",
      body: JSON.stringify({ role: "ADMIN", workspaceId: "other-workspace" }),
    }),
    { params: Promise.resolve({ inviteId }) },
  );
const revoke = (inviteId: string) =>
  DELETE(
    new NextRequest(`http://localhost/api/workspaces/${workspaceId}/invites/${inviteId}`, {
      method: "DELETE",
    }),
    { params: Promise.resolve({ workspaceId, inviteId }) },
  );
const history = async (cursor?: string) =>
  (
    await GET(
      new NextRequest(
        `http://localhost/api/workspaces/${workspaceId}/invites?include_history=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      ),
      workspaceParams,
    )
  ).json();

// Hold the workspace row until both requests are blocked in Postgres. This makes
// the race deterministic instead of relying on Promise.all to overlap the reads.
async function contend<T>(start: () => Promise<T>[]): Promise<T[]> {
  let requests: Promise<T>[] = [];
  try {
    await db().$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
      requests = start();
      await vi.waitFor(
        async () => {
          await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
          const [waiting] = await tx.$queryRaw<{ count: number }[]>`
          SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database()
            AND application_name = ${m.applicationName} AND wait_event_type = 'Lock'`;
          expect(waiting.count).toBe(requests.length);
        },
        { timeout: 2500, interval: 10 },
      );
    });
    return await Promise.all(requests);
  } finally {
    await Promise.allSettled(requests);
  }
}

describe.skipIf(!process.env.INVITE_TEST_DATABASE_URL)("invitation lifecycle on Postgres", () => {
  beforeEach(async () => {
    await db().workspace.deleteMany({ where: { id: workspaceId } });
    await db().user.createMany({ data: [admin, recipient, other], skipDuplicates: true });
    await db().workspace.create({
      data: {
        id: workspaceId,
        name: "Invite test",
        billingPlan: "free",
        members: { create: { id: `${prefix}-admin-member`, userId: admin.id, role: "ADMIN" } },
      },
    });
    m.adminId = admin.id;
    m.actor = admin;
  });
  afterAll(async () => {
    await db().workspace.deleteMany({ where: { id: workspaceId } });
    await db().user.deleteMany({ where: { id: { in: [admin.id, recipient.id, other.id] } } });
    await db().$disconnect();
  });

  it("creates a seven-day grant using the database clock and retains its accepted history", async () => {
    const response = await issue();
    expect(response.status).toBe(201);
    const invite = await response.json();
    expect(
      new Date(invite.expire_time).getTime() - new Date(invite.create_time).getTime(),
    ).toBeCloseTo(604_800_000, -3);
    m.actor = recipient;
    expect((await accept(invite.id)).status).toBe(200);
    expect(
      await db().workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: recipient.id } },
      }),
    ).toMatchObject({ role: "VIEWER" });
    const row = await db().invite.findUniqueOrThrow({ where: { id: invite.id } });
    expect(row).toMatchObject({ status: "ACCEPTED", resolvedByUserId: recipient.id });
    expect(row.resolvedTime).toBeInstanceOf(Date);
    m.actor = admin;
    expect((await history()).invites).toEqual([
      expect.objectContaining({ id: invite.id, status: "ACCEPTED" }),
    ]);
  });
  it("rejects and records expired grants without creating membership", async () => {
    const invite = await (await issue()).json();
    await db().invite.update({ where: { id: invite.id }, data: { expireTime: new Date(0) } });
    m.actor = recipient;
    expect((await accept(invite.id)).status).toBe(410);
    expect(await db().workspaceMember.count({ where: { workspaceId, userId: recipient.id } })).toBe(
      0,
    );
    expect((await db().invite.findUniqueOrThrow({ where: { id: invite.id } })).status).toBe(
      "EXPIRED",
    );
  });
  it.each(["Asia/Shanghai", "America/Los_Angeles"])(
    "uses UTC expiry in a %s database session",
    async (zone) => {
      await db().$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('TimeZone', ${zone}, true)`;
        const before = Date.now();
        const invite = await tx.invite.create({
          data: {
            id: crypto.randomUUID(),
            workspaceId,
            email: recipient.email,
            role: "VIEWER",
          },
        });
        expect(invite.expireTime.getTime()).toBeGreaterThanOrEqual(before + 604_800_000 - 1000);
        expect(invite.expireTime.getTime()).toBeLessThanOrEqual(Date.now() + 604_800_000 + 1000);
      });
    },
  );
  it("paginates retained history once per row, including equal creation times", async () => {
    await db().invite.createMany({
      data: Array.from({ length: 101 }, (_, i) => ({
        id: `${prefix}-history-${String(i).padStart(3, "0")}`,
        workspaceId,
        email: recipient.email,
        role: "VIEWER" as const,
        status: "REVOKED" as const,
        createTime: new Date(0),
      })),
    });
    const first = await history();
    expect(first.invites).toHaveLength(100);
    expect(first.next_cursor).toBe(first.invites[99].id);
    const last = await history(first.next_cursor);
    expect(last.invites).toHaveLength(1);
    expect(last.next_cursor).toBeNull();
    expect(
      new Set([...first.invites, ...last.invites].map((row: { id: string }) => row.id)).size,
    ).toBe(101);
  });
  it("retains revocation history and rejects the revoked link", async () => {
    const invite = await (await issue()).json();
    expect((await revoke(invite.id)).status).toBe(200);
    expect((await history()).invites).toEqual([
      expect.objectContaining({
        id: invite.id,
        status: "REVOKED",
        resolved_by_user_id: admin.id,
        resolved_time: expect.any(String),
      }),
    ]);
    m.actor = recipient;
    expect((await accept(invite.id)).status).toBe(409);
    expect(await db().workspaceMember.count({ where: { workspaceId, userId: recipient.id } })).toBe(
      0,
    );
  });
  it("resends with a new ID and makes the old link unusable", async () => {
    const first = await (await issue()).json();
    const second = await (await issue()).json();
    expect(second.id).not.toBe(first.id);
    expect(await db().invite.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      status: "REVOKED",
      resolvedByUserId: admin.id,
    });
    m.actor = recipient;
    expect((await accept(first.id)).status).toBe(409);
    expect((await accept(second.id)).status).toBe(200);
    await db().workspaceMember.delete({
      where: { workspaceId_userId: { workspaceId, userId: recipient.id } },
    });
    expect((await accept(second.id)).status).toBe(409);
    expect(await db().workspaceMember.count({ where: { workspaceId, userId: recipient.id } })).toBe(
      0,
    );
  });
  it("excludes expired pending history from reservations without a cleanup job", async () => {
    const first = await (await issue()).json();
    expect((await issue(other.email)).status).toBe(403);
    await db().invite.update({ where: { id: first.id }, data: { expireTime: new Date(0) } });
    expect((await issue(other.email)).status).toBe(201);
    const rows = await db().invite.findMany({ where: { workspaceId } });
    expect(rows.map((row) => row.status).sort()).toEqual(["EXPIRED", "PENDING"]);
    m.actor = other;
    expect((await accept(rows.find((row) => row.status === "PENDING")!.id)).status).toBe(200);
  });
  it("reserves the last seat once under concurrent issuance", async () => {
    const responses = await contend(() => [issue(), issue(other.email)]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 403]);
    expect(await db().invite.count({ where: { workspaceId, status: "PENDING" } })).toBe(1);
  });
  it("keeps only one current grant under concurrent resends", async () => {
    const responses = await contend(() => [issue(), issue()]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const rows = await db().invite.findMany({ where: { workspaceId } });
    expect(rows.map((row) => row.status).sort()).toEqual(["PENDING", "REVOKED"]);
  });
  it("consumes an invite once under concurrent acceptance", async () => {
    const invite = await (await issue()).json();
    m.actor = recipient;
    const responses = await contend(() => [accept(invite.id), accept(invite.id)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await db().workspaceMember.count({ where: { workspaceId, userId: recipient.id } })).toBe(
      1,
    );
  });
  it("serializes acceptance against revocation", async () => {
    const invite = await (await issue()).json();
    const responses = await contend(() => [
      authContext.run(recipient, () => accept(invite.id)),
      authContext.run(admin, () => revoke(invite.id)),
    ]);
    const row = await db().invite.findUniqueOrThrow({ where: { id: invite.id } });
    const members = await db().workspaceMember.count({
      where: { workspaceId, userId: recipient.id },
    });
    if (row.status === "ACCEPTED") {
      expect(responses.map((response) => response.status)).toEqual([200, 409]);
      expect(members).toBe(1);
    } else {
      expect(row.status).toBe("REVOKED");
      expect(responses.map((response) => response.status)).toEqual([409, 200]);
      expect(members).toBe(0);
    }
  });
});
