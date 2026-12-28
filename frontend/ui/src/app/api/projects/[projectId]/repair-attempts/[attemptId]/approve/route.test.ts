/**
 * The approve route as a handler: who may approve, the rollout switch, the body
 * bound, and how each outcome of the attempt store is answered. The support policy
 * around it is covered with the real route guard in
 * repair-writes.impersonation.test.ts; the approval's own rules in core's
 * approval.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("next/server", () => ({ NextRequest: class {} }));
vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "test-secret-0123456789abcdef" } }));

const core = vi.hoisted(() => ({ prisma: { marker: "prisma" } }));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: core.prisma,
}));
const repair = vi.hoisted(() => ({ approveRepairAttempt: vi.fn() }));
vi.mock("@traceroot/core/repair-attempts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core/repair-attempts")>()),
  ...repair,
}));
const auth = vi.hoisted(() => ({ requireAuth: vi.fn(), requireProjectAccess: vi.fn() }));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: auth.requireAuth,
  requireProjectAccess: auth.requireProjectAccess,
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
}));

const agent = vi.hoisted(() => ({ checkAgentOperations: vi.fn() }));
vi.mock("@/lib/repairs/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repairs/agent")>()),
  checkAgentOperations: agent.checkAgentOperations,
}));

import { Role } from "@traceroot/core";
import { REPAIR_APPROVE_BODY_MAX_BYTES } from "@traceroot/core/repair-attempts";
import { POST } from "./route";

const SEAL = "c".repeat(64);
const BODY = { rowVersion: 7, seal: SEAL, sessionId: null };
const APPROVAL = {
  version: 1,
  actorUserId: "user-1",
  approvedAt: "2026-12-27T12:00:00.000Z",
  approvedRowVersion: 7,
  sessionId: null,
  binding: { seal: SEAL },
};

const post = (body: unknown, attemptId = "att_1") =>
  POST(
    new Request(`http://localhost/api/projects/proj-1/repair-attempts/${attemptId}/approve`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }) as never,
    { params: Promise.resolve({ projectId: "proj-1", attemptId }) },
  );

function member(role: string, workspaceId = "ws-1") {
  auth.requireProjectAccess.mockResolvedValue({
    project: { id: "proj-1", workspaceId, name: "p" },
    membership: { workspaceId, userId: "user-1", role },
  });
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "true");
  vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-1");
  auth.requireAuth.mockReset().mockResolvedValue({ user: { id: "user-1" } });
  auth.requireProjectAccess.mockReset();
  member("MEMBER");
  repair.approveRepairAttempt
    .mockReset()
    .mockResolvedValue({ ok: true, approval: APPROVAL, rowVersion: 8 });
  agent.checkAgentOperations.mockReset().mockResolvedValue({ ok: true });
});

describe("POST /api/projects/[projectId]/repair-attempts/[attemptId]/approve", () => {
  it("records the signed-in member's approval of the result the page showed", async () => {
    const res = await post({ ...BODY, sessionId: "s1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      attempt: {
        attemptId: "att_1",
        state: "awaiting_approval",
        statusPath: "/api/projects/proj-1/repair-attempts/att_1",
      },
      approval: APPROVAL,
      rowVersion: 8,
    });
    expect(auth.requireProjectAccess).toHaveBeenCalledWith("user-1", "proj-1", Role.MEMBER);
    // The actor is the signed-in user, never anything the body says.
    expect(repair.approveRepairAttempt).toHaveBeenCalledWith(core.prisma, {
      projectId: "proj-1",
      attemptId: "att_1",
      actorUserId: "user-1",
      request: { ...BODY, sessionId: "s1" },
    });
  });

  it("asks the agent, as the member, whether it can publish before recording anything", async () => {
    await post(BODY);
    expect(agent.checkAgentOperations).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", workspaceId: "ws-1" }),
      ["publish"],
    );
  });

  it.each(["agent_unsupported", "agent_unavailable"])(
    "refuses with 503 and writes nothing when the agent is %s",
    async (reason) => {
      agent.checkAgentOperations.mockResolvedValue({ ok: false, reason, detail: "no publish" });
      const res = await post(BODY);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "unavailable", reason, detail: "no publish" });
      expect(repair.approveRepairAttempt).not.toHaveBeenCalled();
    },
  );

  it("refuses an unauthenticated caller with 401 before anything else", async () => {
    auth.requireAuth.mockResolvedValue({
      error: Response.json({ error: "Unauthorized" }, { status: 401 }),
    });
    expect((await post(BODY)).status).toBe(401);
    expect(repair.approveRepairAttempt).not.toHaveBeenCalled();
  });

  it("refuses a viewer, and passes a cross-project 404 through", async () => {
    auth.requireProjectAccess.mockResolvedValueOnce({
      error: Response.json({ error: "Forbidden" }, { status: 403 }),
    });
    expect((await post(BODY)).status).toBe(403);
    auth.requireProjectAccess.mockResolvedValueOnce({
      error: Response.json({ error: "Project not found" }, { status: 404 }),
    });
    expect((await post(BODY)).status).toBe(404);
    expect(repair.approveRepairAttempt).not.toHaveBeenCalled();
  });

  it("refuses a demo viewer", async () => {
    vi.stubEnv("DEMO_WORKSPACE_ID", "ws-demo");
    member("VIEWER", "ws-demo");
    expect((await post(BODY)).status).toBe(403);
    expect(repair.approveRepairAttempt).not.toHaveBeenCalled();
  });

  it("is refused while repairs are off for the project", async () => {
    vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-other");
    const res = await post(BODY);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Repairs are not enabled for this project" });
    vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-1");
    vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "false");
    expect((await post(BODY)).status).toBe(403);
    expect(repair.approveRepairAttempt).not.toHaveBeenCalled();
  });

  it("refuses an invalid attempt id, invalid JSON and an oversized body before the store", async () => {
    expect((await post(BODY, "..")).status).toBe(400);
    expect((await post("{not json")).status).toBe(400);
    const big = { ...BODY, sessionId: "x".repeat(REPAIR_APPROVE_BODY_MAX_BYTES) };
    expect((await post(big)).status).toBe(413);
    expect(repair.approveRepairAttempt).not.toHaveBeenCalled();
  });

  it.each([
    [{ reason: "invalid_request", issues: ["seal: required"] }, 400],
    [{ reason: "not_found" }, 404],
    [{ reason: "session_not_found" }, 404],
    [{ reason: "forbidden" }, 403],
    [{ reason: "already_approved" }, 409],
    [{ reason: "not_awaiting_approval" }, 409],
    [{ reason: "stale" }, 409],
    [{ reason: "proof_changed" }, 409],
    [{ reason: "not_ready", blockers: ["evidence_expired"] }, 409],
  ])("answers %j with %i", async (failure, status) => {
    repair.approveRepairAttempt.mockResolvedValue({ ok: false, ...failure });
    const res = await post(BODY);
    expect(res.status).toBe(status);
    const body = await res.json();
    if (status === 409) expect(body.reason).toBe(failure.reason);
    if ("blockers" in failure) expect(body.blockers).toEqual(failure.blockers);
    if ("issues" in failure) expect(body.issues).toEqual(failure.issues);
  });
});
