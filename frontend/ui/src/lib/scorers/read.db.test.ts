import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { catalogId } from "./catalog";

const databaseUrl = process.env.TEST_DATABASE_URL;

async function setup() {
  vi.stubEnv("DATABASE_URL", databaseUrl);
  const { prisma } = await import("@traceroot/core");
  const read = await import("./read");
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const otherProject = randomUUID();
  const datasetId = randomUUID();
  const versionId = randomUUID();
  onTestFinished(async () => {
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.$disconnect();
    vi.unstubAllEnvs();
  });
  await prisma.workspace.create({
    data: {
      id: workspaceId,
      name: "Catalog isolated test",
      projects: {
        create: [
          { id: projectId, name: "First" },
          { id: otherProject, name: "Other" },
        ],
      },
    },
  });
  await prisma.dataset.create({ data: { id: datasetId, projectId, name: "Catalog fixture" } });
  await prisma.datasetVersion.create({
    data: { id: versionId, datasetId, projectId, versionNumber: 1, label: "v1" },
  });
  async function run(scorers: unknown, targetProject = projectId) {
    const evaluation = await prisma.evaluation.create({
      data: { projectId: targetProject, datasetId, name: "Scoring", evaluationKey: randomUUID() },
    });
    const value = await prisma.evaluationRun.create({
      data: {
        evaluationId: evaluation.id,
        projectId: targetProject,
        datasetId,
        datasetVersionId: versionId,
        runNumber: 1,
        candidateVersion: "candidate",
        scorers: scorers as never,
      },
    });
    const result = await prisma.evaluationResult.create({
      data: {
        runId: value.id,
        evaluationId: evaluation.id,
        projectId: targetProject,
        testCaseId: "case1",
        input: "{}",
        status: "failed",
      },
    });
    return { run: value, result };
  }
  return { prisma, read, workspaceId, projectId, otherProject, datasetId, versionId, run };
}

describe.skipIf(!databaseUrl)("source-aware scorer Postgres reads", () => {
  it("uses each run's definition owners, preserves false/zero and isolates projects", async () => {
    const { prisma, read, projectId, otherProject, run } = await setup();
    const descriptors = [
      {
        name: "grade",
        key: "judge",
        version: "v1",
        scorer_type: "code",
        source: "return 0",
        required_inputs: ["output", "expected"],
        emitted_metrics: [{ name: "quality" }, { name: "format" }],
      },
      {
        name: "second",
        key: "another",
        version: "v1",
        scorer_type: "code",
        emitted_metrics: [{ name: "quality" }],
      },
      { name: "unused", version: "v7" },
    ];
    const { result } = await run(descriptors);
    await prisma.score.createMany({
      data: [
        {
          resultId: result.id,
          projectId,
          scorerName: "quality",
          scorerVersion: "v1",
          numericValue: 0,
          passed: false,
        },
        {
          resultId: result.id,
          projectId,
          scorerName: "orphan",
          scorerVersion: "old",
          boolValue: false,
          error: "",
        },
      ],
    });
    // Malformed legacy manifests must not crash JSON-array projections.
    await run({ not: "an array" });
    await run([{ name: "secret-other-project", version: "v1" }], otherProject);
    const list = await read.readScorerCatalog(projectId, { limit: 100, source: "sdk" });
    expect(list.data.map((e) => e.key)).toEqual(
      expect.arrayContaining(["judge", "another", "unused", "orphan"]),
    );
    expect(list.data.some((e) => e.name === "secret-other-project")).toBe(false);
    expect(list.data.find((e) => e.key === "judge")?.versions[0].sourceCode).toBeNull();
    const detail = await read.readScorerDetail(projectId, "sdk", catalogId("judge"));
    expect(detail.data?.versions[0].sourceCode).toBe("return 0");
    expect(detail.data?.versions[0].metrics.map((m) => m.name)).toEqual(["quality", "format"]);
    expect(detail.data?.results[0]).toMatchObject({
      value: 0,
      passed: false,
      attribution: "ambiguous",
      definitionHash: null,
    });
    const orphan = await read.readScorerDetail(projectId, "sdk", catalogId("orphan", true));
    expect(orphan.data?.results[0]).toMatchObject({
      value: false,
      status: "errored",
      attribution: "missing",
    });
  });

  it("excludes hidden Loop sources, retains deleted captured source, and distinguishes raw detector polarity", async () => {
    const { prisma, read, projectId, workspaceId, versionId, run: createRun } = await setup();
    const user = await prisma.detector.create({
      data: {
        projectId,
        name: "Visible",
        template: "blank",
        prompt: "Check",
        outputSchema: [],
        owner: "user",
      },
    });
    const hidden = await prisma.detector.create({
      data: {
        projectId,
        name: "Hidden",
        template: "blank",
        prompt: "Loop",
        outputSchema: [],
        owner: "loop",
      },
    });
    const replayIds = new Map<string, string>();
    for (const detector of [user, hidden]) {
      const id = randomUUID();
      replayIds.set(detector.id, id);
      await prisma.$executeRaw`INSERT INTO detector_replay_runs
        (id,project_id,workspace_id,detector_id,detector_name,dataset_version_id,idempotency_key,request_hash,configuration_hash,configuration,status,created_by,create_time,update_time)
        VALUES (${id},${projectId},${workspaceId},${detector.id},${detector.name},${versionId},${id},'request','configuration',${JSON.stringify({ detector: { prompt: detector.prompt, detectionModel: "model" } })}::jsonb,'completed','test',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
      await prisma.$executeRaw`INSERT INTO detector_replay_cases (id,run_id,project_id,test_case_id,source_trace_id,status,decision,create_time)
        VALUES (${randomUUID()},${id},${projectId},'case1','trace&one','completed','{"identified":true,"summary":"Issue"}'::jsonb,CURRENT_TIMESTAMP)`;
    }
    await prisma.detector.delete({ where: { id: user.id } });
    const good = await createRun([{ name: "agreement", version: "1" }]);
    const bad = await createRun([{ name: "agreement", version: "1" }]);
    const gradingDataset = await prisma.dataset.create({
      data: { projectId, name: "Separate grading dataset" },
    });
    const gradingVersionId = randomUUID();
    await prisma.datasetVersion.create({
      data: {
        id: gradingVersionId,
        datasetId: gradingDataset.id,
        projectId,
        versionNumber: 1,
        label: "v1",
      },
    });
    const metadata = {
      replay_id: replayIds.get(user.id),
      detector_id: user.id,
      configuration_hash: "configuration",
      source_dataset_version_id: versionId,
    };
    await prisma.evaluationRun.update({
      where: { id: good.run.id },
      data: { datasetId: gradingDataset.id, datasetVersionId: gradingVersionId, metadata },
    });
    await prisma.evaluationRun.update({
      where: { id: bad.run.id },
      data: { metadata: { ...metadata, configuration_hash: "different" } },
    });
    const list = await read.readScorerCatalog(projectId, { limit: 100, source: "detector" });
    expect(list.data.map((e) => e.key)).toEqual([user.id]);
    const detail = await read.readScorerDetail(projectId, "detector", catalogId(user.id));
    expect(detail.data).toMatchObject({ sourceAvailable: false });
    expect(detail.data?.versions[0]).toMatchObject({
      provenance: "captured",
      definitionHash: "configuration",
    });
    expect(detail.data?.results[0]).toMatchObject({
      value: true,
      passed: null,
      status: "completed",
      attribution: "exact",
    });
    expect(detail.data?.usageLinks.find((l) => l.kind === "trace")?.href).toContain(
      "traceId=trace%26one",
    );
    const linkedRuns = detail.data?.usageLinks
      .filter((l) => l.kind === "evaluation")
      .map((l) => l.id);
    expect(linkedRuns).toContain(good.run.id);
    expect(linkedRuns).not.toContain(bad.run.id);
    expect(
      (await read.readScorerDetail(projectId, "detector", catalogId(hidden.id))).data,
    ).toBeUndefined();
  });

  it("reports truncated manifest history and pagination without claiming total project coverage", async () => {
    const { read, projectId, run } = await setup();
    await run(
      Array.from({ length: read.CATALOG_WINDOWS.definitions }, (_, i) => ({
        name: `definition-${i}`,
        version: "v1",
      })),
    );
    await run([{ name: "one-more", version: "v1" }]);
    const list = await read.readScorerCatalog(projectId, { limit: 10, source: "sdk" });
    expect(list.data).toHaveLength(10);
    expect(list.meta).toMatchObject({ windowed: true, readOnly: true });
    expect(list.meta.nextCursor).toBeTypeOf("string");
  });
});
