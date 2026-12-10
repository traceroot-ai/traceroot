// The repair write routes behind the real support route guard: support staff are
// read-only, so they can neither prepare, start nor cancel a repair; an admin
// impersonating a member is audited as pending before the start's first side
// effect. route.test.ts covers the handlers themselves.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const order: string[] = [];
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  context: vi.fn(),
  auditCreate: vi.fn(),
  auditUpdate: vi.fn(),
  projectFind: vi.fn(),
  createRepairAttempt: vi.fn(),
  writeRepairEvidence: vi.fn(),
  requestRepairAttemptCancel: vi.fn(),
  checkStartWithAgent: vi.fn(),
  checkRepairSource: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock("@/env", () => ({ env: {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/support/session", () => ({ impersonationContext: mocks.context }));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: {
    auditLog: { create: mocks.auditCreate, update: mocks.auditUpdate },
    project: { findUnique: mocks.projectFind },
  },
}));
vi.mock("@traceroot/core/repair-attempts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core/repair-attempts")>()),
  createRepairAttempt: mocks.createRepairAttempt,
  writeRepairEvidence: mocks.writeRepairEvidence,
  requestRepairAttemptCancel: mocks.requestRepairAttemptCancel,
}));
vi.mock("@/lib/repairs/start", () => ({
  checkStartWithAgent: mocks.checkStartWithAgent,
  checkRepairSource: mocks.checkRepairSource,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ user: { id: "customer" } }),
  requireProjectAccess: async () => ({
    project: { id: "proj-1", workspaceId: "ws-1", name: "p" },
    membership: { workspaceId: "ws-1", userId: "customer", role: "MEMBER" },
  }),
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
}));

import { prepareBody, readyCheck, startBody } from "@/lib/repairs/__tests__/fixtures";
import { POST as START } from "./route";
import { POST as PREPARE } from "./prepare/route";
import { POST as CANCEL } from "./[attemptId]/cancel/route";

const BASE = "http://localhost/api/projects/proj-1/repair-attempts";
const req = (path: string, body: unknown) =>
  new NextRequest(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body) });
const params = { params: Promise.resolve({ projectId: "proj-1" }) };
const cancelParams = { params: Promise.resolve({ projectId: "proj-1", attemptId: "att_1" }) };

function staff(role: "support" | "admin") {
  mocks.context.mockResolvedValue({
    valid: true,
    actor: { id: "staff", email: "staff@example.com", role },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  order.length = 0;
  vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "true");
  vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-1");
  mocks.session.mockResolvedValue({
    user: { id: "customer", email: "customer@example.com" },
    session: { id: "sid", impersonatedBy: "staff" },
  });
  mocks.projectFind.mockResolvedValue({ workspaceId: "ws-1" });
  mocks.auditCreate.mockImplementation(async () => {
    order.push("audit");
    return { id: "audit-1" };
  });
  mocks.auditUpdate.mockResolvedValue({});
  mocks.checkRepairSource.mockResolvedValue({ ok: true });
  mocks.checkStartWithAgent.mockImplementation(async () => {
    order.push("check");
    return { kind: "check", check: readyCheck() };
  });
  mocks.createRepairAttempt.mockImplementation(async () => {
    order.push("create");
    return {
      ok: true,
      created: true,
      attempt: { id: "att_1", projectId: "proj-1", state: "pending" },
    };
  });
  mocks.writeRepairEvidence.mockImplementation(async () => {
    order.push("evidence");
    return { created: true };
  });
  mocks.requestRepairAttemptCancel.mockResolvedValue({ ok: true, state: "blocked" });
});

describe("repair writes while impersonating", () => {
  it.each([
    ["prepare", () => PREPARE(req("/prepare", prepareBody()), params)],
    ["start", () => START(req("", startBody()), params)],
    ["cancel", () => CANCEL(req("/att_1/cancel", {}), cancelParams)],
  ])("refuses support staff on %s before anything runs", async (_name, call) => {
    staff("support");
    const res = await call();
    expect(res.status).toBe(403);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.checkStartWithAgent).not.toHaveBeenCalled();
    expect(mocks.createRepairAttempt).not.toHaveBeenCalled();
    expect(mocks.requestRepairAttemptCancel).not.toHaveBeenCalled();
  });

  it("records an admin's start as pending before its first side effect", async () => {
    staff("admin");
    const res = await START(req("", startBody()), params);
    expect(res.status).toBe(202);
    expect(order).toEqual(["audit", "check", "create", "evidence"]);
    expect(mocks.auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        operation: "impersonation.write",
        outcome: "pending",
        projectId: "proj-1",
        resourceId: "/api/projects/proj-1/repair-attempts",
      }),
    });
    expect(mocks.auditUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ outcome: "success" }) }),
    );
  });

  it("refuses every write once the impersonation has ended", async () => {
    mocks.context.mockResolvedValue({ valid: false, actor: null });
    expect((await START(req("", startBody()), params)).status).toBe(403);
    expect(mocks.createRepairAttempt).not.toHaveBeenCalled();
  });
});
