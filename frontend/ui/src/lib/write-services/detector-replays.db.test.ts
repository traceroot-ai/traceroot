import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@traceroot/core";
import { requestDetectorReplay, readDetectorReplay, replayCapacityUsed } from "./detector-replays";

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2);
const ws = `replay_api_ws_${suffix}`;
const user = `replay_api_user_${suffix}`;
const project = `replay_api_project_${suffix}`;
let detectorId: string;
let versionId: string;
const frozen = {
  trace_id: "trace-1",
  spans_jsonl: JSON.stringify({
    trace_id: "trace-1",
    span_id: "root",
    name: "agent",
    input: "task",
    output: "done",
  }),
  completeness: "complete",
};

describe("replay admission capacity arithmetic", () => {
  it("replaces cached replay usage rather than counting it twice, including unknown reservations", () => {
    expect(replayCapacityUsed({ detector: { scansRun: 50, replayScansRun: 20 } }, 25, 5)).toBe(60);
    expect(replayCapacityUsed(null, 2, 3)).toBe(5);
    expect(replayCapacityUsed({ detector: { scansRun: Number.NaN } }, 2, 3)).toBe(5);
  });
});

describe.skipIf(!url)("member-authorized replay admission on migrated Postgres", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== url)
      throw new Error("DATABASE_URL must equal isolated TEST_DATABASE_URL");
    process.env.DETECTOR_REPLAY_ENABLED = "true";
    process.env.ENABLE_BILLING = "true";
    await prisma.user.create({
      data: { id: user, email: `${suffix}@replay.invalid`, name: "Member" },
    });
    await prisma.workspace.create({ data: { id: ws, name: "Replay API", billingPlan: "free" } });
    await prisma.workspaceMember.create({
      data: { id: `member_${suffix}`, workspaceId: ws, userId: user, role: "MEMBER" },
    });
    await prisma.project.create({ data: { id: project, workspaceId: ws, name: "Replay API" } });
    const detector = await prisma.detector.create({
      data: {
        projectId: project,
        name: "Judge",
        template: "blank",
        prompt: "Find tool failures",
        outputSchema: [],
      },
    });
    detectorId = detector.id;
    const ds = await prisma.dataset.create({ data: { projectId: project, name: "Reviewed" } });
    const version = await prisma.datasetVersion.create({
      data: {
        id: `api_version_${suffix}`,
        projectId: project,
        datasetId: ds.id,
        versionNumber: 1,
        label: "reviewed",
      },
    });
    versionId = version.id;
    await prisma.testCase.createMany({
      data: [
        {
          projectId: project,
          datasetId: ds.id,
          datasetVersionId: version.id,
          testCaseId: "stable-client-case",
          input: JSON.stringify(frozen),
          expected: "HIDDEN_EXPECTED_LABEL",
        },
        {
          projectId: project,
          datasetId: ds.id,
          datasetVersionId: version.id,
          testCaseId: "partial",
          input: JSON.stringify({ ...frozen, completeness: "partial" }),
          expected: "HIDDEN_EXPECTED_LABEL",
        },
      ],
    });
  });
  afterAll(async () => {
    delete process.env.DETECTOR_REPLAY_ENABLED;
    await prisma.workspace.delete({ where: { id: ws } });
    await prisma.user.delete({ where: { id: user } });
    await prisma.$disconnect();
  });
  const submit = (key: string, overrides = {}) =>
    requestDetectorReplay({
      actorUserId: user,
      projectId: project,
      detectorId,
      datasetVersionId: versionId,
      idempotencyKey: key,
      ...overrides,
    });

  it("pins once, rejects key conflicts and omits reviewed labels from every retained replay field", async () => {
    const a = await submit("once");
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    await prisma.detector.update({
      where: { id: detectorId },
      data: { prompt: "Changed after capture" },
    });
    const b = await submit("once");
    expect(b).toMatchObject({ ok: true, created: false, data: a.data });
    expect(await submit("once", { datasetVersionId: "different" })).toMatchObject({
      ok: false,
      status: 409,
    });
    const row = await prisma.detectorReplayRun.findUniqueOrThrow({
      where: { id: a.data.replay_id },
      include: { cases: true },
    });
    expect(JSON.stringify(row)).not.toContain("HIDDEN_EXPECTED_LABEL");
    expect(row.cases.find((c) => c.testCaseId === "partial")?.status).toBe("unavailable");
    const page = await readDetectorReplay({
      actorUserId: user,
      projectId: project,
      replayId: row.id,
      limit: 1,
    });
    expect(page.ok).toBe(true);
    if (page.ok) expect(page.data.cases).toHaveLength(1);
  });

  it("denies outsiders and sources from another project", async () => {
    expect(await submit("outsider", { actorUserId: "not-a-member" })).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await submit("foreign", { detectorId: "foreign-detector" })).toMatchObject({
      ok: false,
      status: 404,
    });
    await prisma.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId: ws, userId: user } },
      data: { role: "VIEWER" },
    });
    try {
      expect(await submit("viewer")).toMatchObject({ ok: false, status: 403 });
    } finally {
      await prisma.workspaceMember.update({
        where: { workspaceId_userId: { workspaceId: ws, userId: user } },
        data: { role: "MEMBER" },
      });
    }
  });

  it("reserves capacity atomically against concurrent submissions", async () => {
    await prisma.detectorReplayRun.updateMany({
      where: { projectId: project },
      data: { status: "completed_with_errors" },
    });
    await prisma.detectorReplayUsage.updateMany({
      where: { workspaceId: ws, state: "reserved" },
      data: { state: "unknown" },
    });
    await prisma.detectorReplayCase.updateMany({
      where: { projectId: project, status: "queued" },
      data: { status: "errored", error: "Interrupted prior attempt", completedAt: new Date() },
    });
    await prisma.workspace.update({
      where: { id: ws },
      data: { currentUsage: { detector: { scansRun: 98, replayScansRun: 0 } } },
    });
    // One prior unknown attempt plus 98 production scans leaves exactly one slot.
    const outcomes = await Promise.all([submit("capacity-a"), submit("capacity-b")]);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        { ok: false, status: 409, error: "Detector allowance is fully used or reserved" },
      ]),
    );
    expect(outcomes.filter((v) => v.ok)).toHaveLength(1);
    expect(outcomes.filter((v) => !v.ok)).toHaveLength(1);
  });
});
