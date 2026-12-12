import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
const m = vi.hoisted(() => ({
  user: { id: "u1", email: "Kai@Acme.test" } as { id: string; email: string } | null,
  account: { emailVerified: false, accounts: [{ providerId: "credential" }] } as {
    emailVerified: boolean;
    accounts: { providerId: string }[];
  } | null,
  invite: null as Record<string, unknown> | null,
  member: null as Record<string, unknown> | null,
  findInvite: vi.fn(),
  findUser: vi.fn(),
  claim: vi.fn(),
  createMember: vi.fn(),
  lock: vi.fn(),
  transaction: vi.fn(),
  notify: vi.fn(),
}));
vi.mock("@/lib/auth-helpers", async () => {
  const { NextResponse } = await import("next/server");
  return {
    requireAuth: async () =>
      m.user
        ? { user: m.user }
        : { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) },
    errorResponse: (error: string, status: number) => NextResponse.json({ error }, { status }),
    successResponse: (data: unknown) => NextResponse.json(data),
  };
});
vi.mock("@traceroot/core", () => ({
  PlanType: { FREE: "free" },
  getSeatLimit: () => 3,
  canAddSeat: (_plan: string, members: number) => members < 3,
  prisma: {
    user: { findUnique: m.findUser },
    invite: { findUnique: m.findInvite },
    $transaction: m.transaction,
  },
}));
vi.mock("@/lib/signup/membership-webhook", () => ({ notifyWorkspaceMember: m.notify }));
import { POST } from "./route";
const now = new Date("2026-11-29T12:00:00Z");
const accept = () =>
  POST(
    new NextRequest("http://localhost/api/invites/inv1/accept", {
      method: "POST",
      body: JSON.stringify({ role: "ADMIN", workspaceId: "other" }),
    }),
    { params: Promise.resolve({ inviteId: "inv1" }) },
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  m.user = { id: "u1", email: "Kai@Acme.test" };
  m.account = { emailVerified: false, accounts: [{ providerId: "credential" }] };
  m.invite = {
    id: "inv1",
    email: "kai@acme.test",
    role: "MEMBER",
    workspaceId: "w1",
    status: "PENDING",
    expireTime: new Date("2026-11-30T12:00:00Z"),
    workspace: { id: "w1", name: "Acme", billingPlan: "free", _count: { members: 1 } },
  };
  m.member = null;
  m.findUser.mockReset().mockImplementation(async () => m.account);
  m.findInvite.mockReset().mockImplementation(async () => m.invite);
  m.claim.mockReset().mockResolvedValue({ count: 1 });
  m.createMember.mockReset().mockResolvedValue({});
  m.lock.mockReset().mockResolvedValue([]);
  m.notify.mockReset().mockResolvedValue(undefined);
  m.transaction.mockReset().mockImplementation(async (run) =>
    run({
      $queryRaw: m.lock,
      invite: { findUnique: m.findInvite, updateMany: m.claim },
      workspaceMember: { findUnique: async () => m.member, create: m.createMember },
    }),
  );
});
afterEach(() => vi.useRealTimers());

describe("invitation acceptance lifecycle", () => {
  it.each(["VIEWER", "MEMBER", "ADMIN"])(
    "uses the stored %s role and workspace, ignoring the request body",
    async (role) => {
      m.invite!.role = role;
      const response = await accept();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ workspace: { id: "w1" }, role });
      expect(m.createMember).toHaveBeenCalledWith({
        data: expect.objectContaining({ workspaceId: "w1", userId: "u1", role }),
      });
      expect(m.claim).toHaveBeenCalledWith({
        where: { id: "inv1", status: "PENDING", expireTime: { gt: now } },
        data: { status: "ACCEPTED", resolvedByUserId: "u1", resolvedTime: now, updateTime: now },
      });
      expect(m.notify).toHaveBeenCalledExactlyOnceWith({
        userId: "u1",
        workspaceId: "w1",
        via: "invite",
      });
    },
  );

  it("accepts a verified social sign-in", async () => {
    m.account = { emailVerified: true, accounts: [{ providerId: "github" }] };
    expect((await accept()).status).toBe(200);
  });
  it.each([{ accounts: [] }, { accounts: [{ providerId: "github" }] }])(
    "preserves the address proof requirement (%j)",
    async ({ accounts }) => {
      m.account = { emailVerified: false, accounts };
      expect((await accept()).status).toBe(403);
      expect(m.transaction).not.toHaveBeenCalled();
    },
  );
  it("refuses a missing account record", async () => {
    m.account = null;
    expect((await accept()).status).toBe(403);
  });
  it("refuses the wrong email before revealing state or checking identity", async () => {
    m.invite!.email = "someone@acme.test";
    const response = await accept();
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("This invite is not for your email address");
    expect(m.findUser).not.toHaveBeenCalled();
    expect(m.transaction).not.toHaveBeenCalled();
  });
  it("requires sign-in and reports missing invites", async () => {
    m.user = null;
    expect((await accept()).status).toBe(401);
    m.user = { id: "u1", email: "kai@acme.test" };
    m.invite = null;
    expect((await accept()).status).toBe(404);
    expect(m.transaction).not.toHaveBeenCalled();
  });
  it("handles removal between lookup and acquiring the workspace lock", async () => {
    m.findInvite.mockResolvedValueOnce(m.invite).mockResolvedValueOnce(null);
    expect((await accept()).status).toBe(404);
    expect(m.createMember).not.toHaveBeenCalled();
  });
  it.each([new Date("2026-11-29T11:59:59Z"), now])(
    "refuses an elapsed expiry, including equality (%s)",
    async (expireTime) => {
      m.invite!.expireTime = expireTime;
      const response = await accept();
      expect(response.status).toBe(410);
      expect((await response.json()).error).toMatch(/expired/);
      expect(m.claim).toHaveBeenCalledWith({
        where: { id: "inv1", status: "PENDING" },
        data: { status: "EXPIRED", updateTime: now },
      });
      expect(m.createMember).not.toHaveBeenCalled();
      expect(m.notify).not.toHaveBeenCalled();
    },
  );
  it.each(["ACCEPTED", "REVOKED"])("refuses a retained %s row", async (status) => {
    m.invite!.status = status;
    expect((await accept()).status).toBe(409);
    expect(m.claim).not.toHaveBeenCalled();
    expect(m.createMember).not.toHaveBeenCalled();
  });
  it("refuses a persisted expired state even if its timestamp is future", async () => {
    m.invite!.status = "EXPIRED";
    expect((await accept()).status).toBe(410);
  });
  it("records an already-member invite as accepted without changing their role", async () => {
    m.member = { userId: "u1", role: "VIEWER" };
    expect((await accept()).status).toBe(409);
    expect(m.claim).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "ACCEPTED" }) }),
    );
    expect(m.createMember).not.toHaveBeenCalled();
    expect(m.notify).not.toHaveBeenCalled();
  });
  it("does not consume a grant when the plan has no member seat", async () => {
    m.invite!.workspace = { id: "w1", name: "Acme", billingPlan: "free", _count: { members: 3 } };
    expect((await accept()).status).toBe(403);
    expect(m.claim).not.toHaveBeenCalled();
  });
  it("does not create a member if the conditional claim loses", async () => {
    m.claim.mockResolvedValue({ count: 0 });
    expect((await accept()).status).toBe(409);
    expect(m.createMember).not.toHaveBeenCalled();
    expect(m.notify).not.toHaveBeenCalled();
  });
  it("notifies only after commit", async () => {
    m.transaction.mockRejectedValue(new Error("rollback"));
    await expect(accept()).rejects.toThrow("rollback");
    expect(m.notify).not.toHaveBeenCalled();
  });
});
