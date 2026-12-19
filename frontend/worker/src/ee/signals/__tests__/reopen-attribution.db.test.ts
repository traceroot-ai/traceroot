/**
 * Which build reopened a signal, against a real Postgres with the migrations
 * applied: a Loop's hits run through the signals round as the worker wires it,
 * a person resolves the signal through the status write, and the signal detail
 * and the digest read the attribution back. Only ClickHouse (the backend) is
 * faked. Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@traceroot/core";
import { createLoopWithDetector } from "@traceroot/core/loops";
import { getSignal, setSignalStatus } from "@traceroot/core/signals";
import type { AssignmentRow, SignalsBackend, WaitingHitRow } from "../backend-client.js";
import { buildSignalDigestEmail } from "../digest-render.js";
import { loadDigestInput, planSignalDigest, recordDigest } from "../digest.js";
import { startSettledRcas } from "../rca.js";
import { runAssignmentRound, type RoundDeps } from "../round.js";

const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (null as never);
const suffix = Math.random().toString(36).slice(2, 8);
const ids = { workspace: `w_attr_${suffix}`, project: `p_attr_${suffix}` };

const OLD = "a3f9c21e8b7d6054f1e2d3c4b5a69788f0e1d2c3"; // had the bug before the fix
const REGRESSED = "c58b0e4a1f2e3d4c5b6a79880f1e2d3c4b5a6978"; // brings it back
const LATER = "9d4e1f07b2c3a4958e6f7d8c9b0a1e2f3d4c5b6a"; // hits after the reopen

let seq = 0;

/** A Loop with RCA off, so its hits group by finding key with no model or embedding. */
function newLoop() {
  seq += 1;
  return db.$transaction((tx) =>
    createLoopWithDetector(tx, {
      projectId: ids.project,
      createdBy: "u1",
      name: `attribution ${seq}`,
      template: null,
      instructions: "look",
      schedule: { kind: "interval", intervalHours: 6 },
      dryRun: false,
      enableRca: false,
      lookbackHours: 24,
      model: null,
      provider: null,
      source: null,
      now: new Date(),
    }),
  );
}

/** One waiting hit of the Loop's finding, from a trace that ran `gitRef` and started at `startMs`. */
function hit(gitRef: string | null, startMs: number): WaitingHitRow {
  seq += 1;
  return {
    run_id: `run_${seq}_${suffix}`,
    trace_id: `trace_${seq}_${suffix}`,
    finding_id: `finding_${seq}_${suffix}`,
    timestamp_ms: startMs + 500,
    trace_start_ms: startMs,
    git_ref: gitRef,
    summary: "Payment tool times out",
    data: {
      loopFindingKey: "payment-timeout",
      title: "Payment tool times out and the agent reports success",
      covers: "Traces where the payment tool times out.",
    },
  };
}

/** Runs one signals round over `hits` for the Loop's detector, as the worker wires it. */
async function round(detectorId: string, ...hits: WaitingHitRow[]) {
  const waiting = [...hits];
  const backend: SignalsBackend = {
    // As the backend query does, only hits detected since the round's start time.
    waitingHits: async (_projectId, _detectorId, sinceMs) =>
      waiting.filter((w) => w.timestamp_ms >= sinceMs),
    writeAssignments: async (rows: AssignmentRow[]) => {
      for (const r of rows)
        waiting.splice(
          waiting.findIndex((w) => w.run_id === r.run_id),
          1,
        );
    },
    traceFindings: async () => [],
    unsettledRuns: async () => [],
  };
  const deps: RoundDeps = {
    db,
    backend,
    failures: {
      record: async () => {
        throw new Error("a Loop hit with valid data never fails");
      },
      clear: async () => {},
    },
    startRcas: (projectId, findingIds) =>
      startSettledRcas(db, backend, projectId, findingIds, async () => {}),
    enqueueDigest: async () => {},
    embed: async () => {
      throw new Error("a Loop hit is never embedded");
    },
    models: async () => {
      throw new Error("a Loop hit never asks a model");
    },
    now: Date.now,
  };
  return runAssignmentRound(deps, ids.project, detectorId);
}

/** Sends the project's pending digest, as the flush does, so the signal counts as announced. */
async function announce() {
  await recordDigest(db, planSignalDigest(await loadDigestInput(db, ids.project)), new Date());
}

/** Resolves the signal as a person does, then returns a start time after the resolve. */
async function resolve(signalId: string) {
  const result = await setSignalStatus(db, {
    projectId: ids.project,
    signalId,
    actorUserId: "u1",
    change: { status: "resolved", reason: "fixed_by_pr", note: null },
  });
  expect(result).toMatchObject({ ok: true, changed: true });
  const { resolvedAt } = await db.signal.findUniqueOrThrow({ where: { id: signalId } });
  return resolvedAt!.getTime() + 1_000;
}

/** The reopen as the signal detail, the reopen events and the digest each report it. */
async function attribution(signalId: string) {
  const detail = await getSignal(db, { projectId: ids.project, signalId });
  if (!detail || !("lastReopen" in detail)) throw new Error("signal detail missing");
  const events = await db.signalStatusEvent.findMany({
    where: { signalId, reason: "new_hit" },
    orderBy: { createTime: "asc" },
    select: { gitRef: true },
  });
  const plan = planSignalDigest(await loadDigestInput(db, ids.project));
  const items = plan.items.filter((i) => i.signalId === signalId);
  const email = buildSignalDigestEmail({ projectId: ids.project, projectName: "p", items });
  return { detail, events, items, email };
}

describe.skipIf(!url)("Which build reopened a signal, on Postgres", () => {
  beforeAll(async () => {
    // The round assigns nothing without a signals key; no call is made with it.
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    await db.workspace.create({ data: { id: ids.workspace, name: `attribution ${suffix}` } });
    await db.project.create({ data: { id: ids.project, workspaceId: ids.workspace, name: "p" } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.workspace.delete({ where: { id: ids.workspace } });
    await db.$disconnect();
  });

  it("names the build that reopened it, and a later hit from another build leaves that intact", async () => {
    const { detectorId } = await newLoop();
    expect(await round(detectorId, hit(OLD, Date.now()))).toMatchObject({ created: 1 });
    const signal = await db.signal.findFirstOrThrow({ where: { detectorId } });
    await announce();

    const after = await resolve(signal.id);
    expect(await round(detectorId, hit(REGRESSED, after))).toMatchObject({ reopened: 1 });
    expect(await round(detectorId, hit(LATER, after + 60_000))).toMatchObject({
      attached: 1,
      reopened: 0,
    });

    const { detail, events, items, email } = await attribution(signal.id);
    expect(events).toEqual([{ gitRef: REGRESSED }]);
    expect(detail.lastReopen).toMatchObject({ gitRef: REGRESSED });
    // LATER is the latest hit, but the reopen stays with the build that caused it.
    expect((detail.versions ?? []).map((v) => [v.gitRef, v.hits])).toEqual([
      [LATER, 1],
      [REGRESSED, 1],
      [OLD, 1],
    ]);
    expect(items).toEqual([expect.objectContaining({ kind: "reopened", reopenedRef: REGRESSED })]);
    expect(email.text).toContain(`· in ${REGRESSED.slice(0, 7)}`);
    expect(email.text).not.toContain(LATER.slice(0, 7));
  });

  it("keeps today's reopen rule: an old build and a trace without a ref still reopen it", async () => {
    const { detectorId } = await newLoop();
    expect(await round(detectorId, hit(OLD, Date.now()))).toMatchObject({ created: 1 });
    const signal = await db.signal.findFirstOrThrow({ where: { detectorId } });
    await announce();

    // A build that hit before the resolve is not ignored after it.
    let after = await resolve(signal.id);
    expect(await round(detectorId, hit(OLD, after))).toMatchObject({ reopened: 1 });
    const first = await attribution(signal.id);
    expect(first.detail.lastReopen).toMatchObject({ gitRef: OLD });
    expect(first.items).toEqual([expect.objectContaining({ kind: "reopened", reopenedRef: OLD })]);
    await announce();

    // A trace that sent no git ref reopens it too; the reopen then names no build.
    after = await resolve(signal.id);
    expect(await round(detectorId, hit(null, after))).toMatchObject({ reopened: 1 });
    const { detail, events, items, email } = await attribution(signal.id);
    expect(events).toEqual([{ gitRef: OLD }, { gitRef: null }]);
    expect(detail.lastReopen).toMatchObject({ gitRef: null });
    expect(items).toEqual([expect.objectContaining({ kind: "reopened" })]);
    expect(items[0]).not.toHaveProperty("reopenedRef");
    expect(email.text).not.toContain(" · in ");
  });

  it("names the build once a retry brings the trace row the reopening hit lacked", async () => {
    const { detectorId } = await newLoop();
    expect(await round(detectorId, hit(OLD, Date.now()))).toMatchObject({ created: 1 });
    const signal = await db.signal.findFirstOrThrow({ where: { detectorId } });
    await announce();

    // The trace row is not visible yet: the hit reopens the signal by its detection time.
    const after = await resolve(signal.id);
    const early = { ...hit(null, after), trace_start_ms: null };
    expect(await round(detectorId, early)).toMatchObject({ reopened: 1 });
    expect((await attribution(signal.id)).events).toEqual([{ gitRef: null }]);

    // ClickHouse returns the hit again, now with its trace row: the reopen names its build.
    await round(detectorId, { ...early, trace_start_ms: after, git_ref: REGRESSED });
    const { detail, events, items, email } = await attribution(signal.id);
    expect(events).toEqual([{ gitRef: REGRESSED }]);
    expect(detail.lastReopen).toMatchObject({ gitRef: REGRESSED });
    expect(items).toEqual([expect.objectContaining({ kind: "reopened", reopenedRef: REGRESSED })]);
    expect(email.text).toContain(`· in ${REGRESSED.slice(0, 7)}`);
  });
});
