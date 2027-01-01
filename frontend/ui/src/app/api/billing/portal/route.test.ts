import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) },
}));
vi.mock("@/lib/support/route-guard", () => ({ withImpersonationPolicy: (h: unknown) => h }));

const getSessionMock = vi.fn();
vi.mock("@/lib/request-session", () => ({
  getRequestSession: (...args: unknown[]) => getSessionMock(...args),
}));

vi.hoisted(() => {
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
});

const findFirstMock = vi.fn();
const portalCreateMock = vi.fn();

vi.mock("@traceroot/core", () => ({
  prisma: { workspace: { findFirst: (...a: unknown[]) => findFirstMock(...a) } },
  getStripeOrThrow: () => ({
    billingPortal: { sessions: { create: (...a: unknown[]) => portalCreateMock(...a) } },
  }),
}));

import { POST } from "./route";

const req = (body: unknown) => ({ json: async () => body }) as never;

beforeEach(() => {
  getSessionMock.mockReset();
  findFirstMock.mockReset();
  portalCreateMock.mockReset();
  getSessionMock.mockResolvedValue({ user: { id: "user-1" }, session: { id: "session-1" } });
  portalCreateMock.mockResolvedValue({ url: "https://portal.stripe.test/session" });
});

describe("POST /api/billing/portal", () => {
  it("opens a billing portal session for an admin's workspace", async () => {
    findFirstMock.mockResolvedValue({ id: "ws-1", billingCustomerId: "cus_1" });
    const res = await POST(req({ workspaceId: "ws-1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://portal.stripe.test/session" });
    expect(findFirstMock).toHaveBeenCalledWith({
      where: {
        id: "ws-1",
        members: { some: { userId: "user-1", role: "ADMIN" } },
      },
    });
    expect(portalCreateMock).toHaveBeenCalledWith(expect.objectContaining({ customer: "cus_1" }));
  });

  it("returns 404 when the workspace has no billing customer", async () => {
    findFirstMock.mockResolvedValue({ id: "ws-1", billingCustomerId: null });
    const res = await POST(req({ workspaceId: "ws-1" }));
    expect(res.status).toBe(404);
    expect(portalCreateMock).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await POST(req({ workspaceId: "ws-1" }));
    expect(res.status).toBe(401);
    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("returns 400 on malformed JSON, without touching the workspace", async () => {
    const res = await POST({
      json: async () => {
        throw new SyntaxError("bad");
      },
    } as never);
    expect(res.status).toBe(400);
    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("returns 400 when workspaceId is missing, instead of matching an arbitrary workspace", async () => {
    const res = await POST(req({}));
    expect(res.status).toBe(400);
    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("returns 400 when workspaceId is blank", async () => {
    const res = await POST(req({ workspaceId: "   " }));
    expect(res.status).toBe(400);
    expect(findFirstMock).not.toHaveBeenCalled();
  });
});
