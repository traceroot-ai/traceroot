import { expect, it, vi, beforeEach } from "vitest";
import { firstLoopTarget } from "./first-loop";
vi.mock("@/lib/demo-workspace", () => ({ userMembershipWhere: () => ({ userId: "u" }) }));
const db = vi.hoisted(() => ({
  project: { findMany: vi.fn(), findFirst: vi.fn() },
  aISession: { findFirst: vi.fn() },
}));
vi.mock("@traceroot/core", async (original) => ({
  ...(await original<typeof import("@traceroot/core")>()),
  prisma: db,
  isBillingEnabled: () => true,
  isLoopRunBlocked: (_: string, n: number) => n >= 999,
}));
vi.mock("@traceroot/core/loops", () => ({
  LOOP_LIMITS: { runsPerProjectPerDay: 24, loopsPerProject: 5 },
  countProjectLoopRunsSince: vi.fn(),
  countFreeLoopRunsUsed: vi.fn(),
}));
import { countProjectLoopRunsSince, countFreeLoopRunsUsed } from "@traceroot/core/loops";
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
it("blocks any run or exhausted allowance", async () => {
  db.project.findFirst.mockResolvedValueOnce({ id: "p" });
  expect(await target()).toBeUndefined();
  vi.mocked(countProjectLoopRunsSince).mockResolvedValueOnce(24);
  expect(await target()).toBeUndefined();
  vi.mocked(countFreeLoopRunsUsed).mockResolvedValueOnce(999);
  expect(await target()).toBeUndefined();
});

it("counts every trigger and retained session without a metering or live-run filter", async () => {
  db.project.findMany.mockResolvedValue([project("p"), project("other")]);
  db.aISession.findFirst.mockResolvedValueOnce({ id: "unmetered" });
  expect(await target()).toBeUndefined();
  const projectId = { in: ["p", "other"] };
  expect(db.project.findFirst).toHaveBeenCalledWith({
    where: { id: projectId, OR: [{ hasDeletedLoopRuns: true }, { loopRuns: { some: {} } }] },
    select: { id: true },
  });
  expect(db.aISession.findFirst).toHaveBeenCalledWith({
    where: { projectId, messages: { some: { kind: "loop" } } },
    select: { id: true },
  });
});

it("counts history from a deleted project, and never offers that project", async () => {
  const gone = { ...project("gone"), deleteTime: new Date() };
  db.project.findMany.mockImplementation(async ({ where }) =>
    "deleteTime" in where ? [project("p")] : [gone, project("p")],
  );
  // Never a destination.
  expect((await target())?.url).toMatch(/\/p\/loops\/new/);
  // Its runs and sessions still count.
  const ran = async ({
    where,
  }: {
    where: { id?: { in: string[] }; projectId?: { in: string[] } };
  }) => ((where.id ?? where.projectId)!.in.includes("gone") ? { id: "gone" } : null);
  db.project.findFirst.mockImplementation(ran);
  expect(await target()).toBeUndefined();
  db.project.findFirst.mockResolvedValue(null);
  db.aISession.findFirst.mockImplementation(ran);
  expect(await target()).toBeUndefined();
});
