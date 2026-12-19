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

const findFirstMock = vi.fn();
const portalCreateMock = vi.fn();
vi.mock("@traceroot/core", () => ({
  prisma: { workspace: { findFirst: (...args: unknown[]) => findFirstMock(...args) } },
  getStripeOrThrow: () => ({
    billingPortal: { sessions: { create: (...args: unknown[]) => portalCreateMock(...args) } },
  }),
}));

import { POST } from "./route";

const req = (body: unknown) => ({ json: async () => body }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  getSessionMock.mockResolvedValue({ user: { id: "user-1" } });
});

describe("POST /api/billing/portal", () => {
  it("rejects missing or blank workspaceId before querying Prisma", async () => {
    const missing = await POST(req({}));
    expect(missing.status).toBe(400);

    const blank = await POST(req({ workspaceId: "  " }));
    expect(blank.status).toBe(400);

    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("returns 400 on invalid JSON or non-object body", async () => {
    const badJson = await POST({
      json: async () => {
        throw new SyntaxError("bad json");
      },
    } as never);
    expect(badJson.status).toBe(400);

    const nullBody = await POST(req(null));
    expect(nullBody.status).toBe(400);
  });

  it("creates a portal session for a valid workspace", async () => {
    findFirstMock.mockResolvedValue({ id: "ws-1", billingCustomerId: "cus_1" });
    portalCreateMock.mockResolvedValue({ url: "https://billing.stripe.test/portal" });

    const res = await POST(req({ workspaceId: "ws-1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://billing.stripe.test/portal" });
  });
});
