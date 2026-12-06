import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
const m = vi.hoisted(() => ({
  authError: false,
  forbidden: false,
  findMany: vi.fn(),
  findFirst: vi.fn(),
  create: vi.fn(),
  updateMany: vi.fn(),
  user: vi.fn(),
  member: vi.fn(),
  workspace: vi.fn(),
  transaction: vi.fn(),
  lock: vi.fn(),
  mail: vi.fn(),
}));
vi.mock("@/lib/auth-helpers", async () => {
  const { NextResponse } = await import("next/server");
  return {
    requireAuth: async () =>
      m.authError
        ? { error: NextResponse.json({}, { status: 401 }) }
        : { user: { id: "admin", email: "admin@acme.test", name: "Admin" } },
    requireWorkspaceMembership: async () =>
      m.forbidden ? { error: NextResponse.json({}, { status: 403 }) } : {},
    errorResponse: (error: string, status: number) => NextResponse.json({ error }, { status }),
    successResponse: (data: unknown) => NextResponse.json(data),
  };
});
vi.mock("@traceroot/core", async () => {
  const { z } = await import("zod");
  return {
    Role: { ADMIN: "ADMIN" },
    RoleSchema: z.enum(["VIEWER", "MEMBER", "ADMIN"]),
    PlanType: { FREE: "free" },
    getSeatLimit: () => 3,
    canAddSeat: (_plan: string, seats: number) => seats < 3,
    prisma: {
      invite: { findMany: m.findMany, findFirst: m.findFirst },
      $transaction: m.transaction,
    },
  };
});
vi.mock("@/lib/email", () => ({ sendInviteEmail: m.mail }));
import { GET, POST } from "./route";
import { DELETE } from "./[inviteId]/route";
const now = new Date("2026-11-29T12:00:00Z");
const params = { params: Promise.resolve({ workspaceId: "w1", inviteId: "inv1" }) };
const request = (method: string, body?: string, query = "") =>
  new NextRequest(`http://localhost/api/workspaces/w1/invites${query}`, {
    method,
    ...(body === undefined ? {} : { body }),
  });
const issue = (email = "Kai@Acme.test", role = "VIEWER") =>
  POST(request("POST", JSON.stringify({ email, role })), params);
const fixture = (status = "PENDING", expireTime = new Date("2026-12-06T12:00:00Z")) => ({
  id: "inv1",
  email: "kai@acme.test",
  role: "VIEWER",
  workspaceId: "w1",
  status,
  expireTime,
  createTime: now,
  updateTime: now,
  resolvedByUserId: null,
  resolvedTime: null,
  invitedBy: { id: "admin", email: "admin@acme.test", name: "Admin" },
  workspace: { name: "Acme" },
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  m.authError = m.forbidden = false;
  m.findMany.mockReset().mockResolvedValue([fixture()]);
  m.findFirst.mockReset().mockResolvedValue(fixture());
  m.create.mockReset().mockResolvedValue(fixture());
  m.updateMany.mockReset().mockResolvedValue({ count: 1 });
  m.user.mockReset().mockResolvedValue(null);
  m.member.mockReset().mockResolvedValue(null);
  m.workspace
    .mockReset()
    .mockResolvedValue({ billingPlan: "free", _count: { members: 1, invites: 0 } });
  m.lock.mockReset().mockResolvedValue([]);
  m.mail.mockReset().mockResolvedValue(undefined);
  m.transaction.mockReset().mockImplementation(async (run) =>
    run({
      $queryRaw: m.lock,
      invite: { findFirst: m.findFirst, create: m.create, updateMany: m.updateMany },
      user: { findUnique: m.user },
      workspaceMember: { findUnique: m.member },
      workspace: { findUnique: m.workspace },
    }),
  );
});
afterEach(() => vi.useRealTimers());

describe("workspace invite lifecycle", () => {
  it("lists only live pending invites by default and reports expiry", async () => {
    const response = await GET(request("GET"), params);
    expect(response.status).toBe(200);
    expect((await response.json()).invites[0]).toMatchObject({
      status: "PENDING",
      expire_time: "2026-12-06T12:00:00.000Z",
      resolved_time: null,
    });
    expect(m.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: "w1", status: "PENDING", expireTime: { gt: now } },
      }),
    );
  });
  it("projects inviter fields and preserves deleted inviters as null", async () => {
    m.findMany.mockResolvedValue([
      {
        ...fixture(),
        invitedBy: {
          id: "admin",
          email: "admin@acme.test",
          name: "Admin",
          password: "not-for-client",
        },
      },
      { ...fixture(), invitedBy: null },
    ]);
    const response = await GET(request("GET"), params);
    const rows = (await response.json()).invites;
    expect(rows[0].invited_by).toEqual({ id: "admin", email: "admin@acme.test", name: "Admin" });
    expect(rows[1].invited_by).toBeNull();
  });
  it("lets admins query retained history and derives expired state without a cron", async () => {
    m.findMany.mockResolvedValue([
      fixture("PENDING", now),
      { ...fixture("ACCEPTED"), resolvedByUserId: "u1", resolvedTime: now },
      fixture("REVOKED"),
    ]);
    const response = await GET(request("GET", undefined, "?include_history=true"), params);
    const rows = (await response.json()).invites;
    expect(rows.map((row: { status: string }) => row.status)).toEqual([
      "EXPIRED",
      "ACCEPTED",
      "REVOKED",
    ]);
    expect(rows[1]).toMatchObject({ resolved_by_user_id: "u1", resolved_time: now.toISOString() });
    expect(m.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "w1" } }),
    );
  });
  it("bounds history pages and returns an opaque cursor for the next page", async () => {
    m.findMany.mockResolvedValue(
      Array.from({ length: 101 }, (_, i) => ({ ...fixture(), id: `inv${i}` })),
    );
    const response = await GET(request("GET", undefined, "?include_history=true"), params);
    const body = await response.json();
    expect(body.invites).toHaveLength(100);
    expect(body.next_cursor).toBe("inv99");
    expect(m.findMany).toHaveBeenCalledWith({
      where: { workspaceId: "w1" },
      include: { invitedBy: { select: { id: true, email: true, name: true } } },
      orderBy: [{ createTime: "desc" }, { id: "desc" }],
      take: 101,
    });
    m.findMany.mockResolvedValue([{ ...fixture(), id: "inv100" }]);
    const last = await GET(request("GET", undefined, "?include_history=true&cursor=inv99"), params);
    expect(await last.json()).toMatchObject({ invites: [{ id: "inv100" }], next_cursor: null });
    expect(m.findFirst).toHaveBeenCalledWith({ where: { id: "inv99", workspaceId: "w1" } });
    expect(m.findMany).toHaveBeenLastCalledWith({
      where: { workspaceId: "w1" },
      include: { invitedBy: { select: { id: true, email: true, name: true } } },
      orderBy: [{ createTime: "desc" }, { id: "desc" }],
      cursor: { id: "inv99" },
      skip: 1,
      take: 101,
    });
  });
  it("rejects a missing or foreign history cursor without reading another workspace", async () => {
    m.findFirst.mockResolvedValue(null);
    const response = await GET(
      request("GET", undefined, "?include_history=true&cursor=foreign"),
      params,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid cursor" });
    expect(m.findFirst).toHaveBeenCalledWith({ where: { id: "foreign", workspaceId: "w1" } });
    expect(m.findMany).not.toHaveBeenCalled();
  });
  it.each(["GET", "POST", "DELETE"])(
    "requires auth and admin membership for %s",
    async (method) => {
      const run = () =>
        method === "GET"
          ? GET(request(method), params)
          : method === "POST"
            ? issue()
            : DELETE(request(method), params);
      m.authError = true;
      expect((await run()).status).toBe(401);
      m.authError = false;
      m.forbidden = true;
      expect((await run()).status).toBe(403);
      expect(m.transaction).not.toHaveBeenCalled();
      expect(m.findMany).not.toHaveBeenCalled();
    },
  );
  it("validates JSON, email and role", async () => {
    expect((await POST(request("POST", "{"), params)).status).toBe(400);
    expect((await issue("bad")).status).toBe(400);
    expect((await issue("kai@acme.test", "OWNER")).status).toBe(400);
    expect(m.transaction).not.toHaveBeenCalled();
  });
  it("issues a fresh random grant, normalizes the address, and sends the new link", async () => {
    const response = await issue();
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ role: "VIEWER", status: "PENDING" });
    expect(m.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          email: "kai@acme.test",
          workspaceId: "w1",
          role: "VIEWER",
          invitedByUserId: "admin",
        },
      }),
    );
    expect(m.mail).toHaveBeenCalledWith(
      expect.objectContaining({ inviteId: "inv1", to: "kai@acme.test", role: "VIEWER" }),
    );
  });
  it("replaces the recipient's old pending grant, preserving terminal rows", async () => {
    expect((await issue()).status).toBe(201);
    expect(m.updateMany).toHaveBeenCalledWith({
      where: { workspaceId: "w1", status: "PENDING", expireTime: { lte: now } },
      data: { status: "EXPIRED", updateTime: now },
    });
    expect(m.updateMany).toHaveBeenCalledWith({
      where: { workspaceId: "w1", email: "kai@acme.test", status: "PENDING" },
      data: { status: "REVOKED", resolvedByUserId: "admin", resolvedTime: now, updateTime: now },
    });
    expect(m.workspace).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          _count: {
            select: {
              members: true,
              invites: {
                where: {
                  status: "PENDING",
                  expireTime: { gt: now },
                  email: { not: "kai@acme.test" },
                },
              },
            },
          },
        },
      }),
    );
  });
  it("refuses existing members without revoking or sending", async () => {
    m.user.mockResolvedValue({ id: "u1" });
    m.member.mockResolvedValue({ id: "member1" });
    expect((await issue()).status).toBe(409);
    expect(m.updateMany).not.toHaveBeenCalled();
    expect(m.mail).not.toHaveBeenCalled();
  });
  it("refuses missing workspaces and full plans without replacing an invitation", async () => {
    m.workspace.mockResolvedValueOnce(null);
    expect((await issue()).status).toBe(404);
    m.workspace.mockResolvedValue({ billingPlan: "free", _count: { members: 2, invites: 1 } });
    expect((await issue()).status).toBe(403);
    expect(m.updateMany).not.toHaveBeenCalled();
    expect(m.create).not.toHaveBeenCalled();
  });
  it("does not fail a committed invitation when mail fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    m.mail.mockRejectedValue(new Error("smtp down"));
    expect((await issue()).status).toBe(201);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
  it("does not send mail after a rollback", async () => {
    m.transaction.mockRejectedValue(new Error("rollback"));
    await expect(issue()).rejects.toThrow("rollback");
    expect(m.mail).not.toHaveBeenCalled();
  });
  it("revokes a pending row without deleting its history", async () => {
    expect((await DELETE(request("DELETE"), params)).status).toBe(200);
    expect(m.findFirst).toHaveBeenCalledWith({ where: { id: "inv1", workspaceId: "w1" } });
    expect(m.updateMany).toHaveBeenCalledWith({
      where: { id: "inv1", workspaceId: "w1", status: "PENDING", expireTime: { gt: now } },
      data: { status: "REVOKED", resolvedByUserId: "admin", resolvedTime: now, updateTime: now },
    });
  });
  it("reports missing or accepted invitations without changing membership", async () => {
    m.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(fixture("ACCEPTED"));
    expect((await DELETE(request("DELETE"), params)).status).toBe(404);
    expect((await DELETE(request("DELETE"), params)).status).toBe(409);
    expect(m.updateMany).not.toHaveBeenCalled();
  });
  it("keeps expiry terminal on repeated cancellation", async () => {
    m.findFirst
      .mockResolvedValueOnce(fixture("PENDING", now))
      .mockResolvedValueOnce(fixture("EXPIRED"));
    expect((await DELETE(request("DELETE"), params)).status).toBe(410);
    expect(m.updateMany).toHaveBeenCalledWith({
      where: { id: "inv1", status: "PENDING" },
      data: { status: "EXPIRED", updateTime: now },
    });
    expect((await DELETE(request("DELETE"), params)).status).toBe(410);
  });
  it("keeps repeated revocation harmless", async () => {
    m.findFirst.mockResolvedValue(fixture("REVOKED"));
    expect((await DELETE(request("DELETE"), params)).status).toBe(200);
    expect((await DELETE(request("DELETE"), params)).status).toBe(200);
  });
});
