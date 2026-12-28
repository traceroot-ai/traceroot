/**
 * Which repair actions the page may offer: the rollout switch, the member's role,
 * a demo viewer, an impersonating staff member, and the agent's operations. The
 * write routes refuse the same cases themselves (route.test.ts, approve/route.test.ts,
 * repair-writes.impersonation.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("next/server", () => ({ NextRequest: class {} }));
vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "test-secret-0123456789abcdef" } }));
const auth = vi.hoisted(() => ({ requireAuth: vi.fn(), requireProjectAccess: vi.fn() }));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: auth.requireAuth,
  requireProjectAccess: auth.requireProjectAccess,
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
  successResponse: (data: unknown, status = 200) => Response.json(data, { status }),
}));
const agent = vi.hoisted(() => ({ checkAgentOperations: vi.fn() }));
vi.mock("@/lib/repairs/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repairs/agent")>()),
  checkAgentOperations: agent.checkAgentOperations,
}));

import { supportRequest } from "@/lib/support/request-context";
import { GET } from "./route";

const params = { params: Promise.resolve({ projectId: "proj-1" }) };
const get = async (impersonating = false) => {
  const call = () => GET({} as never, params);
  const res = impersonating
    ? await supportRequest.run({ session: null, impersonation: { valid: true } as never }, call)
    : await call();
  return { status: res.status, body: await res.json() };
};

function member(role: string, workspaceId = "ws-1") {
  auth.requireProjectAccess.mockResolvedValue({
    project: { id: "proj-1", workspaceId, name: "p" },
    membership: { workspaceId, userId: "user-1", role },
  });
}

const allOps = { ok: true };

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "true");
  vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-1");
  auth.requireAuth.mockReset().mockResolvedValue({ user: { id: "user-1" } });
  auth.requireProjectAccess.mockReset();
  member("MEMBER");
  agent.checkAgentOperations.mockReset().mockResolvedValue(allOps);
});

describe("GET /api/projects/[projectId]/repair-attempts/availability", () => {
  it("offers every action to a member when repairs are on and the agent supports the journey", async () => {
    expect(await get()).toEqual({
      status: 200,
      body: {
        enabled: true,
        write: true,
        actions: { start: true, approve: true, cancel: true },
        reason: null,
      },
    });
    expect(agent.checkAgentOperations).toHaveBeenCalledTimes(1);
    expect(agent.checkAgentOperations).toHaveBeenCalledWith(
      { userId: "user-1", workspaceId: "ws-1" },
      ["check", "reproduce", "verify", "publish", "ci_status"],
    );
  });

  it("answers any member of the project, and passes the membership's refusal through", async () => {
    auth.requireProjectAccess.mockResolvedValueOnce({
      error: Response.json({ error: "Project not found" }, { status: 404 }),
    });
    expect((await get()).status).toBe(404);
    auth.requireAuth.mockResolvedValueOnce({
      error: Response.json({ error: "Unauthorized" }, { status: 401 }),
    });
    expect((await get()).status).toBe(401);
    expect(auth.requireProjectAccess).toHaveBeenLastCalledWith("user-1", "proj-1", undefined);
  });

  it("offers nothing while repairs are off for the project, without asking the agent", async () => {
    vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-other");
    expect((await get()).body).toEqual({
      enabled: false,
      write: true,
      actions: { start: false, approve: false, cancel: false },
      reason: "repairs_disabled",
    });
    vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-1");
    vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "false");
    expect((await get()).body.reason).toBe("repairs_disabled");
    expect(agent.checkAgentOperations).not.toHaveBeenCalled();
  });

  it.each([
    ["a viewer", () => member("VIEWER"), false],
    [
      "a demo viewer",
      () => (vi.stubEnv("DEMO_WORKSPACE_ID", "ws-demo"), member("MEMBER", "ws-demo")),
      false,
    ],
    ["an impersonating staff member", () => member("ADMIN"), true],
  ])("offers no write action to %s", async (_label, arrange, impersonating) => {
    arrange();
    expect((await get(impersonating)).body).toEqual({
      enabled: true,
      write: false,
      actions: { start: false, approve: false, cancel: false },
      reason: "read_only",
    });
    expect(agent.checkAgentOperations).not.toHaveBeenCalled();
  });

  it("lets an admin of the demo workspace write, like every other write route", async () => {
    vi.stubEnv("DEMO_WORKSPACE_ID", "ws-demo");
    member("ADMIN", "ws-demo");
    expect((await get()).body.write).toBe(true);
  });

  it("hides start on an agent missing a stage, and keeps approve while it can publish", async () => {
    agent.checkAgentOperations
      .mockResolvedValueOnce({ ok: false, reason: "agent_unsupported", detail: "no ci_status" })
      .mockResolvedValueOnce(allOps);
    expect((await get()).body).toEqual({
      enabled: true,
      write: true,
      actions: { start: false, approve: true, cancel: true },
      reason: "agent_unsupported",
    });
    expect(agent.checkAgentOperations).toHaveBeenLastCalledWith(
      { userId: "user-1", workspaceId: "ws-1" },
      ["publish"],
    );
  });

  it("hides start and approve while the agent is down, and keeps cancel, which needs no agent", async () => {
    agent.checkAgentOperations.mockResolvedValue({
      ok: false,
      reason: "agent_unavailable",
      detail: "unreachable",
    });
    expect((await get()).body).toEqual({
      enabled: true,
      write: true,
      actions: { start: false, approve: false, cancel: true },
      reason: "agent_unavailable",
    });
  });
});
