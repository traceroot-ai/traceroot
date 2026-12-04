import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const m = vi.hoisted(() => ({
  user: { id: "admin", email: "admin@example.test", name: "Admin" } as {
    id: string;
    email: string;
    name: string;
  } | null,
  membership: vi.fn(),
  lock: vi.fn(),
  transaction: vi.fn(),
  workspace: vi.fn(),
  existingUser: vi.fn(),
  existingMember: vi.fn(),
  existingInvite: vi.fn(),
  create: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () =>
    m.user
      ? { user: m.user }
      : { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) },
  requireWorkspaceMembership: m.membership,
  errorResponse: (error: string, status: number) => NextResponse.json({ error }, { status }),
  successResponse: (data: unknown) => NextResponse.json(data),
}));
vi.mock("@traceroot/core", async (load) => ({
  ...(await load<typeof import("@traceroot/core")>()),
  prisma: { $transaction: m.transaction },
}));
vi.mock("@/lib/email", () => ({ sendInviteEmail: m.send }));

import { POST } from "./route";

const post = (body: unknown = { email: "New@example.test", role: "VIEWER" }) =>
  POST(
    new NextRequest("http://localhost/api/workspaces/w1/invites", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ workspaceId: "w1" }) },
  );

beforeEach(() => {
  vi.stubEnv("ENABLE_BILLING", "true");
  m.user = { id: "admin", email: "admin@example.test", name: "Admin" };
  m.membership.mockReset().mockResolvedValue({ membership: { role: "ADMIN" } });
  m.lock.mockReset().mockResolvedValue([]);
  m.workspace.mockReset().mockResolvedValue({
    billingPlan: "free",
    _count: { members: 1, invites: 0 },
  });
  m.existingUser.mockReset().mockResolvedValue(null);
  m.existingMember.mockReset().mockResolvedValue(null);
  m.existingInvite.mockReset().mockResolvedValue(null);
  m.create.mockReset().mockImplementation(async ({ data }) => ({
    ...data,
    createTime: new Date("2026-01-01T00:00:00Z"),
    invitedBy: { id: "admin", email: "admin@example.test", name: "Admin" },
    workspace: { name: "Acme" },
  }));
  m.transaction.mockReset().mockImplementation(async (run) =>
    run({
      $queryRaw: m.lock,
      user: { findUnique: m.existingUser },
      workspaceMember: { findUnique: m.existingMember },
      invite: { findUnique: m.existingInvite, create: m.create },
      workspace: { findUnique: m.workspace },
    }),
  );
  m.send.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("workspace invitation seat reservations", () => {
  it("creates the last available reservation and preserves the API response", async () => {
    const response = await post();
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      email: "new@example.test",
      role: "VIEWER",
      invited_by: { id: "admin" },
      create_time: "2026-01-01T00:00:00.000Z",
    });
    expect(m.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({ workspaceId: "w1", role: "VIEWER" }),
      }),
    );
    expect(m.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: "new@example.test", workspaceName: "Acme" }),
    );
  });

  it.each([
    { members: 2, invites: 0 },
    { members: 1, invites: 1 },
    { members: 1, invites: 5 },
  ])("refuses occupied or overbooked seats: %j", async (counts) => {
    m.workspace.mockResolvedValue({ billingPlan: "free", _count: counts });
    const response = await post();
    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain("limited to 2 seats");
    expect(m.create).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
  });

  it("reads occupancy after acquiring the workspace lock", async () => {
    m.lock.mockImplementation(async () => {
      m.workspace.mockResolvedValue({ billingPlan: "free", _count: { members: 1, invites: 1 } });
      return [];
    });
    expect((await post()).status).toBe(403);
    expect(m.create).not.toHaveBeenCalled();
  });

  it("preserves unlimited plans and billing-disabled installations", async () => {
    m.workspace.mockResolvedValue({ billingPlan: "pro", _count: { members: 20, invites: 10 } });
    expect((await post()).status).toBe(201);
    vi.stubEnv("ENABLE_BILLING", "false");
    m.workspace.mockResolvedValue({ billingPlan: "free", _count: { members: 20, invites: 10 } });
    expect((await post()).status).toBe(201);
  });

  it("keeps duplicate invitations and existing members as conflicts", async () => {
    m.existingInvite.mockResolvedValue({ id: "existing" });
    expect((await post()).status).toBe(409);
    m.existingInvite.mockResolvedValue(null);
    m.existingUser.mockResolvedValue({ id: "recipient" });
    m.existingMember.mockResolvedValue({ id: "member" });
    expect((await post()).status).toBe(409);
    expect(m.create).not.toHaveBeenCalled();
  });

  it("allows an existing account without membership, using the default plan", async () => {
    m.existingUser.mockResolvedValue({ id: "recipient" });
    m.workspace.mockResolvedValue({ billingPlan: null, _count: { members: 1, invites: 0 } });
    expect((await post()).status).toBe(201);
  });

  it("returns 404 if the workspace disappeared", async () => {
    m.workspace.mockResolvedValue(null);
    expect((await post()).status).toBe(404);
    expect(m.create).not.toHaveBeenCalled();
  });

  it("does not start a transaction for unauthenticated, unauthorized or invalid requests", async () => {
    m.user = null;
    expect((await post()).status).toBe(401);
    m.user = { id: "admin", email: "admin@example.test", name: "Admin" };
    m.membership.mockResolvedValue({
      error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    });
    expect((await post()).status).toBe(403);
    m.membership.mockResolvedValue({ membership: { role: "ADMIN" } });
    expect((await post({ email: "invalid", role: "VIEWER" })).status).toBe(400);
    const request = new NextRequest("http://localhost/api", { method: "POST", body: "{" });
    expect((await POST(request, { params: Promise.resolve({ workspaceId: "w1" }) })).status).toBe(
      400,
    );
    expect(m.transaction).not.toHaveBeenCalled();
  });

  it("does not send an email if the transaction fails", async () => {
    m.transaction.mockRejectedValue(new Error("database unavailable"));
    await expect(post()).rejects.toThrow("database unavailable");
    expect(m.send).not.toHaveBeenCalled();
  });

  it("keeps a committed invitation successful when email delivery fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    m.send.mockRejectedValue(new Error("mail unavailable"));
    try {
      expect((await post()).status).toBe(201);
      expect(m.create).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
