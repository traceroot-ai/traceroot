import { expect, it, vi, beforeEach } from "vitest";
import { firstLoopTarget } from "./first-loop";
vi.mock("@/lib/demo-workspace", () => ({ userMembershipWhere: () => ({ userId: "u" }) }));
const db = vi.hoisted(() => ({
  project: { findMany: vi.fn() },
  loopRun: { findFirst: vi.fn() },
  aISession: { findFirst: vi.fn() },
}));
vi.mock("@traceroot/core", async (original) => ({
  ...(await original<typeof import("@traceroot/core")>()),
  prisma: db,
  isBillingEnabled: () => true,
  isLoopRunBlocked: (_: string, n: number) => n >= 999,
}));
vi.mock("@traceroot/core/loops", async (original) => ({
  ...(await original<typeof import("@traceroot/core/loops")>()),
  countProjectLoopRunsSince: vi.fn(),
  countFreeLoopRunsUsed: vi.fn(),
}));
import {
  FIRST_LOOK,
  countProjectLoopRunsSince,
  countFreeLoopRunsUsed,
} from "@traceroot/core/loops";
const project = (id: string, ...statuses: string[]) => ({
  id,
  firstTraceReceiveTime: new Date(0),
  workspaceId: "w",
  workspace: { members: [{ role: "MEMBER" }], billingPlan: "free" },
  loops: statuses.map((status, i) => ({ status, id: String(i) })),
});
const target = () => firstLoopTarget("u", new Date(), "https://example.test");
beforeEach(() => {
  vi.resetAllMocks();
  db.project.findMany.mockResolvedValue([project("p")]);
  vi.mocked(countProjectLoopRunsSince).mockResolvedValue(0);
  vi.mocked(countFreeLoopRunsUsed).mockResolvedValue(0);
});
it("chooses one actionable destination", async () => {
  expect((await target())?.url).toMatch(/p\/loops\/new\?from=next-steps$/);
  db.project.findMany.mockResolvedValue([project("a"), project("b", "paused", "active")]);
  expect((await target())?.url).toMatch(/b\/loops\/1$/);
  db.project.findMany.mockResolvedValue([project("p", ...Array(5).fill("active"))]);
  expect((await target())?.url).toMatch(/p\/loops$/);
  const viewer = project("viewer", "active");
  viewer.workspace.members[0].role = "VIEWER";
  db.project.findMany.mockResolvedValue([viewer, project("p", "paused")]);
  expect(await target()).toBeUndefined();
});
it("blocks prior user runs or exhausted allowance", async () => {
  db.loopRun.findFirst.mockResolvedValueOnce({ id: "r" });
  expect(await target()).toBeUndefined();
  vi.mocked(countProjectLoopRunsSince).mockResolvedValueOnce(24);
  expect(await target()).toBeUndefined();
  vi.mocked(countFreeLoopRunsUsed).mockResolvedValueOnce(999);
  expect(await target()).toBeUndefined();
});

const automatic = (status: string) => ({
  ...project("p"),
  loops: [
    {
      id: "look",
      status: "paused",
      createdBy: FIRST_LOOK.actor,
      userTouchTime: null as Date | null,
      runs: [{ id: "r", status, projectId: "p", sessionId: "s" as string | null }],
    },
  ],
});

it.each(["succeeded", "quiet"])("links the %s First look in the right project", async (status) => {
  db.project.findMany.mockResolvedValue([project("other"), automatic(status)]);
  expect(await target()).toEqual({
    kind: "first_look",
    url: "https://example.test/projects/p/loops/look?run=r",
    setupUrl: "https://example.test/projects/p/loops/new?from=next-steps",
  });
});

it.each(["pending", "running", "skipped_no_traces", "failed", "timed_out"])(
  "does not send an invitation instead of a %s First look",
  async (status) => {
    db.project.findMany.mockResolvedValue([automatic(status), project("other")]);
    expect(await target()).toBeUndefined();
  },
);

it("requires a viewable result, permission and room for a personal Loop", async () => {
  const p = automatic("quiet");
  const loop = p.loops[0];
  const run = loop.runs[0];
  db.project.findMany.mockResolvedValue([p]);
  vi.mocked(countFreeLoopRunsUsed).mockResolvedValueOnce(999);
  expect(await target()).toBeUndefined();
  p.workspace.members[0].role = "VIEWER";
  expect(await target()).toBeUndefined();
  p.workspace.members[0].role = "MEMBER";
  run.projectId = "other";
  expect(await target()).toBeUndefined();
  run.projectId = p.id;
  run.sessionId = null;
  expect(await target()).toBeUndefined();
  run.sessionId = "s";
  loop.userTouchTime = new Date();
  expect(await target()).toBeUndefined();
  loop.userTouchTime = null;
  loop.status = "active";
  expect(await target()).toBeUndefined();
  loop.status = "paused";
  expect((await target())?.kind).toBe("first_look");
  db.project.findMany.mockResolvedValue([p, project("other", "paused")]);
  expect(await target()).toBeUndefined();
});
