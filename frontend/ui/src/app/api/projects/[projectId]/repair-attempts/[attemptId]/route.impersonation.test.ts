// The repair attempt read route behind the real support route guard: an
// impersonated GET reads like any other project read, and nothing else on this
// path is open to support staff. route.test.ts covers the handler itself.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  context: vi.fn(),
  auditCreate: vi.fn(),
  auditUpdate: vi.fn(),
  getRepairAttempt: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock("@/env", () => ({ env: {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/support/session", () => ({ impersonationContext: mocks.context }));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: { auditLog: { create: mocks.auditCreate, update: mocks.auditUpdate } },
}));
vi.mock("@traceroot/core/repair-attempts", async (importOriginal) => ({
  isRepairId: (await importOriginal<typeof import("@traceroot/core/repair-attempts")>()).isRepairId,
  getRepairAttempt: mocks.getRepairAttempt,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ user: { id: "customer" } }),
  requireProjectAccess: async () => ({
    project: { id: "proj-1", workspaceId: "ws-1", name: "p" },
    membership: { workspaceId: "ws-1", userId: "customer", role: "VIEWER" },
  }),
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
  successResponse: (data: unknown, status = 200) => Response.json(data, { status }),
}));

import { GET } from "./route";

const URL_ = "http://localhost/api/projects/proj-1/repair-attempts/att_1";
const params = { params: Promise.resolve({ projectId: "proj-1", attemptId: "att_1" }) };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({
    user: { id: "customer", email: "customer@example.com" },
    session: { id: "sid", impersonatedBy: "staff" },
  });
  mocks.getRepairAttempt.mockResolvedValue({ id: "att_1", state: "pending", receipts: [] });
});

describe("repair attempt read while impersonating", () => {
  it.each(["support", "admin"])("lets %s staff read, without a write audit", async (role) => {
    mocks.context.mockResolvedValue({
      valid: true,
      actor: { id: "staff", email: "staff@example.com", role },
    });
    const res = await GET(new NextRequest(URL_), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ attempt: { id: "att_1", state: "pending", receipts: [] } });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("refuses the read once the impersonation has ended", async () => {
    mocks.context.mockResolvedValue({ valid: false, actor: null });
    const res = await GET(new NextRequest(URL_), params);
    expect(res.status).toBe(403);
    expect(mocks.getRepairAttempt).not.toHaveBeenCalled();
  });
});
