import { beforeEach, describe, expect, it, vi } from "vitest";
import { impersonationDenial } from "@/lib/support/policy";

// The shared support policy is covered in support/route-guard.test.ts; its decision
// for this path is checked at the bottom of this file.
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("next/server", () => ({ NextRequest: class {} }));

const core = vi.hoisted(() => ({ getRepairAttempt: vi.fn(), prisma: { marker: "prisma" } }));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: core.prisma,
}));
vi.mock("@traceroot/core/repair-attempts", async (importOriginal) => ({
  isRepairId: (await importOriginal<typeof import("@traceroot/core/repair-attempts")>()).isRepairId,
  getRepairAttempt: core.getRepairAttempt,
}));

const auth = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requireProjectAccess: vi.fn(),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: auth.requireAuth,
  requireProjectAccess: auth.requireProjectAccess,
  errorResponse: (error: string, status: number) => ({ status, data: { error } }),
  successResponse: (data: unknown, status = 200) => ({ status, data }),
}));

import { GET } from "./route";

const ATTEMPT = {
  id: "att_1",
  projectId: "proj-1",
  state: "reproduced",
  receipts: [{ kind: "original_case", sha256: "a".repeat(64), expired: false }],
  approval: { ready: false, blockers: ["not_awaiting_approval"] },
};

function call(attemptId = "att_1", projectId = "proj-1") {
  return GET({} as never, {
    params: Promise.resolve({ projectId, attemptId }),
  }) as unknown as Promise<{
    status: number;
    data: Record<string, unknown>;
  }>;
}

function member(role: string, workspaceId = "ws-1") {
  auth.requireProjectAccess.mockResolvedValue({
    project: { id: "proj-1", workspaceId, name: "p" },
    membership: { workspaceId, userId: "user-1", role },
  });
}

beforeEach(() => {
  vi.unstubAllEnvs();
  auth.requireAuth.mockReset().mockResolvedValue({ user: { id: "user-1" } });
  auth.requireProjectAccess.mockReset();
  core.getRepairAttempt.mockReset().mockResolvedValue(ATTEMPT);
  member("VIEWER");
});

describe("GET /api/projects/[projectId]/repair-attempts/[attemptId]", () => {
  it("returns the attempt to a VIEWER, read through its own project", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ attempt: ATTEMPT });
    // Any member: no minimum role is asked for.
    expect(auth.requireProjectAccess).toHaveBeenCalledWith("user-1", "proj-1", undefined);
    expect(core.getRepairAttempt).toHaveBeenCalledWith(core.prisma, {
      projectId: "proj-1",
      attemptId: "att_1",
    });
  });

  it.each(["MEMBER", "ADMIN"])("returns the attempt to a %s too", async (role) => {
    member(role);
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ attempt: ATTEMPT });
  });

  it("stays readable while the rollout switch is off", async () => {
    vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "false");
    vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "");
    expect((await call()).status).toBe(200);
  });

  it("passes through an unauthenticated caller's 401", async () => {
    auth.requireAuth.mockResolvedValue({ error: { status: 401, data: { error: "Unauthorized" } } });
    expect((await call()).status).toBe(401);
    expect(core.getRepairAttempt).not.toHaveBeenCalled();
  });

  it("answers 404 for a soft-deleted or unknown project, from the project check", async () => {
    // requireProjectAccess looks the project up with deleteTime: null.
    auth.requireProjectAccess.mockResolvedValue({
      error: { status: 404, data: { error: "Project not found" } },
    });
    expect((await call()).status).toBe(404);
    expect(core.getRepairAttempt).not.toHaveBeenCalled();
  });

  it("answers 403 to a non-member, from the project check", async () => {
    auth.requireProjectAccess.mockResolvedValue({
      error: { status: 403, data: { error: "Not a member of this workspace" } },
    });
    expect((await call()).status).toBe(403);
    expect(core.getRepairAttempt).not.toHaveBeenCalled();
  });

  it("refuses demo viewers, but not the demo workspace's admins", async () => {
    vi.stubEnv("DEMO_WORKSPACE_ID", "ws-demo");
    member("VIEWER", "ws-demo");
    const denied = await call();
    expect(denied.status).toBe(403);
    expect(denied.data).toEqual({ error: "Not available in the demo workspace" });
    expect(core.getRepairAttempt).not.toHaveBeenCalled();

    member("ADMIN", "ws-demo");
    expect((await call()).status).toBe(200);
  });

  it("answers 404 for another project's attempt: the read is scoped to the URL's project", async () => {
    // getRepairAttempt filters on projectId and the project's deleteTime, so an
    // attempt id from another project reads as missing (covered on Postgres in
    // core's repair-attempts.db.test.ts).
    core.getRepairAttempt.mockResolvedValue(null);
    const res = await call("att_of_proj_2");
    expect(res.status).toBe(404);
    expect(res.data).toEqual({ error: "Repair attempt not found" });
    expect(core.getRepairAttempt).toHaveBeenCalledWith(core.prisma, {
      projectId: "proj-1",
      attemptId: "att_of_proj_2",
    });
  });

  it.each([".", "..", "a/b", "a".repeat(129), "has space"])(
    "refuses the attempt id %j before reading",
    async (attemptId) => {
      expect((await call(attemptId)).status).toBe(400);
      expect(core.getRepairAttempt).not.toHaveBeenCalled();
    },
  );
});

describe("support impersonation on this route", () => {
  const path = "/api/projects/proj-1/repair-attempts/att_1";

  it("allows reads, like other project reads", () => {
    expect(impersonationDenial(path, "GET", "support")).toBeNull();
    expect(impersonationDenial(path, "GET", "admin")).toBeNull();
  });

  it("refuses writes to support and admin staff alike", () => {
    for (const role of ["support", "admin"]) {
      expect(impersonationDenial(path, "POST", role)).toMatch(/members themselves/);
    }
  });
});
