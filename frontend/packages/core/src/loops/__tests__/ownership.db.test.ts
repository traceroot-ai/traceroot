import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  LOOP_CLAIM_WAIT_MS,
  claimNextLoopAttempt,
  dispatchLoopAttempt,
  heartbeatLoopAttempt,
  lockLoopAttempt,
  releaseLoopAttempt,
  storeLoopAttemptResult,
  withLoopAttempt,
} from "../durable.ts";
import { createLoopWithDetector, createRun, upsertMemory } from "../writes.ts";

const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (null as never);
const suffix = Math.random().toString(36).slice(2);
const workspaceId = `w_ownership_${suffix}`;
const projectId = `p_ownership_${suffix}`;

describe.skipIf(!url)("Loop attempt ownership on Postgres", () => {
  let loopId: string;
  let sessionId: string;
  const startRun = async (startedAt = new Date()) => {
    const run = await db.$transaction((tx) =>
      createRun(tx, { loopId, projectId, trigger: "manual" }),
    );
    await db.loopRun.update({
      where: { id: run.id },
      data: { status: "running", sessionId, startedAt },
    });
    return run.id;
  };
  const job = (runId: string) => ({
    runId,
    attempt: 1,
    sessionId,
    timeoutMs: 60_000,
    model: null,
    provider: null,
    source: null,
  });
  const lock = (runId: string) => db.$transaction((tx) => lockLoopAttempt(tx, runId));
  const memory = async () =>
    (
      await db.loopMemory.findUniqueOrThrow({
        where: { projectId_key: { projectId, key: "baseline" } },
      })
    ).content;

  beforeAll(async () => {
    await db.workspace.create({ data: { id: workspaceId, name: "ownership" } });
    await db.project.create({ data: { id: projectId, workspaceId, name: "ownership" } });
    const loop = await db.$transaction((tx) =>
      createLoopWithDetector(tx, {
        projectId,
        createdBy: "test",
        name: "ownership",
        template: null,
        instructions: "look",
        schedule: { kind: "interval", intervalHours: 6 },
        dryRun: false,
        lookbackHours: 24,
        model: null,
        provider: null,
        source: null,
        now: new Date(),
      }),
    );
    loopId = loop.id;
    const session = await db.aISession.create({ data: { projectId, workspaceId } });
    sessionId = session.id;
  });
  afterAll(async () => {
    await db.workspace.delete({ where: { id: workspaceId } });
    await db.$disconnect();
  });

  it("serializes claims and rejects stale shared writes after transfer", async () => {
    const runId = await startRun();
    expect(await dispatchLoopAttempt(db, job(runId))).toBe(true);
    const contenders = await Promise.all([
      claimNextLoopAttempt(db, 30_000),
      claimNextLoopAttempt(db, 30_000),
    ]);
    expect(contenders.filter(Boolean)).toHaveLength(1);
    const first = contenders.find(Boolean)!;
    expect(first).toMatchObject({ runId, loopId, projectId, sessionId });
    expect(await heartbeatLoopAttempt(db, first.owner, 30_000)).toBe(true);
    expect(
      await withLoopAttempt(db, first.owner, (tx) =>
        upsertMemory(tx, { projectId, loopId, runId, key: "baseline", content: "first" }),
      ),
    ).toMatchObject({ ok: true });

    await db.$executeRaw`UPDATE loop_run_attempts SET lease_until = clock_timestamp() - interval '1 second' WHERE run_id = ${runId}`;
    expect(await lock(runId)).toEqual({ result: null, expired: false, lost: true });
    expect(await claimNextLoopAttempt(db, 30_000)).toBeNull();
    await db.$executeRaw`UPDATE loop_run_attempts SET owner = NULL WHERE run_id = ${runId}`;
    const second = (await claimNextLoopAttempt(db, 30_000))!;
    expect(second.runId).toBe(runId);
    expect(await heartbeatLoopAttempt(db, first.owner, 30_000)).toBe(false);
    expect(
      await withLoopAttempt(db, first.owner, (tx) =>
        upsertMemory(tx, { projectId, loopId, runId, key: "baseline", content: "stale" }),
      ),
    ).toBeNull();
    expect(await memory()).toBe("first");

    expect(await storeLoopAttemptResult(db, first.owner, { summary: "stale" })).toBe(false);
    expect(await storeLoopAttemptResult(db, second.owner, { summary: "accepted" })).toBe(true);
    expect(await storeLoopAttemptResult(db, second.owner, { summary: "duplicate" })).toBe(false);
    expect(await releaseLoopAttempt(db, second.owner)).toBe(false);
    expect(await lock(runId)).toEqual({
      result: { summary: "accepted" },
      expired: false,
      lost: false,
    });
    expect(await withLoopAttempt(db, second.owner, async () => true)).toBeNull();

    await db.loopRun.update({ where: { id: runId }, data: { status: "succeeded" } });
    expect(await heartbeatLoopAttempt(db, second.owner, 30_000)).toBe(false);
  });

  it("dispatches the current attempt once and never replays a lost owner", async () => {
    const startedAt = new Date(Date.now() - 10_000);
    const runId = await startRun(startedAt);
    expect(await lock(runId)).toBeNull();
    expect(await claimNextLoopAttempt(db, 30_000)).toBeNull();
    expect(await dispatchLoopAttempt(db, { ...job(runId), attempt: 2 })).toBe(false);
    expect(await dispatchLoopAttempt(db, { ...job(runId), sessionId: "other" })).toBe(false);
    expect(await dispatchLoopAttempt(db, job(runId))).toBe(true);
    expect(await dispatchLoopAttempt(db, job(runId))).toBe(false);

    const claimed = (await claimNextLoopAttempt(db, 30_000))!;
    expect(claimed.runId).toBe(runId);
    expect(await releaseLoopAttempt(db, claimed.owner)).toBe(true);
    const owner = (await claimNextLoopAttempt(db, 30_000))!;
    expect(owner.runId).toBe(runId);
    expect(await heartbeatLoopAttempt(db, claimed.owner, 30_000)).toBe(false);

    await db.$executeRaw`UPDATE loop_run_attempts SET lease_until = clock_timestamp() - interval '1 second' WHERE run_id = ${runId}`;
    expect(await claimNextLoopAttempt(db, 30_000)).toBeNull();
    expect(await storeLoopAttemptResult(db, owner.owner, { summary: "stale" })).toBe(false);

    await db.$executeRaw`UPDATE loop_run_attempts SET deadline = clock_timestamp() - interval '1 second' WHERE run_id = ${runId}`;
    expect(await lock(runId)).toEqual({ result: null, expired: true, lost: true });
  });

  it("counts the turn's deadline from each claim, not from the run's start", async () => {
    // It already waited longer than the turn's whole budget.
    const runId = await startRun(new Date(Date.now() - 30_000));
    expect(await dispatchLoopAttempt(db, { ...job(runId), timeoutMs: 20_000 })).toBe(true);
    const claim = async () => {
      const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`
        SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
      const claimed = (await claimNextLoopAttempt(db, 30_000))!;
      expect(claimed.runId).toBe(runId);
      const budget = claimed.deadline.getTime() - now.getTime();
      expect(budget).toBeGreaterThanOrEqual(20_000);
      expect(budget).toBeLessThan(25_000);
      // The lease never outlives the turn.
      const { leaseUntil } = await db.loopRunAttempt.findUniqueOrThrow({ where: { runId } });
      expect(leaseUntil!.getTime()).toBeLessThanOrEqual(claimed.deadline.getTime() + 1);
      return claimed;
    };
    const waitEnds = async () =>
      (await db.loopRunAttempt.findUniqueOrThrow({ where: { runId } })).deadline;
    const before = await waitEnds();
    const first = await claim();
    // Released unstarted, it can wait as long as it could before the claim.
    expect(await releaseLoopAttempt(db, first.owner)).toBe(true);
    expect(await waitEnds()).toEqual(before);
    await claim();
  });

  it("keeps the deadline of an attempt dispatched before it had a budget of its own", async () => {
    const runId = await startRun();
    expect(await dispatchLoopAttempt(db, job(runId))).toBe(true);
    await db.loopRunAttempt.update({ where: { runId }, data: { timeoutMs: null } });
    const { deadline } = await db.loopRunAttempt.findUniqueOrThrow({ where: { runId } });
    expect((await claimNextLoopAttempt(db, 30_000))!.deadline).toEqual(deadline);
  });

  it("hands each waiting attempt to one of many agents claiming at once", async () => {
    const runIds = [];
    for (let i = 0; i < 6; i++) {
      const runId = await startRun();
      expect(await dispatchLoopAttempt(db, job(runId))).toBe(true);
      runIds.push(runId);
    }
    const agent = async () => {
      const mine: string[] = [];
      for (let i = 0; i < runIds.length; i++) {
        const claimed = await claimNextLoopAttempt(db, 30_000);
        if (claimed) mine.push(claimed.runId);
      }
      return mine;
    };
    const claimed = (await Promise.all([agent(), agent(), agent(), agent()])).flat();
    expect(claimed.sort()).toEqual(runIds.sort());
  });

  it("gives up an attempt no agent claims before the wait ends", async () => {
    const runId = await startRun(new Date(Date.now() - LOOP_CLAIM_WAIT_MS + 1_500));
    expect(await dispatchLoopAttempt(db, job(runId))).toBe(true);
    const [{ deadline }] = await db.$queryRaw<Array<{ deadline: Date }>>`
      SELECT deadline FROM loop_run_attempts WHERE run_id = ${runId}`;
    const { startedAt } = await db.loopRun.findUniqueOrThrow({ where: { id: runId } });
    expect(deadline.getTime()).toBe(startedAt!.getTime() + LOOP_CLAIM_WAIT_MS);

    // No agent slot frees up until the deadline has passed on the DB clock.
    await vi.waitFor(
      async () => {
        const [{ expired }] = await db.$queryRaw<Array<{ expired: boolean }>>`
          SELECT deadline <= (clock_timestamp() AT TIME ZONE 'UTC') AS expired
          FROM loop_run_attempts WHERE run_id = ${runId}`;
        expect(expired).toBe(true);
      },
      { timeout: 5_000, interval: 100 },
    );
    expect(await claimNextLoopAttempt(db, 30_000)).toBeNull();
    expect(await lock(runId)).toEqual({ result: null, expired: true, lost: false });
    const attempt = await db.loopRunAttempt.findUniqueOrThrow({ where: { runId } });
    expect(attempt).toMatchObject({ owner: null, leaseUntil: null, result: null });
  });

  it("dispatches an attempt whose wait already ended, which no agent can then claim", async () => {
    const runId = await startRun(new Date(Date.now() - LOOP_CLAIM_WAIT_MS - 1_000));
    expect(await dispatchLoopAttempt(db, job(runId))).toBe(true);
    expect(await claimNextLoopAttempt(db, 30_000)).toBeNull();
    expect(await lock(runId)).toEqual({ result: null, expired: true, lost: false });
  });

  it("does not dispatch a run that is not running", async () => {
    const runId = await startRun();
    await db.loopRun.update({ where: { id: runId }, data: { status: "failed" } });
    expect(await dispatchLoopAttempt(db, job(runId))).toBe(false);
  });
});
