import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { captureDetectorReplayConfiguration, hashReplayConfiguration } from "../detector-replay.ts";

const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (null as never);
const suffix = Math.random().toString(36).slice(2);
const workspaceId = `w_replay_${suffix}`;
const projectId = `p_replay_${suffix}`;
const otherProjectId = `p_other_replay_${suffix}`;
const versionId = `dv_replay_${suffix}`;
const config = captureDetectorReplayConfiguration({
  id: "detector",
  name: "criterion",
  prompt: "Find errors",
  outputSchema: [],
});
let runId: string;
let caseId: string;

describe.skipIf(!url)("detector replay persistence on Postgres", () => {
  beforeAll(async () => {
    await db.workspace.create({ data: { id: workspaceId, name: "Replay constraint test" } });
    await db.project.createMany({
      data: [projectId, otherProjectId].map((id) => ({ id, workspaceId, name: id })),
    });
    const dataset = await db.dataset.create({ data: { projectId, name: "Frozen traces" } });
    await db.datasetVersion.create({
      data: { id: versionId, datasetId: dataset.id, projectId, versionNumber: 1, label: "v1" },
    });
    const run = await db.detectorReplayRun.create({
      data: {
        projectId,
        workspaceId,
        detectorId: "detector",
        detectorName: "criterion",
        datasetVersionId: versionId,
        idempotencyKey: "request",
        requestHash: "request-hash",
        configurationHash: hashReplayConfiguration(config),
        configuration: config,
        createdBy: "member",
      },
    });
    runId = run.id;
    const replayCase = await db.detectorReplayCase.create({
      data: { runId, projectId, testCaseId: "case-1", inputHash: "input" },
    });
    caseId = replayCase.id;
    await db.detectorReplayUsage.create({
      data: { id: `usage_${suffix}`, workspaceId, projectId, caseId, accountedAt: new Date() },
    });
  });
  afterAll(async () => {
    await db.workspace.delete({ where: { id: workspaceId } });
    await db.$disconnect();
  });

  it("enforces project-scoped dataset/run/case ownership in the database", async () => {
    await expect(
      db.detectorReplayRun.create({
        data: {
          projectId: otherProjectId,
          workspaceId,
          detectorId: "detector",
          detectorName: "criterion",
          datasetVersionId: versionId,
          idempotencyKey: "wrong-project",
          requestHash: "request-hash",
          configurationHash: "hash",
          configuration: {},
          createdBy: "member",
        },
      }),
    ).rejects.toThrow();
    await expect(
      db.detectorReplayCase.create({
        data: { runId, projectId: otherProjectId, testCaseId: "wrong-project" },
      }),
    ).rejects.toThrow();
    await expect(
      db.detectorReplayUsage.create({
        data: {
          id: `duplicate_${suffix}`,
          workspaceId,
          projectId,
          caseId,
          accountedAt: new Date(),
        },
      }),
    ).rejects.toThrow();
  });

  it("allows progress but rejects editing a captured configuration, evidence identity or final result", async () => {
    await db.detectorReplayRun.update({ where: { id: runId }, data: { status: "running" } });
    await expect(
      db.detectorReplayRun.update({
        where: { id: runId },
        data: { configuration: { changed: true } },
      }),
    ).rejects.toThrow();
    await expect(
      db.detectorReplayCase.update({ where: { id: caseId }, data: { inputHash: "changed" } }),
    ).rejects.toThrow();
    await db.detectorReplayCase.update({
      where: { id: caseId },
      data: { status: "completed", decision: { identified: false }, completedAt: new Date() },
    });
    await expect(
      db.detectorReplayCase.update({
        where: { id: caseId },
        data: { decision: { identified: true } },
      }),
    ).rejects.toThrow();
  });

  it("pins dataset versions and preserves only minimal accounting when evidence/project is removed", async () => {
    await expect(db.datasetVersion.delete({ where: { id: versionId } })).rejects.toThrow();
    await db.detectorReplayUsage.update({
      where: { caseId },
      data: {
        state: "known",
        usedInference: true,
        completed: true,
        inputTokens: 12,
        outputTokens: 2,
        cost: 0.01,
      },
    });
    await expect(
      db.detectorReplayUsage.update({ where: { caseId }, data: { cost: 0 } }),
    ).rejects.toThrow();
    await db.project.delete({ where: { id: projectId } });
    expect(await db.detectorReplayRun.findUnique({ where: { id: runId } })).toBeNull();
    expect(await db.detectorReplayCase.findUnique({ where: { id: caseId } })).toBeNull();
    expect(await db.detectorReplayUsage.findUnique({ where: { caseId } })).toMatchObject({
      workspaceId,
      projectId,
      state: "known",
      inputTokens: 12,
    });
  });
});
