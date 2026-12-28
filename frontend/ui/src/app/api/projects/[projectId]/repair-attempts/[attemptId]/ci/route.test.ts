import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repairInputFromCheck, type RepairCiStatus } from "@traceroot/core/repair-attempts";
import { impersonationDenial } from "@/lib/support/policy";
import { readyCheck } from "@/lib/repairs/__tests__/fixtures";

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
  ...(await importOriginal<typeof import("@traceroot/core/repair-attempts")>()),
  getRepairAttempt: core.getRepairAttempt,
}));

const auth = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requireProjectAccess: vi.fn(),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: auth.requireAuth,
  requireProjectAccess: auth.requireProjectAccess,
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
  successResponse: (data: unknown, status = 200) => Response.json(data, { status }),
}));

import { GET } from "./route";

const COMMIT = "b".repeat(40);
const PR_URL = "https://github.com/acme/support-agent/pull/12";
const INPUT = repairInputFromCheck({
  source: { traceId: "trace_1", spanId: null, findingId: null, signalId: null },
  check: readyCheck(),
  originalCase: { id: "case_1", input: { q: "refund" }, expected: { tool: "refunds.create" } },
} as never);
const PUBLICATION = {
  version: 1,
  branch: "traceroot/repair/att_1",
  treeSha: "a".repeat(40),
  commitSha: COMMIT,
  ref: { name: "refs/heads/traceroot/repair/att_1", sha: COMMIT },
  pullRequest: { number: 12, url: PR_URL, headSha: COMMIT, baseRef: "main" },
  reconciled: [],
  updatedAt: "2026-12-27T12:00:00.000Z",
};
const CAPS = {
  repair: {
    protocol: 1,
    operations: ["check", "reproduce", "verify", "publish", "ci_status"],
    harnessVersions: ["1"],
    toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
    sandboxNode: "24.23.0",
  },
};

function agentStatus(over: Partial<RepairCiStatus> = {}): RepairCiStatus {
  return {
    protocol: 1,
    attemptId: "att_1",
    projectId: "proj-1",
    state: "passed",
    required: "required",
    green: true,
    reason: null,
    detail: "Every bound run passed",
    commitSha: COMMIT,
    pullRequest: { number: 12, url: PR_URL, state: "open", headSha: COMMIT },
    check: {
      workflowPath: INPUT.recipe.workflow.path,
      workflowId: INPUT.recipe.workflow.workflowId,
      jobName: INPUT.recipe.workflow.jobName,
    },
    runs: [],
    ignoredCheckRuns: 0,
    base: { pinned: INPUT.repository.baseSha, compared: null, moved: false },
    notes: [],
    checkedAt: "2026-12-27T12:00:00.000Z",
    ...over,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

async function call(attemptId = "att_1") {
  const res = (await GET({} as never, {
    params: Promise.resolve({ projectId: "proj-1", attemptId }),
  })) as Response;
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

function member(role: string, workspaceId = "ws-1") {
  auth.requireProjectAccess.mockResolvedValue({
    project: { id: "proj-1", workspaceId, name: "p" },
    membership: { workspaceId, userId: "user-1", role },
  });
}

beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", "ui-test-secret-0123456789abcdef");
  vi.stubEnv("AGENT_SERVICE_URL", "http://agent.test");
  auth.requireAuth.mockReset().mockResolvedValue({ user: { id: "user-1" } });
  auth.requireProjectAccess.mockReset();
  core.getRepairAttempt
    .mockReset()
    .mockResolvedValue({ id: "att_1", input: INPUT, publication: PUBLICATION });
  member("VIEWER");
  fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json(CAPS))
    .mockResolvedValueOnce(Response.json(agentStatus()));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GET /api/projects/[projectId]/repair-attempts/[attemptId]/ci", () => {
  it("returns the agent's status to any member, read for that member", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ status: agentStatus() });
    expect(auth.requireProjectAccess).toHaveBeenCalledWith("user-1", "proj-1", undefined);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("http://agent.test/api/v1/projects/proj-1/repair-attempts/att_1/ci");
    expect(init.headers["x-user-id"]).toBe("user-1");
    expect(init.headers["x-workspace-id"]).toBe("ws-1");
  });

  it("stays readable while the rollout switch is off", async () => {
    vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "false");
    expect((await call()).status).toBe(200);
  });

  it("refuses demo viewers and malformed ids, and reads another project's attempt as missing", async () => {
    vi.stubEnv("DEMO_WORKSPACE_ID", "ws-demo");
    member("VIEWER", "ws-demo");
    expect((await call()).status).toBe(403);
    member("VIEWER");
    expect((await call("../x")).status).toBe(400);
    core.getRepairAttempt.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["no publication", null],
    ["a branch but no pull request", { ...PUBLICATION, pullRequest: null }],
  ])("answers 409 for an attempt with %s, without asking the agent", async (_l, publication) => {
    core.getRepairAttempt.mockResolvedValue({ id: "att_1", input: INPUT, publication });
    const res = await call();
    expect(res.status).toBe(409);
    expect(res.data).toMatchObject({ reason: "not_published" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an agent that cannot read CI status",
      () => [Response.json({ repair: { ...CAPS.repair, operations: ["check"] } })],
      "agent_unsupported",
    ],
    [
      "an agent built before repairs",
      () => [new Response("", { status: 404 })],
      "agent_unsupported",
    ],
    [
      "an agent outage",
      () => [Response.json(CAPS), new Response("", { status: 502 })],
      "agent_unavailable",
    ],
    [
      "an answer for another attempt",
      () => [Response.json(CAPS), Response.json(agentStatus({ attemptId: "att_2" }))],
      "agent_answer_invalid",
    ],
    [
      "an answer for an older commit",
      () => [Response.json(CAPS), Response.json(agentStatus({ commitSha: "c".repeat(40) }))],
      "agent_answer_invalid",
    ],
    [
      "a green answer for a check no ruleset requires",
      () => [Response.json(CAPS), Response.json(agentStatus({ required: "unverified_classic" }))],
      "agent_answer_invalid",
    ],
  ])(
    "shows CI status unavailable, with the pull request's link, for %s",
    async (_l, answers, reason) => {
      fetchMock.mockReset();
      for (const answer of answers()) fetchMock.mockResolvedValueOnce(answer);
      const res = await call();
      expect(res.status).toBe(200);
      expect(res.data.status).toMatchObject({
        state: "unavailable",
        green: false,
        reason,
        pullRequest: { number: 12, url: PR_URL },
        commitSha: COMMIT,
      });
    },
  );

  it("shows CI status unavailable when the agent cannot be reached", async () => {
    fetchMock.mockReset().mockRejectedValue(new TypeError("fetch failed"));
    expect((await call()).data.status).toMatchObject({
      state: "unavailable",
      reason: "agent_unavailable",
      green: false,
    });
  });

  it("stays readable while impersonating, as every repair read does", () => {
    expect(
      impersonationDenial("/api/projects/proj-1/repair-attempts/att_1/ci", "GET", "support"),
    ).toBeNull();
  });
});
