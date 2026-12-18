/**
 * A Loop's RCA setting reaching the signals round, against a real Postgres with
 * the migrations applied: the Loop is created through createLoopWithDetector,
 * and the round, its write and startSettledRcas run as the worker wires them.
 * Only ClickHouse (the backend) and the RCA queue are faked; a Loop hit needs
 * no embedding or model. Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@traceroot/core";
import { createLoopWithDetector, deleteLoopKeepingDetector } from "@traceroot/core/loops";
import type { AssignmentRow, SignalsBackend, WaitingHitRow } from "../backend-client.js";
import { startSettledRcas } from "../rca.js";
import { runAssignmentRound, type RoundDeps } from "../round.js";

const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (null as never);
const suffix = Math.random().toString(36).slice(2, 8);
const ids = { workspace: `w_round_${suffix}`, project: `p_round_${suffix}` };

let seq = 0;

function newLoop(enableRca: boolean | undefined) {
  seq += 1;
  return db.$transaction((tx) =>
    createLoopWithDetector(tx, {
      projectId: ids.project,
      createdBy: "u1",
      name: `round ${seq}`,
      template: null,
      instructions: "look",
      schedule: { kind: "interval", intervalHours: 6 },
      dryRun: false,
      ...(enableRca === undefined ? {} : { enableRca }),
      lookbackHours: 24,
      model: null,
      provider: null,
      source: null,
      now: new Date(),
    }),
  );
}

/** One waiting hit of a Loop finding, as the Loop runner writes it. */
function loopHit(): WaitingHitRow {
  seq += 1;
  const now = Date.now();
  return {
    run_id: `run_${seq}_${suffix}`,
    trace_id: `trace_${seq}_${suffix}`,
    finding_id: `finding_${seq}_${suffix}`,
    timestamp_ms: now,
    trace_start_ms: now - 1_000,
    summary: "Tool calls time out",
    data: {
      loopFindingKey: "tool-timeouts",
      title: "Tool calls time out",
      covers: "Traces where a tool call times out.",
    },
  };
}

/** Runs one round over `hit` for the Loop's detector; returns its stats and the enqueued RCAs. */
async function roundFor(detectorId: string, hit: WaitingHitRow) {
  const waiting = [hit];
  const backend: SignalsBackend = {
    waitingHits: async () => [...waiting],
    writeAssignments: async (rows: AssignmentRow[]) => {
      for (const r of rows)
        waiting.splice(
          waiting.findIndex((w) => w.run_id === r.run_id),
          1,
        );
    },
    traceFindings: async () => [],
    // Every hit of the trace is settled.
    unsettledRuns: async () => [],
  };
  const enqueued: string[] = [];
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
      startSettledRcas(db, backend, projectId, findingIds, async (findingId) => {
        enqueued.push(findingId);
      }),
    enqueueDigest: async () => {},
    embed: async () => {
      throw new Error("a Loop hit is never embedded");
    },
    models: async () => {
      throw new Error("a Loop hit never asks a model");
    },
    now: Date.now,
  };
  const stats = await runAssignmentRound(deps, ids.project, detectorId);
  const signal = await db.signal.findFirstOrThrow({ where: { detectorId } });
  const rca = await db.detectorRca.findUnique({ where: { findingId: hit.finding_id } });
  const signalRcas = await db.signalRca.count({ where: { signalId: signal.id } });
  return { stats, enqueued, rca, signalRcas };
}

describe.skipIf(!url)("Signals round for a Loop's detector on Postgres", () => {
  beforeAll(async () => {
    // The round assigns nothing without a signals key; no call is made with it.
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    await db.workspace.create({ data: { id: ids.workspace, name: `round ${suffix}` } });
    await db.project.create({ data: { id: ids.project, workspaceId: ids.workspace, name: "p" } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.workspace.delete({ where: { id: ids.workspace } });
    await db.$disconnect();
  });

  it("starts RCA for the signal a hit of a Loop with RCA on creates", async () => {
    const loop = await newLoop(true);
    const hit = loopHit();
    const { stats, enqueued, rca, signalRcas } = await roundFor(loop.detectorId, hit);
    expect(stats).toMatchObject({ created: 1, rcas: 1 });
    expect(enqueued).toEqual([hit.finding_id]);
    expect(rca).toMatchObject({ projectId: ids.project, status: "pending" });
    expect(signalRcas).toBe(1);
  });

  it.each([
    ["off", false],
    ["unset", undefined],
  ])("starts no RCA for a Loop with RCA %s", async (_label, enableRca) => {
    const loop = await newLoop(enableRca);
    const { stats, enqueued, rca, signalRcas } = await roundFor(loop.detectorId, loopHit());
    expect(stats).toMatchObject({ created: 1, rcas: 0 });
    expect(enqueued).toEqual([]);
    expect(rca).toBeNull();
    expect(signalRcas).toBe(0);
  });

  it("starts no RCA for a hit placed after its Loop, created with RCA on, is deleted", async () => {
    const loop = await newLoop(true);
    await db.$transaction((tx) => deleteLoopKeepingDetector(tx, loop));
    expect(
      (await db.detector.findUniqueOrThrow({ where: { id: loop.detectorId } })).enableRca,
    ).toBe(false);
    const { stats, enqueued, rca, signalRcas } = await roundFor(loop.detectorId, loopHit());
    expect(stats).toMatchObject({ created: 1, rcas: 0 });
    expect(enqueued).toEqual([]);
    expect(rca).toBeNull();
    expect(signalRcas).toBe(0);
  });
});
