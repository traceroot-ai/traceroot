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
  m.db = new PrismaClient({
    datasources: {
      db: {
        url: process.env.INVITE_TEST_DATABASE_URL ?? "postgresql://unused:unused@localhost/unused",
      },
    },
  });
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
const history = async () =>
  (
    await GET(
      new NextRequest(
        `http://localhost/api/workspaces/${workspaceId}/invites?include_history=true`,
      ),
      workspaceParams,
    )
  ).json();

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
    const responses = await Promise.all([issue(), issue(other.email)]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 403]);
    expect(await db().invite.count({ where: { workspaceId, status: "PENDING" } })).toBe(1);
  });
  it("keeps only one current grant under concurrent resends", async () => {
    const responses = await Promise.all([issue(), issue()]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const rows = await db().invite.findMany({ where: { workspaceId } });
    expect(rows.map((row) => row.status).sort()).toEqual(["PENDING", "REVOKED"]);
  });
  it("consumes an invite once under concurrent acceptance", async () => {
    const invite = await (await issue()).json();
    m.actor = recipient;
    const responses = await Promise.all([accept(invite.id), accept(invite.id)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await db().workspaceMember.count({ where: { workspaceId, userId: recipient.id } })).toBe(
      1,
    );
  });
  it("serializes acceptance against revocation", async () => {
    const invite = await (await issue()).json();
    const acceptance = authContext.run(recipient, () => accept(invite.id));
    const revocation = authContext.run(admin, () => revoke(invite.id));
    const responses = await Promise.all([acceptance, revocation]);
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
