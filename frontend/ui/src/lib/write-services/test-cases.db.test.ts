/**
 * Concurrent saves of one trace span on PostgreSQL. Two publishes that both read
 * the same current version race to insert the next version number; the loser's
 * transaction rolls back and its one retry finds the winner's case. The trace
 * store is a stubbed `fetch`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.TEST_DATABASE_URL;
const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));

vi.mock("@traceroot/core", async (load) => {
  const actual = await load<typeof import("@traceroot/core")>();
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://unused/unused");
  state.db = new actual.PrismaClient({ datasourceUrl: url.toString() });
  return { ...actual, prisma: state.db };
});
vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "test-internal-secret" } }));

import { isLostPublishRace } from "@/lib/eval/append-test-case";
import { saveTraceAsTestCase } from "./test-cases";

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Holds every span read until `size` of them are waiting, so concurrent saves
 * reach their publish together instead of one finishing before the next starts.
 */
let barrier = { size: 1, waiting: [] as (() => void)[] };
async function arrive() {
  await new Promise<void>((release) => {
    barrier.waiting.push(release);
    if (barrier.waiting.length >= barrier.size) for (const r of barrier.waiting.splice(0)) r();
  });
}

/** One trace with a root span, freshly started. */
async function traceStore(url: string | URL) {
  const path = new URL(String(url)).pathname;
  if (path.endsWith("/io")) {
    await arrive();
    return json({
      span_id: "sp_root",
      trace_id: "tr_1",
      input: "Where is my refund?",
      output: "x",
    });
  }
  return json({
    trace_id: "tr_1",
    trace_start_time: new Date().toISOString(),
    spans: [{ span_id: "sp_root", parent_span_id: null, name: "agent", span_kind: "AGENT" }],
  });
}

describe.skipIf(!databaseUrl)("saveTraceAsTestCase on PostgreSQL", () => {
  let suffix: string;
  let userId: string;
  let workspaceId: string;
  let projectId: string;
  let datasetId: string;

  beforeEach(async () => {
    vi.stubGlobal("fetch", vi.fn(traceStore));
    barrier = { size: 1, waiting: [] };
    suffix = crypto.randomUUID();
    userId = `save-trace-user-${suffix}`;
    workspaceId = `save-trace-ws-${suffix}`;
    projectId = `save-trace-proj-${suffix}`;
    datasetId = `save-trace-ds-${suffix}`;
    await state.db.user.create({
      data: { id: userId, email: `${suffix}@example.test`, name: "Member", emailVerified: true },
    });
    await state.db.workspace.create({
      data: {
        id: workspaceId,
        name: "Save trace test workspace",
        billingPlan: "pro",
        members: { create: { id: crypto.randomUUID(), userId, role: "MEMBER" } },
        projects: { create: { id: projectId, name: "Save trace test project" } },
      },
    });
    await state.db.dataset.create({
      data: { id: datasetId, projectId, name: `support-${suffix}`, key: `support-${suffix}` },
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await state.db.dataset.deleteMany({ where: { projectId } });
    await state.db.auditLog.deleteMany({ where: { projectId } });
    await state.db.workspace.deleteMany({ where: { id: workspaceId } });
    await state.db.user.deleteMany({ where: { id: userId } });
  });

  afterAll(async () => {
    await state.db?.$disconnect();
  });

  const save = () =>
    saveTraceAsTestCase({
      actorUserId: userId,
      projectId,
      datasetId,
      traceId: "tr_1",
      provenance: { transport: "public-api" },
    });

  it("keeps exactly one case and one new version when the same span is saved twice at once", async () => {
    // A first case so both saves branch off a real current version.
    const first = await saveTraceAsTestCase({
      actorUserId: userId,
      projectId,
      datasetId,
      traceId: "tr_seed",
      spanId: "sp_root",
      provenance: { transport: "public-api" },
    });
    expect(first).toMatchObject({ ok: true, created: true, data: { versionNumber: 1 } });

    barrier.size = 2;
    const results = await Promise.all([save(), save()]);

    for (const r of results) expect(r.ok).toBe(true);
    const ok = results.flatMap((r) => (r.ok ? [r] : []));
    expect(ok.map((r) => r.created).sort()).toEqual([false, true]);
    // Both answer the one case, in the one version that holds it.
    expect(new Set(ok.map((r) => r.data.testCase.testCaseId)).size).toBe(1);
    expect(new Set(ok.map((r) => r.data.datasetVersionId)).size).toBe(1);
    expect(ok[0].data.versionNumber).toBe(2);
    for (const r of ok) {
      expect(r.data.dataset).toEqual({ id: datasetId, name: `support-${suffix}` });
    }

    const versions = await state.db.datasetVersion.findMany({ where: { datasetId } });
    expect(versions.map((v) => v.versionNumber).sort()).toEqual([1, 2]);
    const dataset = await state.db.dataset.findUniqueOrThrow({ where: { id: datasetId } });
    const current = await state.db.testCase.findMany({
      where: { datasetVersionId: dataset.currentVersionId! },
    });
    expect(current.filter((c) => c.sourceTraceId === "tr_1")).toHaveLength(1);
    expect(current).toHaveLength(2);
    expect(current.every((c) => c.expected === null)).toBe(true);
  });

  it("recognizes PostgreSQL's errors for a version number or version id already taken", async () => {
    const version = (id: string, versionNumber: number) => ({
      id,
      datasetId,
      projectId,
      versionNumber,
      label: `v${versionNumber}`,
    });
    await state.db.datasetVersion.create({ data: version(`dv-${suffix}`, 1) });

    const sameNumber = await state.db.datasetVersion
      .create({ data: version(`dv-other-${suffix}`, 1) })
      .catch((e: unknown) => e);
    const sameId = await state.db.datasetVersion
      .create({ data: version(`dv-${suffix}`, 2) })
      .catch((e: unknown) => e);

    expect(isLostPublishRace(sameNumber)).toBe(true);
    expect(isLostPublishRace(sameId)).toBe(true);
  });

  it("keeps one case when the same span is saved four times at once on an empty dataset", async () => {
    barrier.size = 4;
    const results = await Promise.all([save(), save(), save(), save()]);

    // Each loser fails once the winner commits, so its retry already sees the winner's case.
    for (const r of results) expect(r.ok).toBe(true);
    const ok = results.flatMap((r) => (r.ok ? [r] : []));
    expect(ok.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(ok.map((r) => r.data.testCase.testCaseId)).size).toBe(1);

    const versions = await state.db.datasetVersion.findMany({ where: { datasetId } });
    expect(versions).toHaveLength(1);
    const cases = await state.db.testCase.findMany({ where: { datasetId } });
    expect(cases).toHaveLength(1);
  });
});
